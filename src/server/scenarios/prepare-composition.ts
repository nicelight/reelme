// Save-time rendering of immutable multiV2V materials. Edges and generated middles
// share H.264 parameters so the worker can concatenate their encoded video streams.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { wanEditId, type Composition, type ConfiguredSlotInput } from '../../shared/scenarios.js';
import type { PreparedComposition } from '../../shared/capture.js';
import { inspectCompositionClip } from '../composition-media.js';

const run = promisify(execFile);
const movieInput = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov'];
export const preparedVideoEncoding = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-threads', '2',
  '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '90000'];
const pcm = ['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2'];
type Timeline = Pick<PreparedComposition, 'introFrames' | 'middleFrames' | 'outroFrames'>;
type Output = 'introId' | 'outroId' | 'sourceAudioId' | 'watermarkId' | 'musicId';
interface Paths { source: string; intro?: string; outro?: string; watermark?: string; music?: string; testVideoPath?: string }

function frameCount(seconds: number) { return Math.max(1, Math.round(seconds * 30)); }
function boundedMargin(margin: number, width: number, height: number) {
  return Math.min(margin, Math.floor((Math.min(width, height) - 1) / 2));
}
export function stampOverlay(corner: Composition['corner'], margin: number, width: number, height: number) {
  const inset = boundedMargin(margin, width, height);
  const x = corner.endsWith('right') ? `W-w-${inset}` : inset;
  const y = corner.startsWith('bottom') ? `H-h-${inset}` : inset;
  return `overlay=x=${x}:y=${y}:repeatlast=1`;
}

async function ffmpeg(args: string[], frames: number) {
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '2', ...args],
    { timeout: Math.max(120_000, Math.ceil(frames / 30) * 10_000), maxBuffer: 2 * 1024 * 1024 });
}

export async function prepareMusic(input: string, output: string, timeline: Timeline, volumes: Composition['volumes']) {
  const middleEnd = timeline.introFrames + timeline.middleFrames;
  const total = middleEnd + timeline.outroFrames;
  // Exactly 1600 samples per output frame. Set gain at the boundary without
  // restarting playback of the looping track at either edit.
  const gain = `if(lt(n,${timeline.introFrames}),${volumes.intro / 100},if(lt(n,${middleEnd}),${volumes.middle / 100},${volumes.outro / 100}))`;
  const filters = `aresample=48000,aformat=channel_layouts=stereo,atrim=end_sample=${total * 1600},asetnsamples=n=1600:p=0,volume='${gain}':eval=frame`;
  await ffmpeg(['-stream_loop', '-1', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mp3,wav', '-i', input,
    '-map', '0:a:0', '-af', filters, ...pcm, '-f', 'wav', output], total);
}

async function renderEdge(input: string, output: string, clip: Awaited<ReturnType<typeof inspectCompositionClip>>,
  frames: number, width: number, height: number, settings: Composition, watermark?: string) {
  const args = [...movieInput, '-i', input];
  const videoFilter = `[0:${clip.video}]setpts=PTS-STARTPTS,fps=30,tpad=stop_mode=clone:stop_duration=${frames / 30},trim=end_frame=${frames},scale=${width}:${height},setsar=1,format=yuv420p`;
  const filters = [videoFilter + (watermark ? '[base]' : '[v]')];
  if (watermark) {
    args.push('-protocol_whitelist', 'file,pipe', '-f', 'png_pipe', '-i', watermark);
    filters.push(`[base][1:v]${stampOverlay(settings.corner, settings.margin, width, height)}[v]`);
  }
  const sound = clip.audio == null ? 'anullsrc=r=48000:cl=stereo,' :
    `[0:${clip.audio}]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad,`;
  filters.push(`${sound}atrim=end_sample=${frames * 1600}[a]`);
  await ffmpeg([...args, '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', ...preparedVideoEncoding,
    ...pcm, '-f', 'mov', output], frames);
}

export async function prepareComposition(slot: ConfiguredSlotInput, paths: Paths,
  allocate: (key: Output) => { id: string; path: string }): Promise<PreparedComposition> {
  const settings = slot.composition;
  if (!settings || !slot.resolution) throw new Error('Не заданы параметры монтажа');
  const [source, test, intro, outro] = await Promise.all([
    inspectCompositionClip(paths.source), paths.testVideoPath && inspectCompositionClip(paths.testVideoPath),
    paths.intro && inspectCompositionClip(paths.intro), paths.outro && inspectCompositionClip(paths.outro),
  ]);
  const shortSide = test ? Math.min(test.width, test.height) : Number.parseInt(slot.resolution, 10);
  if (!Number.isInteger(shortSide) || shortSide <= 0) throw new Error('Не задано разрешение монтажа');
  const even = (size: number) => Math.max(2, 2 * Math.round(size / 2));
  const width = even(shortSide * Math.max(1, source.ratio));
  const height = even(shortSide / Math.min(1, source.ratio));
  const seconds = test ? test.duration : slot.duration ?? (slot.model === wanEditId ? Math.max(2, Math.round(source.containerDuration)) : source.duration);
  const plan: PreparedComposition = { width, height, introFrames: intro ? frameCount(intro.duration) : 0,
    middleFrames: frameCount(seconds), outroFrames: outro ? frameCount(outro.duration) : 0 };
  let watermark: string | undefined;
  if (paths.watermark && settings.opacity > 0) {
    const out = allocate('watermarkId');
    const margin = boundedMargin(settings.margin, width, height);
    const targetHeight = Math.max(1, Math.round(height * (settings.watermarkHeightPercent ?? 10) / 100));
    // Raw RGBA gives the same opacity semantics for a JPEG and a translucent PNG.
    const mark = await sharp(paths.watermark).rotate().resize({ width: width - 2 * margin, height: Math.min(height - 2 * margin, targetHeight), fit: 'inside' })
      .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let i = 3; i < mark.data.length; i += 4) mark.data[i] = Math.round(mark.data[i] * settings.opacity / 100);
    await sharp(mark.data, { raw: { width: mark.info.width, height: mark.info.height, channels: 4 } }).png().toFile(out.path);
    watermark = out.path;
    plan.watermarkId = out.id;
  }
  if (paths.intro && intro) {
    const out = allocate('introId');
    await renderEdge(paths.intro, out.path, intro, plan.introFrames, width, height, settings, watermark);
    plan.introId = out.id;
  }
  if (paths.outro && outro) {
    const out = allocate('outroId');
    await renderEdge(paths.outro, out.path, outro, plan.outroFrames, width, height, settings, watermark);
    plan.outroId = out.id;
  }
  if (source.audio != null) {
    const out = allocate('sourceAudioId');
    const frames = frameCount(source.duration);
    await ffmpeg([...movieInput, '-i', paths.source, '-map', `0:${source.audio}`, '-af',
      `asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,apad,atrim=end_sample=${frames * 1600}`,
      ...pcm, '-f', 'wav', out.path], frames);
    plan.sourceAudioId = out.id;
  }
  if (paths.music) {
    const out = allocate('musicId');
    await prepareMusic(paths.music, out.path, plan, settings.volumes);
    plan.musicId = out.id;
  }
  return plan;
}
