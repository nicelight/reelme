// Local composition for multiV2V. Only the middle clip comes from the provider.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { inspectCompositionClip } from '../composition-media.js';
import type { Composition } from '../../shared/scenarios.js';

const run = promisify(execFile);
const movieInput = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov'];
export interface VideoComposition {
  settings: Composition;
  source: string;
  intro?: string;
  outro?: string;
  watermark?: string;
  music?: string;
}

export async function composeVideo(middlePath: string, output: string, temporaryDir: string, config: VideoComposition, onMiddleFrames?: (frames: number) => void) {
  const settings = config.settings;
  const [middle, source, intro, outro] = await Promise.all([
    inspectCompositionClip(middlePath), inspectCompositionClip(config.source),
    config.intro && inspectCompositionClip(config.intro), config.outro && inspectCompositionClip(config.outro),
  ]);
  onMiddleFrames?.(Math.max(1, Math.round(middle.duration * 30)));
  const args: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '2'];
  let inputs = 0;
  const input = (options: string[], path: string) => {
    args.push(...options, '-i', path);
    return inputs++;
  };
  // Fit the source's display ratio into the generated frame, including anamorphic inputs.
  const even = (value: number) => Math.max(2, 2 * Math.round(value / 2));
  const width = even(Math.min(middle.width, middle.height * source.ratio));
  const height = even(width / source.ratio);
  const segments = [
    ...(intro ? [{ clip: intro, volume: settings.volumes.intro }] : []),
    { clip: middle, volume: settings.volumes.middle },
    ...(outro ? [{ clip: outro, volume: settings.volumes.outro }] : []),
  ];
  const filters: string[] = [];
  let frames = 0;
  const boundaries: { start: number; volume: number }[] = [];
  for (const [i, { clip, volume }] of segments.entries()) {
    const idx = input(movieInput, clip.path);
    const audioClip = clip === middle ? source : clip;
    const hasSourceSound = clip === middle && source.audio != null;
    const audioIdx = hasSourceSound ? input(movieInput, source.path) : idx;
    const clipFrames = Math.max(1, Math.round(clip.duration * 30));
    const duration = clipFrames / 30;
    boundaries.push({ start: frames / 30, volume });
    frames += clipFrames;
    const scaledWidth = Math.min(width, even(height * clip.ratio));
    const scaledHeight = Math.min(height, even(scaledWidth / clip.ratio));
    filters.push(`[${idx}:${clip.video}]setpts=PTS-STARTPTS,scale=${scaledWidth}:${scaledHeight},pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,tpad=stop_mode=clone:stop_duration=${duration},trim=end_frame=${clipFrames},format=yuv420p[v${i}]`);
    const sound = (track: string, label: string) => filters.push(
      `${track}asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=${duration}[${label}]`);
    if (hasSourceSound && middle.audio != null) {
      sound(`[${audioIdx}:${audioClip.audio}]`, 'original');
      sound(`[${idx}:${middle.audio}]`, 'generated');
      filters.push(`[original][generated]amix=inputs=2:normalize=1[a${i}]`);
    } else if (audioClip.audio != null) {
      sound(`[${audioIdx}:${audioClip.audio}]`, `a${i}`);
    } else if (clip.audio != null) {
      sound(`[${idx}:${clip.audio}]`, `a${i}`);
    } else {
      filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${duration}[a${i}]`);
    }
  }
  filters.push(segments.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${segments.length}:v=1:a=1[video][audio]`);
  let video = 'video';
  if (config.watermark && settings.opacity > 0) {
    const margin = Math.min(settings.margin, Math.floor((Math.min(width, height) - 1) / 2));
    const markPath = join(temporaryDir, 'watermark.png');
    await sharp(config.watermark).rotate().resize({ width: width - margin * 2, height: height - margin * 2,
      fit: 'inside', withoutEnlargement: true }).png().toFile(markPath);
    const idx = input(['-protocol_whitelist', 'file,pipe', '-f', 'png_pipe'], markPath);
    const x = settings.corner.endsWith('right') ? `W-w-${margin}` : margin;
    const y = settings.corner.startsWith('bottom') ? `H-h-${margin}` : margin;
    filters.push(`[${idx}:v]format=rgba,colorchannelmixer=aa=${settings.opacity / 100}[mark]`,
      `[video][mark]overlay=x=${x}:y=${y}:repeatlast=1[stamped]`);
    video = 'stamped';
  }
  let audio = 'audio';
  if (config.music) {
    const idx = input(['-stream_loop', '-1', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mp3,wav'], config.music);
    let gain = String(boundaries[0].volume / 100);
    for (const { start, volume } of boundaries.slice(1)) gain = `if(lt(t,${start}),${gain},${volume / 100})`;
    filters.push(`[${idx}:a:0]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${frames / 30},volume='${gain}':eval=frame[music]`,
      '[audio][music]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97:level=0:latency=1[mix]');
    audio = 'mix';
  }
  await run('ffmpeg', [...args, '-filter_complex', filters.join(';'), '-map', `[${video}]`, '-map', `[${audio}]`,
    '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-y', output],
    { timeout: Math.max(120_000, Math.ceil(frames / 30) * 10_000), maxBuffer: 2 * 1024 * 1024 });
}
