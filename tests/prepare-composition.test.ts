import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { prepareComposition } from '../src/server/scenarios/prepare-composition.js';
import { defaultComposition, wanEditId, type ConfiguredSlotInput } from '../src/shared/scenarios.js';

function ffmpeg(...args: string[]) {
  return execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args]);
}

test('saving produces a proportional translucent PNG, stamped H.264 edges, PCM stems and a frame-aligned music bed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'prepared-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = (name: string) => join(dir, name);
  const source = input('source.mp4'), music = input('music.wav'), mark = input('mark.png'), edge = input('edge.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=128x96:r=30:d=1.2', '-f', 'lavfi', '-i', 'sine=f=330:d=1.2', '-c:v', 'libx264', source);
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=128x96:r=30:d=0.2', '-c:v', 'libx264', edge);
  ffmpeg('-f', 'lavfi', '-i', 'sine=f=1000:d=0.1:r=48000', music);
  await sharp({ create: { width: 8, height: 4, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } }).png().toFile(mark);
  const composition = { ...defaultComposition(), opacity: 50, margin: 4, watermarkHeightPercent: 25, volumes: { intro: 0, middle: 25, outro: 100 } };
  const slot: ConfiguredSlotInput = { model: wanEditId, mode: 'multiV2V', participants: 1, photosPerParticipant: 1, resolution: '720p',
    description: 'Монтаж', visible: true, thumbnailId: '', simulateGeneration: true, simulationOutput: 'video', referenceIds: [], orientation: 'landscape', composition };
  const allocate = (key: string) => ({ id: key, path: input(key) });
  const result = await prepareComposition(slot, { source, music, watermark: mark, intro: edge, outro: edge, testVideoPath: source }, allocate);
  assert.deepEqual([result.width, result.height, result.introFrames, result.middleFrames, result.outroFrames], [128, 96, 6, 36, 6]);
  const png = await sharp(input(result.watermarkId!)).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([png.info.width, png.info.height, png.data[3]], [48, 24, 64]);
  const edgeFrame = ffmpeg('-i', input(result.introId!), '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
  const underWatermark = (75 * 128 + 100) * 3;
  assert.ok(edgeFrame[underWatermark + 1] > 50 && edgeFrame[underWatermark + 1] < 80);
  assert.ok(edgeFrame[1] < 8);
  const audio = (path: string) => ffmpeg('-i', path, '-vn', '-ac', '1', '-f', 's16le', '-');
  const edgeAudio = audio(input(result.outroId!));
  assert.equal(edgeAudio.length, 6 * 1600 * 2);
  assert.ok(!edgeAudio.some(value => value !== 0));
  assert.equal(audio(input(result.sourceAudioId!)).length, 36 * 1600 * 2);
  const bed = audio(input(result.musicId!));
  assert.equal(bed.length, 48 * 1600 * 2);
  assert.ok(!bed.subarray(0, 6 * 1600 * 2).some(value => value !== 0));
  const rms = (frame: number) => {
    let power = 0;
    for (let i = 0; i < 1600; i++) power += bed.readInt16LE((frame * 1600 + i) * 2) ** 2;
    return Math.sqrt(power / 1600);
  };
  assert.ok(rms(44) > 1000);
  assert.ok(Math.abs(rms(9) / rms(44) - 0.25) < 0.01);
  // The Wan payload takes its duration from the container, including audio tails.
  const wanSlot = { ...slot, simulateGeneration: false, simulationOutput: undefined, composition: defaultComposition() };
  const wan = await prepareComposition(wanSlot, { source }, key => ({ id: key, path: input('wan-' + key) }));
  assert.deepEqual([wan.width, wan.height, wan.middleFrames], [960, 720, 60]);
  const tail = input('audio-tail.mp4');
  ffmpeg('-i', source, '-f', 'lavfi', '-i', 'sine=f=330:d=3.6', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', tail);
  const longer = await prepareComposition(wanSlot, { source: tail }, key => ({ id: key, path: input('tail-' + key) }));
  assert.equal(longer.middleFrames, 120);
});
