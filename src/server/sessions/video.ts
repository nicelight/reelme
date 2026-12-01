/** Module contract: streams a provider result into private session storage, then
 * reads container metadata and extracts one JPEG for the result card. Publishes metadata only
 * after both files succeed; failures remove partial outputs. No SQL or submit.
 * FFmpeg can read only the local MP4/MOV container, never referenced network URLs. */
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomInt } from 'node:crypto';
import { composeVideo, type VideoComposition } from './compose-video.js';
import { renderPreparedComposition, type PreparedRender } from './render-composition.js';
import { GenerationFailure } from './generation-errors.js';
const run = promisify(execFile);
export class InvalidVideo extends Error {}
export interface PreparedVideo { video_path: string; frame_path: string; video_size: number; frame_size: number; width: number; height: number; duration: number }
/** Card frames use 5–12 seconds, or 1–3 seconds before the end of shorter clips.
 * Treat the exact end as unavailable; very short clips safely fall back to zero. */
export function cardFrameTime(duration: number, pick: (min: number, max: number) => number = randomInt) {
  const selected = pick(5, 13);
  return selected < duration ? selected : Math.max(0, duration - pick(1, 4));
}
export async function prepareVideo(dataDir: string, sessionId: string, resultUrl: string, transport: typeof fetch = fetch, observe?: (step: 'video.download' | 'video.compose' | 'video.probe' | 'video.frame', outcome: 'started' | 'succeeded', httpStatus?: number) => void, composition?: VideoComposition | PreparedRender, onMiddleFrames?: (frames: number) => void): Promise<PreparedVideo> {
  const relative = `sessions/${sessionId}/result.mp4`;
  const frameRelative = `sessions/${sessionId}/result.jpg`;
  const video = join(dataDir, 'media', relative); const frame = join(dataDir, 'media', frameRelative);
  const workDir = join(dataDir, 'media', 'sessions', sessionId, 'composition');
  const downloaded = composition ? join(workDir, 'generated.mp4') : video;
  let attemptDir: string | undefined;
  await mkdir(join(dataDir, 'media', 'sessions', sessionId), { recursive: true, mode: 0o700 });
  try {
    if (composition) {
      await mkdir(workDir, { recursive: true, mode: 0o700 });
      // A crashed process may have left FFmpeg writing into its own directory.
      // Unlink it before starting a uniquely named attempt in the same session.
      const attempts = join(workDir, 'attempts');
      await rm(attempts, { recursive: true, force: true });
      await mkdir(attempts, { mode: 0o700 });
      attemptDir = await mkdtemp(join(attempts, 'render-'));
    }
    observe?.('video.download', 'started');
    // Only a completed download is renamed here. Recover it after a crash during rendering.
    const cachedBytes = composition ? await stat(downloaded).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }) : undefined;
    if (!cachedBytes?.size) {
      const response = await transport(resultUrl, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {});
        if (response.status === 410) throw new GenerationFailure('RESULT_GONE', 'Download HTTP 410');
        throw Object.assign(new Error(`Download HTTP ${response.status}`), {status: response.status});
      }
      const partial = attemptDir ? join(attemptDir, 'download.mp4') : downloaded;
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(partial, { mode: 0o600 }));
      if (!(await stat(partial)).size) throw new InvalidVideo('Empty result');
      if (partial !== downloaded) await rename(partial, downloaded);
      observe?.('video.download', 'succeeded', response.status);
    } else {
      observe?.('video.download', 'succeeded');
    }
    if (composition && attemptDir) {
      observe?.('video.compose', 'started');
      try {
        const assembled = join(attemptDir, 'assembled.mp4');
        if ('plan' in composition) await renderPreparedComposition(downloaded, assembled, attemptDir, composition, onMiddleFrames);
        else await composeVideo(downloaded, assembled, attemptDir, composition, onMiddleFrames);
        await rename(assembled, video);
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
        throw new GenerationFailure('COMPOSITION_FAILED', 'Local composition failed', { cause: error });
      }
      observe?.('video.compose', 'succeeded');
    }
    const size = (await stat(video)).size;
    observe?.('video.probe', 'started');
    try {
      const input = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov'];
      const { stdout } = await run('ffprobe', ['-v', 'error', ...input, '-show_streams', '-show_format', '-of', 'json', video], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
      const probe = JSON.parse(stdout);
      const stream = probe.streams.find((s: { codec_type: string; disposition?: { attached_pic: number } }) => s.codec_type === 'video' && !s.disposition?.attached_pic);
      const duration = Number(probe.format.duration);
      if (!stream?.width || !stream.height || !Number.isFinite(duration) || duration <= 0) throw new Error('Missing video track');
      if (!composition) onMiddleFrames?.(Math.max(1, Math.round((Number(stream.duration) || duration) * 30)));
      observe?.('video.probe', 'succeeded');
      observe?.('video.frame', 'started');
      const frameTime = cardFrameTime(duration);
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...input, '-ss', String(frameTime), '-i', video, '-map', `0:${stream.index}`, '-frames:v', '1', '-q:v', '3', '-y', frame], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
      const frameSize = (await stat(frame)).size;
      if (!frameSize) throw new Error('Empty frame');
      observe?.('video.frame', 'succeeded');
      return { video_path: relative, frame_path: frameRelative, video_size: size, frame_size: frameSize, width: stream.width, height: stream.height, duration };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error; // Missing tool is retryable after installation.
      throw new InvalidVideo('Unplayable result', { cause: error });
    }
  } catch (error) {
    await Promise.all([rm(video, { force: true }), rm(frame, { force: true })]);
    throw error;
  } finally {
    if (composition) await rm(workDir, { recursive: true, force: true });
  }
}
