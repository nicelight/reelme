/** Photo's single sender drains published local files independently of generation.
 * SMTP disconnects leave a manually retryable failure. Only a definite size or
 * attachment rejection permits one automatic link-only message. */
import nodemailer, { type SendMailOptions } from 'nodemailer';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PhotoContext } from '../context.js';
import { resultFilename } from './delivery.js';

export interface PhotoEmailSender {
  from: string;
  transport: {
    sendMail(message: SendMailOptions): Promise<{accepted?: unknown[]; rejected?: unknown[]}>;
    close?(): void;
  };
}

interface MailJob {
  id: string;
  number: number;
  email: string;
  download_token: string;
  result_path: string;
  result_size: number;
  result_mime: string;
}

function attachmentRefused(error: unknown) {
  const e = (error ?? {}) as {command?:string; code?:string; responseCode?:number; response?:string; message?:string};
  if (e.command !== 'DATA' && e.command !== 'MAIL FROM') return false;
  // Nodemailer can apply the server's advertised SIZE limit before DATA.
  if (e.code === 'EMESSAGE' && !e.responseCode && /^Message size larger than allowed /i.test(e.message ?? '')) return true;
  if (!e.responseCode || e.responseCode < 400 || e.responseCode > 599) return false;
  const response = e.response ?? '';
  if (/\b[45]\.2\.2\b/.test(response)) return false;
  if (/\b[45]\.(?:3\.4|2\.3)\b/.test(response)) return true;
  if (/\bmailbox\b|\bquota\b/i.test(response)) return false;
  if (/\b(?:message|mail|attachments?)\b.*(?:too (?:large|big)|size.*(?:exceed|limit))/i.test(response)) return true;
  return /\b(?:attachments?|files?|mime)\b/i.test(response)
    && /\b(?:types?|formats?|extensions?)\b|\bimage\//i.test(response)
    && /reject|block|prohibit|forbid|not (?:allow|support|permit)/i.test(response);
}

export function registerEmail(ctx: PhotoContext, injected: PhotoEmailSender | undefined, now: () => number) {
  const {db, config, app} = ctx;
  const smtp = config.smtp;
  const sender = injected ?? (smtp && {
    from:smtp.from, transport:nodemailer.createTransport({
      host:smtp.host, port:smtp.port, secure:smtp.port === 465, requireTLS:true,
      auth:{user:smtp.user,pass:smtp.password}, tls:{minVersion:'TLSv1.2'},
      connectionTimeout:15_000, greetingTimeout:15_000, socketTimeout:60_000,
      disableUrlAccess:true, logger:false, debug:false,
    }),
  });
  const claim = db.transaction(() => {
    const job = db.prepare<[],MailJob>(`SELECT s.id,s.number,s.result_path,s.result_size,s.result_mime,d.email,d.download_token
      FROM session_delivery d JOIN sessions s ON s.id=d.session_id JOIN events e ON e.key=s.event_key
      WHERE e.deleting=0 AND s.kind='guest' AND s.state='ready' AND d.email_state='pending'
      ORDER BY d.email_requested_at,s.id LIMIT 1`).get();
    if (job) db.prepare("UPDATE session_delivery SET email_state='sending' WHERE session_id=?").run(job.id);
    return job;
  });
  const available = db.prepare<[string]>(`SELECT 1 FROM sessions s JOIN events e ON s.event_key=e.key
    WHERE e.deleting=0 AND s.id=? AND s.state='ready'`);
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setImmediate> | undefined;
  let stopped = false;

  async function send(job: MailJob, attachment: boolean, mailer: PhotoEmailSender) {
    const path = join(config.dataDir,job.result_path);
    const info = await stat(path);
    if (!info.isFile() || !job.result_size || info.size !== job.result_size) throw new Error('Результат недоступен');
    if (!available.get(job.id)) throw new Error('Мероприятие недоступно');
    const result = await mailer.transport.sendMail({
      from:{name:'ReelMe Photo',address:mailer.from}, to:{name:'',address:job.email},
      subject:'Ваша фотография № ' + job.number + ' — ReelMe',
      text:attachment ? 'Ваша фотография № ' + job.number + ' во вложении.'
        : 'Скачать фотографию № ' + job.number + ': ' + config.origin + '/photo/download/' + job.download_token,
      attachments:attachment ? [{filename:resultFilename(job.number,job.result_mime),contentType:job.result_mime,path}] : [],
      disableUrlAccess:true,
    });
    if (result.accepted?.length !== 1 || result.rejected?.length) throw new Error('Нет подтверждения SMTP');
  }

  async function drain(mailer: PhotoEmailSender) {
    while (!stopped) {
      const job = claim.immediate();
      if (!job) return;
      try {
        try { await send(job,true,mailer); }
        catch (error) {
          if (!attachmentRefused(error)) throw error;
          await send(job,false,mailer);
        }
        if (available.get(job.id)) db.prepare(`UPDATE session_delivery SET email_state='sent',
          email_confirmed_at=COALESCE(email_confirmed_at,?) WHERE session_id=? AND email_state='sending'`).run(now(),job.id);
      } catch {
        if (available.get(job.id)) db.prepare("UPDATE session_delivery SET email_state='failed' WHERE session_id=? AND email_state='sending'").run(job.id);
        app.log.warn({sessionId:job.id},'Отправка фотописьма не подтверждена');
      }
    }
  }
  function wake() {
    if (stopped || timer || !sender) return;
    timer = setImmediate(() => {
      timer = undefined;
      if (!active && !stopped) active = drain(sender).catch(() => {
        app.log.error('Ошибка очереди фотописем');
      }).finally(() => { active = undefined; });
    });
    timer.unref();
  }
  app.addHook('onReady', async () => {
    db.prepare("UPDATE session_delivery SET email_state='failed' WHERE email_state='sending'").run();
    wake();
  });
  app.addHook('onClose', async () => {
    stopped = true;
    if (timer) clearImmediate(timer);
    await active;
    sender?.transport.close?.();
  });
  return {configured:Boolean(sender), wake};
}

export type PhotoEmailQueue = ReturnType<typeof registerEmail>;
