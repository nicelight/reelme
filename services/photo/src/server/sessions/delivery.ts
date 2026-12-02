/** Personal capabilities read a single published guest image. Display authorization
 * additionally requires staff, the currently open event, and a visible card. */
import type Database from 'better-sqlite3';
import type { FastifyReply } from 'fastify';
import { open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { httpError, type PhotoContext } from '../context.js';
import type { PhotoEmailQueue } from './email.js';
import { readMaterial } from '../slots.js';
import { photoDate, type PhotoSession } from './store.js';

export function initDelivery(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_delivery (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    receive_token TEXT UNIQUE NOT NULL, download_token TEXT UNIQUE NOT NULL,
    opened_at INTEGER, display_hidden INTEGER NOT NULL DEFAULT 0
  )`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('session_delivery') WHERE name='email_state'").get()) {
    db.exec(`ALTER TABLE session_delivery ADD COLUMN email_state TEXT NOT NULL DEFAULT 'not_requested';
      ALTER TABLE session_delivery ADD COLUMN email TEXT;
      ALTER TABLE session_delivery ADD COLUMN email_requested_at INTEGER;
      ALTER TABLE session_delivery ADD COLUMN email_confirmed_at INTEGER;`);
  }
}

interface DeliveredSession extends PhotoSession {
  receive_token: string;
  download_token: string;
  opened_at: number | null;
  display_hidden: number;
  email_state: 'not_requested' | 'pending' | 'sending' | 'sent' | 'failed';
  email_confirmed_at: number | null;
}

const missing = () => httpError(404,'Фотография недоступна. Обратитесь к сотруднику.');

function receiveStatus(row: DeliveredSession, configured: boolean) {
  const downloadUrl = '/photo/download/' + row.download_token;
  return {
    number: row.number, photoUrl: '/photo/api/receive/' + row.receive_token + '/photo',
    result: {mime: row.result_mime, url: downloadUrl + '?inline=1'}, downloadUrl,
    openedAt:row.opened_at, emailState:row.email_state, emailConfirmedAt:row.email_confirmed_at,
    canSubmit:configured && (row.email_state === 'not_requested' || row.email_state === 'failed'),
  };
}

type DisplayRow = Pick<DeliveredSession, 'id' | 'number' | 'state' | 'result_mime' | 'ready_at' | 'opened_at' | 'display_hidden' | 'email_confirmed_at'>;

function displayProjection(row: DisplayRow) {
  const base = '/photo/api/display/' + row.id;
  const ready = row.state === 'ready' && Boolean(row.result_mime);
  const stage = ready ? row.email_confirmed_at !== null ? 6 : row.opened_at === null ? 4 : 5
    : ({submit_pending:1,observing:2,preparing:3} as Record<string,number>)[row.state] ?? 0;
  const labels = ['Съёмка','Отправка на обработку','Обработка фото','Подготовка к выдаче','Фото готово','Гость получает фото','Фото отправлено на почту'];
  const failed = row.state === 'failed';
  return {id:row.id, number:row.number, state:row.state, stage, label:failed ? 'Обработка не завершена' : labels[stage],
    error:failed ? 'Не удалось обработать фотографию.' : null, readyAt:row.ready_at, hideAt:row.email_confirmed_at === null ? null : row.email_confirmed_at + 180_000,
    card:ready ? {thumbnailUrl:base+'/thumbnail', qrUrl:base+'/qr', result:{mime:row.result_mime,url:base+'/image'}} : null};
}

function checkSize(expected: number | null, actual: number) {
  if (!actual || (expected !== null && expected !== actual)) throw missing();
}

export function resultFilename(number: number, mime: string) {
  const extension = {'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp'}[mime];
  if (!extension) throw missing();
  return 'reelme-' + number + '.' + extension;
}

export async function checkPhotoFile(path: string,size: number | null) {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw missing();
    throw error;
  });
  if (!info.isFile()) throw missing();
  checkSize(size,info.size);
}

export async function sendPhotoFile(reply: FastifyReply, path: string, mime: string, disposition = 'inline', size: number | null = null) {
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw missing();
    throw error;
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw missing();
    checkSize(size, info.size);
    return reply.type(mime).header('Content-Disposition',disposition).header('Content-Length',info.size)
      .send(file.createReadStream());
  } catch (error) { await file.close(); throw error; }
}

export function registerDelivery(ctx: PhotoContext, email: PhotoEmailQueue, now: () => number) {
  const {app, db, staff, config} = ctx;
  const auth = {preHandler:staff};
  const joinDelivery = `FROM sessions s JOIN events e ON e.key=s.event_key
    JOIN session_delivery d ON d.session_id=s.id WHERE s.state='ready' AND s.kind='guest' AND e.deleting=0`;
  const getByToken = (token: string, kind: 'receive' | 'download') => {
    const row = db.prepare<[string],DeliveredSession>(`SELECT s.*, d.* ${joinDelivery} AND d.${kind}_token=?`).get(token);
    if (!row?.result_path || !row.result_mime) throw missing();
    return row;
  };
  async function available(row: DeliveredSession) {
    if (!row.result_path) throw missing();
    await checkPhotoFile(join(config.dataDir,row.result_path),row.result_size);
  }
  const currentEvent = db.prepare<[string],{key:string}>(`SELECT key FROM events
    WHERE date=? AND closed_at IS NULL AND deleting=0 ORDER BY event_no DESC LIMIT 1`);
  const displayRow = (id: string) => {
    const event = currentEvent.get(photoDate(now()));
    const row = event && db.prepare<[string,string],DeliveredSession>(`SELECT s.*, d.* ${joinDelivery}
      AND s.event_key=? AND s.id=? AND d.display_hidden=0`).get(event.key,id);
    if (!row?.result_path) throw missing();
    return row;
  };
  app.get('/api/display/today', auth, async () => {
    const serverNow = now();
    const date = photoDate(serverNow);
    const eventKey = currentEvent.get(date)?.key ?? null;
    const sessions = eventKey ? db.prepare<[string],DisplayRow>(`SELECT s.id,s.number,s.state,s.result_mime,s.ready_at,d.opened_at,d.email_confirmed_at,COALESCE(d.display_hidden,0) AS display_hidden FROM sessions s
      LEFT JOIN session_delivery d ON d.session_id=s.id WHERE s.event_key=? AND s.kind='guest' AND s.state<>'cancelled' ORDER BY s.number`).all(eventKey) : [];
    return {date,eventKey,serverNow,pageDurationSeconds:30,
      sessions:sessions.filter(row=>!row.display_hidden && (row.email_confirmed_at === null || row.email_confirmed_at + 180_000 > serverNow)).map(displayProjection),
      hiddenIds:sessions.filter(row=>row.display_hidden).map(row=>row.id)};
  });
  app.post<{Params:{id:string}}>('/api/display/:id/hide',auth, async (req,reply) => {
    const event = currentEvent.get(photoDate(now()));
    const changed = event && db.prepare(`UPDATE session_delivery SET display_hidden=1 WHERE session_id=?
      AND EXISTS(SELECT 1 FROM sessions WHERE id=session_delivery.session_id AND state='ready' AND kind='guest' AND event_key=?)`)
      .run(req.params.id,event.key);
    if (!changed?.changes) throw missing();
    return reply.code(204).send();
  });
  app.post<{Params:{id:string}}>('/api/display/:id/load-failure',auth,async (req,reply) => {
    const row = displayRow(req.params.id);
    const failure = z.strictObject({attempts:z.literal(4),reason:z.enum(['timeout','image'])}).parse(req.body);
    app.log.warn({sessionId:row.id,number:row.number,...failure},'Карточка Photo не загрузилась');
    return reply.code(204).send();
  });
  for (const item of ['image','qr','thumbnail'] as const) {
    app.get<{Params:{id:string}}>(`/api/display/:id/${item}`, auth, async (req,reply) => {
      const row = displayRow(req.params.id);
      const path = join(config.dataDir,row.result_path!);
      if (item === 'image') return sendPhotoFile(reply,path,row.result_mime!, 'inline',row.result_size);
      await available(row);
      return item === 'qr' ? sendPhotoFile(reply,join(dirname(path),'qr.png'),'image/png')
        : sendPhotoFile(reply,join(dirname(path),'thumb.jpg'),'image/jpeg');
    });
  }

  app.get<{Params:{token:string}}>('/receive/:token', async (req,reply) => {
    await available(getByToken(req.params.token,'receive'));
    return reply.sendFile('index.html');
  });
  app.get<{Params:{token:string}}>('/api/receive/:token',async req => {
    const row = getByToken(req.params.token,'receive');
    await available(row);
    return receiveStatus(row,email.configured);
  });
  app.post<{Params:{token:string}}>('/api/receive/:token/opened',async req => {
    const row = getByToken(req.params.token,'receive');
    await available(row);
    db.prepare('UPDATE session_delivery SET opened_at=COALESCE(opened_at,?) WHERE session_id=?').run(now(),row.id);
    return receiveStatus(getByToken(req.params.token,'receive'),email.configured);
  });
  const confirmEmail = db.transaction((token: string, address: string) => {
    const row = getByToken(token,'receive');
    if (row.email_state !== 'not_requested' && row.email_state !== 'failed') {
      throw httpError(409,'Письмо уже в очереди или отправлено');
    }
    if (!email.configured) throw httpError(503,'Почта временно недоступна');
    const time = now();
    db.prepare(`UPDATE session_delivery SET email=?,email_state='pending',email_requested_at=?,
      opened_at=COALESCE(opened_at,?) WHERE session_id=?`).run(address,time,time,row.id);
    return receiveStatus(getByToken(token,'receive'),email.configured);
  });
  app.post<{Params:{token:string}}>('/api/receive/:token/email', {
    bodyLimit:2048, config:{rateLimit:{max:12,timeWindow:'1 minute',keyGenerator:req=>(req.params as {token:string}).token}},
  }, async req => {
    const row = getByToken(req.params.token,'receive');
    const {email:address} = z.strictObject({email:z.string().trim().max(254).pipe(z.email())}).parse(req.body);
    await available(row);
    const status = confirmEmail.immediate(req.params.token,address);
    email.wake();
    return status;
  });
  app.get<{Params:{token:string}}>('/api/receive/:token/photo',async (req,reply) => {
    const row = getByToken(req.params.token,'receive');
    const input = row.input_id && readMaterial(db,row.input_id);
    if (!input) throw missing();
    await available(row);
    return sendPhotoFile(reply,join(config.dataDir,input.path),input.mime);
  });
  app.get<{Params:{token:string}; Querystring:{inline?:string}}>('/download/:token',async (req,reply) => {
    const row = getByToken(req.params.token,'download');
    const mode = req.query.inline === '1' ? 'inline' : 'attachment';
    return sendPhotoFile(reply,join(config.dataDir,row.result_path!),row.result_mime!,mode+'; filename="'+resultFilename(row.number,row.result_mime!)+'"',row.result_size);
  });
}
