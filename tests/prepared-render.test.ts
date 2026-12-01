/** Verify stream-copy of both prepared edges and the duration fallback with real FFmpeg. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPreparedComposition } from '../src/server/sessions/render-composition.js';
import { preparedVideoEncoding } from '../src/server/scenarios/prepare-composition.js';
import { defaultComposition } from '../src/shared/scenarios.js';

function ffmpeg(...args: string[]) {
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args]);
}

function packets(file: string): { pts_time: string; data_hash: string }[] {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_packets',
    '-show_entries', 'packet=pts_time,data_hash', '-show_data_hash', 'sha256', '-of', 'json', file], { encoding: 'utf8' })).packets;
}

test('prepared render copies edge packets, preserves AI length and reads original music only for a duration mismatch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reelme-prepared-render-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const intro = join(dir, 'intro.mov'), outro = join(dir, 'outro.mov');
  const generated = join(dir, 'generated.mp4'), sourceAudio = join(dir, 'voice.wav');
  const music = join(dir, 'planned.wav'), originalMusic = join(dir, 'short.wav');
  for (const [file, seconds] of [[intro, '0.4'], [outro, '0.6']] as const) {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=120x90:r=30', '-f', 'lavfi', '-i', 'anullsrc=cl=stereo:r=48000',
      '-t', seconds, ...preparedVideoEncoding, '-c:a', 'pcm_s16le', file);
  }
  ffmpeg('-f', 'lavfi', '-i', 'color=s=96x96:r=15', '-f', 'lavfi', '-i', 'sine=f=880', '-t', '1', '-c:v', 'libx264', generated);
  for (const [file, seconds] of [[sourceAudio, 0.2], [music, 2], [originalMusic, 0.25]] as const) {
    ffmpeg('-f', 'lavfi', '-i', `sine=f=440:d=${seconds}`, '-ar', '48000', '-ac', '2', file);
  }
  const introPackets = packets(intro), outroPackets = packets(outro);
  for (const middleFrames of [30, 17, 50]) {
    const work = join(dir, String(middleFrames));
    await mkdir(work);
    const output = join(work, 'result.mp4');
    let fallbackReads = 0;
    let observed = 0;
    await renderPreparedComposition(generated, output, work, {
      settings: defaultComposition(), plan: { width: 120, height: 90, introFrames: 12, middleFrames, outroFrames: 18 },
      intro, outro, sourceAudio, music, originalMusic: () => { fallbackReads++; return originalMusic; },
    }, frames => { observed = frames; });
    assert.equal(observed, 30);
    assert.equal(fallbackReads, middleFrames === 30 ? 0 : 1);
    const result = packets(output);
    assert.equal(result.length, 60);
    assert.ok(result.every((packet, index) => Math.abs(Number(packet.pts_time) - index / 30) < 0.001));
    // The concat demuxer can insert SPS/PPS before the first IDR. All subsequent
    // compressed packets are byte-identical to the corresponding saved asset.
    for (const [clip, offset] of [[introPackets, 0], [outroPackets, 42]] as const) {
      assert.deepEqual(result.slice(offset + 1, offset + clip.length).map(p => p.data_hash), clip.slice(1).map(p => p.data_hash));
    }
  }
});
