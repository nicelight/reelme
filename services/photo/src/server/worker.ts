/** A single worker advances the oldest photo job. One durable step per pass:
 * submit, observe by saved ID, prepare from saved URL/file, publish locally.
 * An unknown paid submit outcome is retried; known results survive restart. */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import QRCode from 'qrcode';
import { secret } from './credentials.js';
import { GPT_IMAGE_MODEL, TURBOTEXT_MODEL, isFalModel, type SlotConfig } from '../shared/slots.js';
import type { PhotoContext } from './context.js';
import { readMaterial } from './slots.js';
import { getSession, type PhotoSession } from './sessions/store.js';
import { createPhotoProvider } from './providers/index.js';
import { checkFalInputs } from './providers/fal.js';
import { ProviderFailure, type PhotoProvider, type ProviderImage, type ProviderMaterial } from './providers/types.js';

export interface PhotoWorkerOptions {
  autoStart?: boolean;
  intervalMs?: number;
  providerFor?: (model: string) => PhotoProvider;
  /** Called in the ready transaction after result metadata is assigned. */
  publishGuest?: (sessionId: string) => void;
}

interface Job extends PhotoSession {
  request_id: string | null;
  reconnect_count: number;
  next_poll_at: number | null;
  status_url: string | null;
  response_url: string | null;
  result_url: string | null;
  input_token: string;
  reference_token: string;
  attempts: number;
}

function source(ctx: PhotoContext, id: string | null, token: string): ProviderMaterial {
  const material = id && readMaterial(ctx.db, id);
  if (!material || !existsSync(join(ctx.config.dataDir, material.path))) throw new ProviderFailure('INPUT_MISSING');
  return { ...material, path: join(ctx.config.dataDir, material.path), url: ctx.config.origin + '/photo/provider-media/' + token };
}

async function inspect(bytes: Buffer, expectedMime?: string) {
  if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new ProviderFailure('INVALID_RESULT');
  try {
    const image = sharp(bytes, { limitInputPixels: 64_000_000, failOn: 'warning' });
    const { format, width, height, pages } = await image.metadata();
    if (!width || !height || (pages ?? 1) !== 1 || !['png', 'jpeg', 'webp'].includes(format)) throw new Error();
    const mime = 'image/' + format;
    if (expectedMime && expectedMime !== mime) throw new Error();
    await image.stats();
    return { mime, width, height, size: bytes.length };
  } catch {
    throw new ProviderFailure('INVALID_RESULT');
  }
}

async function saveAtomic(path: string, bytes: Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const partial = path + '.part';
  try {
    await writeFile(partial, bytes, { mode: 0o600 });
    await rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
}

export function registerPhotoWorker(ctx: PhotoContext, options: PhotoWorkerOptions = {},
  discardOutput?: (model: string,url: string,eventKey: string) => Promise<void>) {
  const { db, config } = ctx;
  const now = ctx.now ?? Date.now;
  const providerFor = options.providerFor ?? createPhotoProvider;
  const intervalMs = options.intervalMs ?? 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  const stopping = new AbortController();
  let retryDelay = false;

  const nextJob = db.prepare<[], Job>(`
    SELECT s.*, j.request_id,j.reconnect_count,j.next_poll_at,j.status_url,j.response_url,j.result_url,j.input_token,j.reference_token,j.attempts
    FROM jobs j JOIN sessions s ON s.id=j.session_id JOIN events e ON e.key=s.event_key
    WHERE e.deleting=0 AND s.state IN ('submit_pending','observing','preparing')
    ORDER BY j.created_at,j.rowid LIMIT 1
  `);
  const attemptOutcome = db.prepare('UPDATE job_attempts SET outcome=? WHERE session_id=? AND attempt_no=?');
  const beginAttempt = db.transaction((job: Job) => {
    db.prepare("UPDATE job_attempts SET outcome='unknown' WHERE session_id=? AND outcome='submitting'").run(job.id);
    db.prepare('UPDATE jobs SET attempts=attempts+1 WHERE session_id=?').run(job.id);
    db.prepare("INSERT INTO job_attempts(session_id,attempt_no,outcome,started_at) VALUES(?,?,'submitting',?)")
      .run(job.id, job.attempts + 1, now());
  });

  async function advance(job: Job) {
    const slot = JSON.parse(job.snapshot) as SlotConfig;
    const turbo = slot.model === TURBOTEXT_MODEL;
    const relative = join('media', 'results', job.id, 'result');
    const path = join(config.dataDir, relative);
    const stillActive = () => Boolean(getSession(db, job.id));
    function input() {
      return { slot, image: source(ctx, job.input_id, job.input_token),
        reference: slot.referenceId ? source(ctx, slot.referenceId, job.reference_token) : null };
    }

    async function saveResult(output: ProviderImage, expectedMime?: string) {
      const bytes = Buffer.isBuffer(output) ? output : output.bytes;
      const mime = Buffer.isBuffer(output) ? expectedMime : expectedMime ?? output.mime;
      await inspect(bytes,mime);
      if (!stillActive()) return;
      await saveAtomic(path, bytes);
      if (!stillActive()) await rm(dirname(path), { recursive: true, force: true });
    }

    if (job.state === 'submit_pending') {
      // A direct response may already be durable after interruption before the state update.
      if (existsSync(path)) {
        db.transaction(() => {
          attemptOutcome.run('accepted', job.id, job.attempts);
          db.prepare("UPDATE sessions SET state='preparing' WHERE id=?").run(job.id);
        })();
        return;
      }
      const provider = providerFor(slot.model);
      const prepared = input();
      checkFalInputs(prepared);
      beginAttempt(job);
      try {
        const submitted = provider.kind === 'queue' ? await provider.submit(prepared,stopping.signal) : null;
        const receipt = typeof submitted === 'string' ? {requestId:submitted} : submitted;
        if (provider.kind === 'direct') await saveResult(await provider.generate(prepared),provider.outputMime);
        if (!stillActive()) return;
        db.transaction(() => {
          db.prepare('UPDATE jobs SET request_id=?,status_url=?,response_url=?,next_poll_at=? WHERE session_id=?')
            .run(receipt?.requestId ?? null,receipt?.statusUrl ?? null,receipt?.responseUrl ?? null,turbo ? now()+2000 : null,job.id);
          db.prepare('UPDATE sessions SET state=? WHERE id=?').run(receipt ? 'observing' : 'preparing', job.id);
          attemptOutcome.run('accepted', job.id, job.attempts + 1);
        })();
      } catch (error) {
        attemptOutcome.run(error instanceof ProviderFailure ? 'rejected' : 'unknown', job.id, job.attempts + 1);
        throw error;
      }
      return;
    }
    if (job.state === 'observing') {
      if (turbo && job.next_poll_at && now() < job.next_poll_at) return;
      const provider = providerFor(slot.model);
      if (provider.kind !== 'queue' || !job.request_id) throw new ProviderFailure('INVALID_JOB');
      if (turbo) db.prepare('UPDATE jobs SET next_poll_at=? WHERE session_id=?').run(now()+2000,job.id);
      const url = await provider.poll(job.request_id,{statusUrl:job.status_url ?? undefined,responseUrl:job.response_url ?? undefined},stopping.signal);
      if (turbo && url === null && stillActive()) db.transaction(() => {
        const count = job.reconnect_count+1;
        db.prepare('UPDATE jobs SET reconnect_count=?,next_poll_at=? WHERE session_id=?').run(count,now()+2000,job.id);
        if (count >= 20) db.prepare("UPDATE sessions SET state='failed',error_code='TURBOTEXT_POLL_LIMIT' WHERE id=?").run(job.id);
      }).immediate();
      if (url && !stillActive()) {
        await discardOutput?.(slot.model,url,job.event_key);
        return;
      }
      if (url) db.transaction(() => {
        db.prepare('UPDATE jobs SET result_url=? WHERE session_id=?').run(url, job.id);
        db.prepare("UPDATE sessions SET state='preparing' WHERE id=?").run(job.id);
      })();
      return;
    }

    if (!existsSync(path)) {
      const provider = providerFor(slot.model);
      if (provider.kind !== 'queue' || !job.result_url) throw new ProviderFailure('RESULT_MISSING');
      await saveResult(await provider.download(job.result_url,stopping.signal), provider.outputMime);
    }
    if (!stillActive()) return;
    const bytes = await readFile(path);
    const result = await inspect(bytes, isFalModel(slot.model) || slot.model === GPT_IMAGE_MODEL ? 'image/png' : undefined);
    const thumbPath = join(dirname(path), 'thumb.jpg');
    const thumb = await sharp(bytes).autoOrient().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg().toBuffer();
    if (!stillActive()) return;
    await saveAtomic(thumbPath, thumb);
    const delivery = job.kind === 'guest' ? {receive:secret(),download:secret()} : null;
    if (delivery && stillActive()) {
      // Until ready commits, a prior QR is private and may encode an abandoned token.
      // Every recovery replaces it with a QR for this transaction's fresh pair.
      source(ctx,job.input_id,job.input_token);
      const qr = await QRCode.toBuffer(config.origin + '/photo/receive/' + delivery.receive, {errorCorrectionLevel:'M',margin:4,scale:6});
      if (stillActive()) await saveAtomic(join(dirname(path),'qr.png'),qr);
    }
    if (!stillActive()) {
      await rm(dirname(path), { recursive: true, force: true });
      return;
    }
    db.transaction(() => {
      if (getSession(db,job.id)?.state !== 'preparing') return;
      db.prepare(`UPDATE sessions SET result_path=?,result_mime=?,result_size=?,width=?,height=?,
        state='ready',ready_at=?,error_code=NULL WHERE id=?`)
        .run(relative,result.mime,result.size,result.width,result.height,now(),job.id);
      if (delivery) {
        db.prepare('INSERT INTO session_delivery(session_id,receive_token,download_token) VALUES(?,?,?)')
          .run(job.id, delivery.receive, delivery.download);
        options.publishGuest?.(job.id);
      }
    }).immediate();
  }

  async function pass() {
    const job = nextJob.get();
    if (!job) return;
    retryDelay = false;
    try {
      await advance(job);
    } catch (error) {
      if (!getSession(db,job.id)) return;
      const needsKeyForKnownJob = error instanceof ProviderFailure && error.code === 'PROVIDER_KEY_REQUIRED' && Boolean(job.request_id);
      if (error instanceof ProviderFailure && !needsKeyForKnownJob) {
        db.prepare("UPDATE sessions SET state='failed',error_code=? WHERE id=?").run(error.code, job.id);
      } else {
        retryDelay = true;
        ctx.app.log.warn({ sessionId: job.id, stage: job.state }, 'Отложен повтор этапа обработки фото');
      }
    }
  }
  function runOnce() {
    if (stopped) return Promise.resolve();
    running ??= pass().finally(() => { running = undefined; });
    return running;
  }
  function schedule(delay: number) {
    if (stopped || timer || options.autoStart === false) return;
    timer = setTimeout(() => {
      timer = undefined;
      void runOnce().catch(() => { retryDelay = true; }).finally(() => schedule(retryDelay ? intervalMs * 5 : intervalMs));
    }, delay);
    timer.unref();
  }
  function wake() { schedule(0); }
  async function stop() {
    stopped = true;
    stopping.abort();
    clearTimeout(timer);
    await running;
  }
  ctx.app.addHook('onReady', async () => { wake(); });
  ctx.app.addHook('onClose', stop);
  return { wake, runOnce, stop };
}
