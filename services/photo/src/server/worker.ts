/** A single worker advances the oldest photo job. One durable step per pass:
 * submit, observe by saved ID, prepare from saved URL/file, publish locally.
 * An unknown paid submit outcome is retried; known results survive restart. */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { MUSE_MODEL, type SlotConfig } from '../shared/slots.js';
import type { PhotoContext } from './context.js';
import { readMaterial } from './slots.js';
import { getSession, type PhotoSession } from './sessions/store.js';
import { createFalProvider } from './providers/fal.js';
import { ProviderFailure, type PhotoProvider, type ProviderMaterial } from './providers/types.js';

export interface PhotoWorkerOptions {
  autoStart?: boolean;
  intervalMs?: number;
  providerFor?: (model: string) => PhotoProvider;
  /** Called in the ready transaction after result metadata is assigned. */
  publishGuest?: (sessionId: string) => void;
}

interface Job extends PhotoSession {
  request_id: string | null;
  result_url: string | null;
  input_token: string;
  reference_token: string;
  attempts: number;
}

function source(ctx: PhotoContext, id: string | null, token: string): ProviderMaterial {
  const material = id && readMaterial(ctx.db, id);
  if (!material || !existsSync(join(ctx.config.dataDir, material.path))) throw new ProviderFailure('INPUT_MISSING');
  return { ...material, path: join(ctx.config.dataDir, material.path), url: ctx.config.origin + '/provider-media/' + token };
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

export function registerPhotoWorker(ctx: PhotoContext, options: PhotoWorkerOptions = {}) {
  const { db, config } = ctx;
  const providerFor = options.providerFor ?? ((model: string) => createFalProvider(model, process.env.PHOTO_FAL_KEY));
  const intervalMs = options.intervalMs ?? 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;
  let retryDelay = false;

  const nextJob = db.prepare<[], Job>(`
    SELECT s.*, j.request_id,j.result_url,j.input_token,j.reference_token,j.attempts
    FROM jobs j JOIN sessions s ON s.id=j.session_id JOIN events e ON e.key=s.event_key
    WHERE e.deleting=0 AND s.state IN ('submit_pending','observing','preparing')
    ORDER BY j.created_at,j.rowid LIMIT 1
  `);
  const attemptOutcome = db.prepare('UPDATE job_attempts SET outcome=? WHERE session_id=? AND attempt_no=?');
  const beginAttempt = db.transaction((job: Job) => {
    db.prepare("UPDATE job_attempts SET outcome='unknown' WHERE session_id=? AND outcome='submitting'").run(job.id);
    db.prepare('UPDATE jobs SET attempts=attempts+1 WHERE session_id=?').run(job.id);
    db.prepare("INSERT INTO job_attempts(session_id,attempt_no,outcome,started_at) VALUES(?,?,'submitting',?)")
      .run(job.id, job.attempts + 1, Date.now());
  });

  async function advance(job: Job) {
    const slot = JSON.parse(job.snapshot) as SlotConfig;
    const relative = join('media', 'results', job.id, 'result');
    const path = join(config.dataDir, relative);
    const stillActive = () => Boolean(getSession(db, job.id));
    function input() {
      return { slot, image: source(ctx, job.input_id, job.input_token),
        reference: slot.referenceId ? source(ctx, slot.referenceId, job.reference_token) : null };
    }

    async function saveResult(bytes: Buffer, expectedMime?: string) {
      await inspect(bytes, expectedMime);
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
      beginAttempt(job);
      try {
        const requestId = provider.kind === 'queue' ? await provider.submit(prepared) : null;
        if (provider.kind === 'direct') await saveResult(await provider.generate(prepared), provider.outputMime);
        if (!stillActive()) return;
        db.transaction(() => {
          db.prepare('UPDATE jobs SET request_id=? WHERE session_id=?').run(requestId, job.id);
          db.prepare('UPDATE sessions SET state=? WHERE id=?').run(requestId ? 'observing' : 'preparing', job.id);
          attemptOutcome.run('accepted', job.id, job.attempts + 1);
        })();
      } catch (error) {
        attemptOutcome.run(error instanceof ProviderFailure ? 'rejected' : 'unknown', job.id, job.attempts + 1);
        throw error;
      }
      return;
    }
    if (job.state === 'observing') {
      const provider = providerFor(slot.model);
      if (provider.kind !== 'queue' || !job.request_id) throw new ProviderFailure('INVALID_JOB');
      const url = await provider.poll(job.request_id);
      if (url && stillActive()) db.transaction(() => {
        db.prepare('UPDATE jobs SET result_url=? WHERE session_id=?').run(url, job.id);
        db.prepare("UPDATE sessions SET state='preparing' WHERE id=?").run(job.id);
      })();
      return;
    }

    if (!existsSync(path)) {
      const provider = providerFor(slot.model);
      if (provider.kind !== 'queue' || !job.result_url) throw new ProviderFailure('RESULT_MISSING');
      await saveResult(await provider.download(job.result_url), provider.outputMime);
    }
    if (!stillActive()) return;
    const bytes = await readFile(path);
    const result = await inspect(bytes, slot.model === MUSE_MODEL ? 'image/png' : undefined);
    const thumbPath = join(dirname(path), 'thumb.jpg');
    if (!existsSync(thumbPath)) {
      const thumb = await sharp(bytes).autoOrient().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg().toBuffer();
      if (!stillActive()) return;
      await saveAtomic(thumbPath, thumb);
    }
    if (!stillActive()) {
      await rm(dirname(path), { recursive: true, force: true });
      return;
    }
    db.transaction(() => {
      db.prepare('UPDATE sessions SET result_path=?,result_mime=?,result_size=?,width=?,height=? WHERE id=?')
        .run(relative, result.mime, result.size, result.width, result.height, job.id);
      if (job.kind === 'guest') {
        if (!options.publishGuest) return;
        options.publishGuest(job.id);
      }
      db.prepare("UPDATE sessions SET state='ready',ready_at=?,error_code=NULL WHERE id=?").run(Date.now(), job.id);
    })();
  }

  async function pass() {
    const job = nextJob.get();
    if (!job) return;
    retryDelay = false;
    try {
      await advance(job);
    } catch (error) {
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
    clearTimeout(timer);
    await running;
  }
  ctx.app.addHook('onReady', async () => { wake(); });
  ctx.app.addHook('onClose', stop);
  return { wake, runOnce, stop };
}
