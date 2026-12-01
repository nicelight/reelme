import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { prepareVideo } from '../src/server/sessions/video.js';
import { defaultComposition } from '../src/shared/scenarios.js';

function ffmpeg(...args: string[]) {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args]);
}

function clip(path: string, color: string, seconds: number, frequency?: number) {
  const audio = frequency ? ['-f','lavfi','-i',`sine=f=${frequency}`] : [];
  ffmpeg('-f','lavfi','-i',`color=c=${color}:s=128x96:r=15`, ...audio, '-t', String(seconds), '-c:v','libx264', path);
}

function toneStrength(samples: Buffer, hz: number, start: number) {
  let real = 0, imag = 0;
  const count = 2000;
  for (let i = 0; i < count; i++) {
    const value = samples.readInt16LE(2 * (start * 8000 + i)) / 32768;
    const angle = 2 * Math.PI * hz * i / 8000;
    real += value * Math.cos(angle);
    imag += value * Math.sin(angle);
  }
  return 2 * Math.hypot(real, imag) / count;
}

test('assembled file preserves clip order, stamp geometry, both middle tracks and per-part gains across music loops', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reelme-assembly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const intro = join(dir, 'before.mp4'), source = join(dir, 'source.mp4'), middle = join(dir, 'generated.mp4');
  const outro = join(dir, 'after.mp4'), music = join(dir, 'music.wav'), watermark = join(dir, 'stamp.png');
  clip(intro, 'red', 1); clip(source, 'black', 1, 500); clip(middle, 'green', 2, 1000); clip(outro, 'blue', 1);
  ffmpeg('-f', 'lavfi', '-i', 'sine=f=1500:d=0.2', music);
  await sharp({ create: { width: 16, height: 16, channels: 4, background: '#fff' } }).png().toFile(watermark);
  const bytes = await readFile(middle);
  const settings = { ...defaultComposition(), margin: 8, opacity: 50, volumes: { intro: 0, middle: 25, outro: 100 } };
  const result = await prepareVideo(dir, 'session', 'local', async () => new Response(bytes), undefined,
    { intro, source, outro, watermark, music, settings });
  const file = join(dir, 'media', result.video_path);
  assert.deepEqual([result.width, result.height], [128, 96]);
  assert.ok(Math.abs(result.duration - 4) < 0.06);
  for (const [time, channel] of [[0.5, 0], [1.5, 1], [3.5, 2]]) {
    const frame = ffmpeg('-ss', String(time), '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
    const outer = frame.subarray(0, 3);
    assert.ok(outer[channel] > 100 && outer[(channel + 1) % 3] < 15, 'pixel outside the stamp has the expected clip color');
    const pixel = frame.subarray((80 * 128 + 112) * 3);
    assert.ok(pixel[(channel + 1) % 3] > 95 && pixel[(channel + 1) % 3] < 155, 'half-transparent white mark in bottom-right');
  }
  const pcm = ffmpeg('-i', file, '-map', '0:a', '-ar', '8000', '-ac', '1', '-f', 's16le', '-');
  assert.ok(toneStrength(pcm, 1500, 0.5) < 0.001, 'intro music muted');
  assert.ok(toneStrength(pcm, 500, 1.5) > 0.02, 'middle source is audible');
  assert.ok(toneStrength(pcm, 1000, 1.5) > 0.02, 'middle generated sound is audible');
  assert.ok(toneStrength(pcm, 500, 2.5) < 0.001, 'short source sound ends during the generated clip');
  const quiet = toneStrength(pcm, 1500, 2.5), loud = toneStrength(pcm, 1500, 3.5);
  assert.ok(quiet > 0.01 && Math.abs(quiet / loud - 0.25) < 0.04, 'short background loops with distinct gains');
  assert.deepEqual((await readdir(join(dir, 'media', 'sessions', 'session'))).sort(), ['result.jpg', 'result.mp4']);
});

test('middle-only edit with no optional media or audio produces a playable result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reelme-assembly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'silent.mp4');
  clip(source, 'blue', 0.4);
  const bytes = await readFile(source);
  const result = await prepareVideo(dir, 'solo', 'local', async () => new Response(bytes), undefined,
    { source, settings: defaultComposition() });
  assert.ok(Math.abs(result.duration - 0.4) < 0.05);
});

test('resume after interrupted composition reuses completed download, replaces partial render and controls peaks from loud music', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reelme-assembly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = join(dir, 'media', 'sessions', 'resume');
  const work = join(session, 'composition');
  const interrupted = join(work, 'attempts', 'render-interrupted');
  await mkdir(interrupted, { recursive: true });
  await writeFile(join(interrupted, 'assembled.mp4'), 'interrupted');
  const source = join(dir, 'source.mp4'), music = join(dir, 'music.mp3');
  clip(source, 'black', 1);
  const tone = 'aevalsrc=0.85*sin(2*PI*1000*t)|0.85*sin(2*PI*1000*t):s=48000:d=4';
  ffmpeg('-f', 'lavfi', '-i', tone, '-q:a', '1', music);
  ffmpeg('-i', source, '-i', music, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-t', '1', join(work, 'generated.mp4'));
  const settings = { ...defaultComposition(), volumes: { intro: 100, middle: 100, outro: 100 } };
  const result = await prepareVideo(dir, 'resume', 'local', async () => { throw new Error('Completed download must survive restart'); },
    undefined, { source, music, settings });
  const pcm = ffmpeg('-i', join(dir, 'media', result.video_path), '-map', '0:a', '-f', 'f32le', '-');
  assert.ok(Math.abs(result.duration - 1) < 0.05, 'long MP3 ends with the one-second video');
  let peak = 0;
  for (let offset = 48000; offset < 192000; offset += 4) peak = Math.max(peak, Math.abs(pcm.readFloatLE(offset)));
  assert.ok(peak > 0.9 && peak < 1.01, `hot mix peak ${peak}`);
  assert.deepEqual((await readdir(session)).sort(), ['result.jpg', 'result.mp4']);
});
