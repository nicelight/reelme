// Per-session work for a slot with pre-rendered media. Only its AI segment is encoded.
import { execFile } from 'node:child_process';
import { writeFile, link } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { PreparedComposition } from '../../shared/capture.js';
import type { Composition } from '../../shared/scenarios.js';
import { inspectCompositionClip } from '../composition-media.js';
import { prepareMusic, preparedVideoEncoding, stampOverlay } from '../scenarios/prepare-composition.js';

const run = promisify(execFile);
export interface PreparedRender {
  plan: PreparedComposition;
  settings: Composition;
  intro?: string;
  outro?: string;
  music?: string;
  originalMusic?: () => string;
  watermark?: string;
  sourceAudio?: string;
}

export async function renderPreparedComposition(generated: string, output: string, work: string, config: PreparedRender, onMiddleFrames?: (frames: number) => void) {
  const { plan, settings } = config;
  const middle = await inspectCompositionClip(generated);
  const frames = Math.max(1, Math.round(middle.duration * 30));
  onMiddleFrames?.(frames);
  const samples = frames * 1600; // 48 kHz PCM at 30 video frames/second
  const common = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '2'];
  const args = [...common, '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov', '-i', generated];
  const maxWidth = Math.min(plan.width, plan.height * middle.ratio);
  const width = Math.max(2, Math.round(maxWidth / 2) * 2);
  const height = Math.max(2, Math.min(plan.height, Math.round(width / middle.ratio / 2) * 2));
  const filters = [
    `[0:${middle.video}]setpts=PTS-STARTPTS,scale=${width}:${height},setsar=1,pad=${plan.width}:${plan.height}:(ow-iw)/2:(oh-ih)/2,fps=30,tpad=stop_mode=clone:stop_duration=${frames / 30},trim=end_frame=${frames},format=yuv420p[clip]`,
  ];
  let video = '[clip]';
  let nextInput = 1;
  if (config.watermark) {
    args.push('-protocol_whitelist', 'file,pipe', '-f', 'png_pipe', '-i', config.watermark);
    const overlay = stampOverlay(settings.corner, settings.margin, plan.width, plan.height);
    filters.push(`[clip][${nextInput++}:v]${overlay}[marked]`);
    video = '[marked]';
  }
  const sounds: string[] = [];
  if (config.sourceAudio) {
    args.push('-protocol_whitelist', 'file,pipe', '-f', 'wav', '-i', config.sourceAudio);
    filters.push(`[${nextInput}:a]apad,atrim=end_sample=${samples}[source]`);
    sounds.push('[source]');
  }
  if (middle.audio != null) {
    filters.push(`[0:${middle.audio}]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad,atrim=end_sample=${samples}[ai]`);
    sounds.push('[ai]');
  }
  const audio = sounds.length === 1 ? sounds[0] : '[sound]';
  if (sounds.length === 2) filters.push(`${sounds.join('')}amix=inputs=2:normalize=1[sound]`);
  if (!sounds.length) filters.push(`anullsrc=r=48000:cl=stereo,atrim=end_sample=${samples}[sound]`);
  const center = join(work, 'middle.mov');
  await run('ffmpeg', [...args, '-filter_complex', filters.join(';'), '-map', video, '-map', audio,
    ...preparedVideoEncoding, '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-y', center],
    { timeout: Math.max(120_000, frames / 30 * 10_000) });

  // Hard links in the private attempt directory keep the concat manifest independent
  // of data directory spelling. The demuxer accepts only these fixed relative names.
  const segments: string[] = [];
  if (config.intro) {
    await link(config.intro, join(work, 'intro.mov'));
    segments.push('intro.mov');
  }
  segments.push('middle.mov');
  if (config.outro) {
    await link(config.outro, join(work, 'outro.mov'));
    segments.push('outro.mov');
  }
  const manifest = join(work, 'parts.ffconcat');
  await writeFile(manifest, segments.map(name => `file '${name}'\n`).join(''));
  const mux = [...common, '-protocol_whitelist', 'file', '-format_whitelist', 'concat,mov', '-f', 'concat', '-safe', '1', '-i', manifest];
  let music = config.music;
  if (music && frames !== plan.middleFrames) {
    if (!config.originalMusic) throw new Error('Missing music for a changed AI duration');
    music = join(work, 'adjusted.wav');
    await prepareMusic(config.originalMusic(), music, { introFrames: plan.introFrames, middleFrames: frames, outroFrames: plan.outroFrames }, settings.volumes);
  }
  if (music) {
    mux.push('-protocol_whitelist', 'file', '-f', 'wav', '-i', music, '-filter_complex',
      '[0:a][1:a]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97:level=0:latency=1[mix]');
  }
  mux.push('-map', '0:v', '-map', music ? '[mix]' : '0:a');
  const total = (plan.introFrames + frames + plan.outroFrames) / 30;
  await run('ffmpeg', [...mux, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-y', output],
    { timeout: Math.max(120_000, total * 1000) });
}
