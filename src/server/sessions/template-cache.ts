/** One in-process upload queue for saved slots and immutable session snapshots.
 * Pending and cached entries identify the exact variant. One encoder feeds two
 * transfer slots. Upload retries reuse the same file until success or exhaustion. */
import { randomUUID } from 'node:crypto';
import type { TemplateUploadStatus } from '../../shared/template-upload.js';
import { mkdirSync, openAsBlob, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { resizeInferenceVideo, videoVariant } from './inference-video.js';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createFalClient } from '@fal-ai/client';
import type { DB } from '../db.js';
import { readMedia } from '../scenarios/media.js';
import { GenerationFailure } from './generation-errors.js';

const retentionSeconds = 365 * 86400;
export type TemplateUpload = (file: Blob, signal: AbortSignal, progress?: (bytes: number) => void) => Promise<string>;
type Inputs = { videoId?: string; referenceIds: string[]; model?: string; resolution?: string };
type Transfer = { id: string; variant: string };
type Failure = 'INPUT_PREPARATION_FAILED' | 'TEMPLATE_UPLOAD_FAILED';
const keyOf = ({ id, variant }: Transfer) => `${id}/${variant}`;

export function falTemplateUpload(key: string, transport: typeof fetch = fetch): TemplateUpload {
  return (file, signal, progress) => {
    const offsets = new WeakMap<Blob, number>();
    let nextOffset = 0;
    const fal = createFalClient({
      credentials: key, retry: { maxRetries: 0 },
      fetch: (url, init) => {
        const part = init?.body;
        if (!progress || init?.method !== 'PUT' || !(part instanceof Blob)) return transport(url, { ...init, signal });
        // The SDK retries a multipart PUT with the same slice. Count its offset once.
        const offset = offsets.get(part) ?? nextOffset;
        offsets.set(part, offset);
        nextOffset = offset + part.size;
        let sent = offset;
        const body = part.stream().pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            sent += chunk.byteLength;
            progress(sent);
            controller.enqueue(chunk);
          },
        }));
        const headers = new Headers(init.headers);
        headers.set('Content-Length', String(part.size));
        const request = { ...init, headers, signal, body, duplex: 'half' };
        return transport(url, request);
      },
    });
    return fal.storage.upload(file, { lifecycle: { expiresIn: retentionSeconds } });
  };
}

export function createTemplateCache(db: DB, dataDir: string, upload: TemplateUpload, options: {
  now?: () => number; timeoutMs?: number; backoffMs?: number; fetch?: typeof fetch;
  discard?: (url: string) => Promise<boolean>;
  onFailure?: (mediaId: string, code: Failure) => void;
} = {}) {
  const now = options.now ?? Date.now;
  const shutdown = new AbortController();
  const temp = join(dataDir, 'media', 'fal-input');
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  // The single server may have stopped mid-encode or mid-upload.
  for (const name of readdirSync(temp)) {
    if (/^[a-f0-9-]{36}\.mp4$/.test(name)) rmSync(join(temp, name), { force: true });
  }
  let resizing = false;
  const queued = new Map<string, Transfer>();
  const active = new Map<string, Promise<void>>();
  const failed = new Map<string, { until: number; code: Failure }>();
  const cached = db.prepare<[string, string, number], { url: string }>('SELECT url FROM fal_template_cache WHERE media_id=? AND variant=? AND expires_at>?');
  const save = db.prepare(`INSERT INTO fal_template_cache(media_id,variant,url,expires_at)
    SELECT id,?,?,? FROM slot_media WHERE id=?
    ON CONFLICT(media_id,variant) DO UPDATE SET url=excluded.url,expires_at=excluded.expires_at`);
  const finish = db.prepare('DELETE FROM fal_template_pending WHERE media_id=? AND variant=?');

  function transfers(input: Inputs): Transfer[] {
    const ids = new Set(input.videoId ? [input.videoId, ...input.referenceIds] : input.referenceIds);
    return [...ids].map(id => ({ id, variant: id === input.videoId
      ? videoVariant(readMedia(db, id), input.model, input.resolution) : '' }));
  }

  let batch = randomUUID();
  const files = new Map<string, { size: number; sent: number; ready: boolean; error?: Failure }>();
  function enqueue(task: Transfer) {
    const { id, variant } = task;
    const key = keyOf(task);
    if (queued.has(key) || active.has(key)) return;
    if (!queued.size && !active.size) { batch = randomUUID(); files.clear(); }
    const size = db.prepare('SELECT size FROM slot_media WHERE id=?').pluck().get(id) as number | undefined;
    if (size !== undefined) db.prepare('INSERT OR IGNORE INTO fal_template_pending(media_id,variant) VALUES (?,?)').run(id, variant);
    files.set(key, { size: size ?? 0, sent: 0, ready: false });
    queued.set(key, task);
  }
  function status(): TemplateUploadStatus | null {
    const pending = queued.size + active.size > 0;
    const entries = [...files.values()];
    const errors = entries.filter(file => file.error).length;
    if (!pending && !errors) return null;
    return { batch, pending, totalFiles: files.size, readyFiles: entries.filter(file => file.ready).length,
      sentBytes: entries.reduce((sum, file) => sum + file.sent, 0),
      totalBytes: entries.reduce((sum, file) => sum + file.size, 0),
      error: entries.some(file => file.error === 'INPUT_PREPARATION_FAILED')
        ? 'Не удалось подготовить видео для генерации. Проверьте исходный файл и сохраните сюжет ещё раз.'
        : errors ? `Не удалось загрузить файлы (${errors}). Сохраните сюжет ещё раз, чтобы повторить загрузку.` : null };
  }
  async function transfer(task: Transfer) {
    const { id, variant } = task;
    const key = keyOf(task);
    const item = files.get(key)!;
    const copy = variant ? join(temp, randomUUID() + '.mp4') : undefined;
    let code: Failure = 'INPUT_PREPARATION_FAILED';
    try {
      const media = readMedia(db, id);
      const source = join(dataDir, 'media', media.path);
      if (copy) {
        resizing = true;
        try { await resizeInferenceVideo(source, copy, variant, shutdown.signal); }
        finally { resizing = false; pump(); }
      }
      const file = await openAsBlob(copy ?? source, { type: copy ? 'video/mp4' : media.mime });
      item.size = file.size;
      code = 'TEMPLATE_UPLOAD_FAILED';
      for (let attempt = 0; ; attempt++) {
        shutdown.signal.throwIfAborted();
        try {
          const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(options.timeoutMs ?? 15 * 60_000)]);
          const expires = now() + retentionSeconds * 1000;
          item.sent = 0;
          const url = new URL(await upload(file, signal, bytes => { item.sent = Math.min(bytes, file.size); }));
          signal.throwIfAborted();
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid fal storage URL');
          const saved = save.run(variant, url.href, expires, id);
          item.ready = true; item.sent = file.size;
          if (!saved.changes) await options.discard?.(url.href);
          return;
        } catch (error) {
          if (attempt === 2 || shutdown.signal.aborted) throw error;
          await delay((options.backoffMs ?? 1000) * 2 ** attempt, undefined, { signal: shutdown.signal });
        }
      }
    } catch {
      if (shutdown.signal.aborted) return;
      item.error = code;
      failed.set(key, { until: now() + 60_000, code });
      options.onFailure?.(id, code);
    } finally {
      if (copy) await rm(copy, { force: true }).catch(() => options.onFailure?.(id, 'INPUT_PREPARATION_FAILED'));
    }
  }
  function pump() {
    for (const [key, task] of queued) {
      if (shutdown.signal.aborted || active.size >= 2) break;
      if (resizing && task.variant) continue;
      queued.delete(key);
      active.set(key, transfer(task).finally(() => {
        if (!shutdown.signal.aborted) finish.run(task.id, task.variant);
        active.delete(key); pump();
      }));
    }
  }
  function resolveInputs(input: Inputs, retry = false) {
    const urls = new Map<string, string>();
    const needed = transfers(input);
    let exhausted: Failure | undefined;
    for (const task of needed) {
      const { id, variant } = task;
      const row = cached.get(id, variant, now() + 3600_000);
      if (row) { urls.set(id, row.url); continue; }
      const key = keyOf(task);
      const failure = failed.get(key);
      if (!retry && failure && failure.until > now()) { exhausted = failure.code; continue; }
      failed.delete(key);
      enqueue(task);
    }
    pump();
    if (exhausted) throw new GenerationFailure(exhausted, 'Template preparation or upload failed');
    return urls.size === needed.length ? urls : undefined;
  }
  for (const task of db.prepare<[], Transfer>('SELECT media_id AS id, variant FROM fal_template_pending').all()) {
    if (cached.get(task.id, task.variant, now() + 3600_000)) finish.run(task.id, task.variant);
    else enqueue(task);
  }
  pump();
  return {
    status, resolveInputs,
    warm(input: Inputs) { resolveInputs(input, true); },
    async invalidateMissing(input: Inputs) {
      const results = await Promise.all(transfers(input).map(async ({ id, variant }) => {
        const row = cached.get(id, variant, 0);
        if (!row) return false;
        try {
          const response = await (options.fetch ?? fetch)(row.url, { method: 'HEAD', redirect: 'error',
            signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(5000)]) });
          if (response.status !== 404 && response.status !== 410) return false;
          db.prepare('DELETE FROM fal_template_cache WHERE media_id=? AND variant=? AND url=?').run(id, variant, row.url);
          return true;
        } catch { return false; }
      }));
      return results.includes(true);
    },
    async stop() {
      shutdown.abort();
      queued.clear();
      await Promise.allSettled(active.values());
    },
  };
}
export type TemplateCache = ReturnType<typeof createTemplateCache>;
