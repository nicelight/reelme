/** Display geometry, stream indexes and timeline for the first playable video track. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const movieInput = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov'];

interface Stream {
  index: number;
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  sample_aspect_ratio?: string;
  disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[];
  tags?: { rotate?: string };
}

export async function inspectCompositionClip(path: string, signal?: AbortSignal) {
  const { stdout } = await run('ffprobe', ['-v', 'error', ...movieInput, '-show_streams', '-show_format', '-of', 'json', path],
    { signal, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
  const probe = JSON.parse(stdout) as { streams: Stream[]; format: { duration: string } };
  const video = probe.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const duration = Number(video?.duration) || Number(probe.format.duration);
  if (!video?.width || !video.height || !Number.isFinite(duration) || duration <= 0) throw new Error('No usable video stream');
  const rotation = video.side_data_list?.find(s => s.rotation != null)?.rotation ?? Number(video.tags?.rotate ?? 0);
  const swap = Math.abs(rotation % 180) === 90;
  const [sarNum, sarDen] = (video.sample_aspect_ratio ?? '').split(':').map(Number);
  const sar = sarNum > 0 && sarDen > 0 ? sarNum / sarDen : 1;
  const ratio = video.width * sar / video.height;
  const audio = probe.streams.find(s => s.codec_type === 'audio');
  return { path, containerDuration: Number(probe.format.duration) || duration, ratio: swap ? 1 / ratio : ratio,
    video: video.index, audio: audio?.index, audioCodec: audio?.codec_name, duration,
    width: swap ? video.height : video.width, height: swap ? video.width : video.height };
}
