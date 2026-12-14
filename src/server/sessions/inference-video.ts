/** Only the CDN upload may use this temporary MP4. The slot, composition and
 * session history retain the original. Input limits: docs/slot-setup/matrix.md. */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { isKling4Edit, MAX_VIDEO_UPLOAD_BYTES, recastId, wanEditId, type Media } from '../../shared/scenarios.js';
import { inspectCompositionClip, movieInput } from '../composition-media.js';

const run = promisify(execFile);
const limits = {
  kling: { min: 700, max: 4553, aspect: 2.5, bytes: MAX_VIDEO_UPLOAD_BYTES },
  wan: { min: 240, max: 4096, aspect: 8, bytes: 100_000_000 },
  recast: { min: 0, max: Infinity, aspect: Infinity, bytes: MAX_VIDEO_UPLOAD_BYTES },
};

// Empty variant is the byte-for-byte original, including pre-migration CDN URLs.
// Output resolution caps the short side. It is never the minimum input size.
export function videoVariant(media: Pick<Media, 'width' | 'height'>, model?: string, resolution?: string) {
  const profile = model && isKling4Edit(model) ? 'kling' : model === wanEditId ? 'wan' : model === recastId ? 'recast' : undefined;
  if (!profile) return '';
  const { min, max, aspect } = limits[profile];
  const short = Math.min(media.width, media.height);
  const long = Math.max(media.width, media.height);
  const cap = resolution ? Number.parseInt(resolution, 10) : Infinity;
  if (short >= min && short <= cap && long <= max && long <= short * aspect) return '';
  return `${profile}:${Math.max(min, Math.min(cap, short))}`;
}

export async function resizeInferenceVideo(source: string, output: string, variant: string, signal: AbortSignal) {
  const [profile, target] = variant.split(':');
  const { min, max, aspect, bytes } = limits[profile as keyof typeof limits];
  const clip = await inspectCompositionClip(source, signal);
  const ratio = Math.max(clip.ratio, 1 / clip.ratio);
  // FFmpeg autorotates before scaling. Convert non-square pixels to square ones.
  // Recast only downsizes. Even an extreme pixel aspect must not expand its long side.
  const maxLong = profile === 'recast' ? Math.max(clip.width, clip.height) : max;
  const short = 2 * Math.floor(Math.min(Number(target), maxLong / ratio) / 2);
  if (!Number.isSafeInteger(short) || short < Math.max(2, min) || ratio > aspect) {
    throw new Error('Unsupported inference video geometry');
  }
  const long = 2 * Math.min(Math.round(short * ratio / 2), Math.floor(short * aspect / 2));
  const [width, height] = clip.ratio >= 1 ? [long, short] : [short, long];
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror',
    '-threads', '2', '-filter_threads', '2', ...movieInput, '-i', source,
    '-map', `0:${clip.video}`, '-map', '0:a:0?', '-vf', `scale=${width}:${height},setsar=1`,
    '-c:v', 'libx264', '-threads:v', '2', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    ...(clip.audioCodec === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']),
    '-movflags', '+faststart', '-fs', String(bytes), '-n', output],
    { signal, timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 });
  // -fs can stop encoding early with exit code zero.
  if ((await stat(output)).size >= bytes) throw new Error('Inference copy exceeds size limit');
  const result = await inspectCompositionClip(output, signal);
  if (result.width !== width || result.height !== height || Math.abs(result.duration - clip.duration) > 0.1 ||
      (clip.audio != null && result.audio == null)) throw new Error('Invalid inference copy');
}
