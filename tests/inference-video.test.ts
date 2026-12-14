/** Real local MP4s and SQLite. The upload double owns all CDN URLs. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../src/server/db.js';
import { removeUnusedMaterials } from '../src/server/scenarios/cleanup.js';
import { videoVariant } from '../src/server/sessions/inference-video.js';
import { createTemplateCache } from '../src/server/sessions/template-cache.js';
import { models, recastId, videoProblem, wanEditId } from '../src/shared/scenarios.js';

const kling = 'kling/v4/video-to-video/edit';
const flash = 'kling/v4/flash/video-to-video';
const high = { videoId: 'source', referenceIds: [], model: kling, resolution: '1080p' };
const low = { ...high, resolution: '720p' };

test('input minima are endpoint specific, output caps only reduce larger inputs', () => {
  for (const model of [kling, flash]) {
    assert.equal(videoVariant({ width: 528, height: 960 }, model, '720p'), 'kling:700');
    assert.equal(videoVariant({ width: 1244, height: 700 }, model, '720p'), '');
    assert.equal(videoVariant({ width: 1280, height: 720 }, model, '720p'), '');
  }
  assert.equal(videoVariant({ width: 960, height: 528 }, kling, '1080p'), 'kling:700');
  assert.equal(videoVariant({ width: 1280, height: 720 }, kling, '1080p'), '');
  assert.equal(videoVariant({ width: 2160, height: 3840 }, kling, '1080p'), 'kling:1080');
  assert.equal(videoVariant({ width: 960, height: 528 }, recastId, '768P'), '');
  assert.equal(videoVariant({ width: 1920, height: 1080 }, recastId, '768P'), 'recast:768');
  assert.equal(videoVariant({ width: 960, height: 528 }, wanEditId, '720p'), '');
  assert.equal(videoVariant({ width: 1920, height: 1080 }, wanEditId, '720p'), 'wan:720');
  assert.equal(videoVariant({ width: 960, height: 528 }, 'fal-ai/kling-video/o1/video-to-video/edit'), '');
  const wan = models.find(m => m.id === wanEditId)!;
  const small = { id: 'source', kind: 'video' as const, width: 320, height: 180, size: 10, duration: 5, mime: 'video/mp4', fps: 24 };
  assert.equal(videoProblem(wan, small), undefined);
  assert.equal(videoVariant(small, wan.id, '720p'), 'wan:240');
  assert.ok(videoProblem(wan, { ...small, width: 1441 }));
  assert.ok(videoProblem(wan, { ...small, fps: 15 }));
});

async function until(ready: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for local preparation');
    await delay(10);
  }
}

test('portrait downscale survives restart, reuses one MP4 on retries and isolates old URLs and cleanup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reelme-variants-'));
  const legacy = openDatabase(dir);
  const path = join(dir, 'media', 'source');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=800x1200:r=24',
    '-f', 'lavfi', '-i', 'sine=f=440', '-t', '3', '-vf', 'setsar=3/4', '-c:v', 'libx264', '-threads', '2',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'mp4', path]);
  const original = await readFile(path);
  legacy.prepare("INSERT INTO slot_media(id,path,kind,mime,size,width,height,duration) VALUES ('source','source','video','video/mp4',?,800,1200,3)").run(original.length);
  legacy.exec(`
    DROP TABLE fal_template_cache;
    DROP TABLE fal_template_pending;
    CREATE TABLE fal_template_cache(media_id TEXT PRIMARY KEY REFERENCES slot_media(id) ON DELETE CASCADE, url TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE fal_template_pending(media_id TEXT PRIMARY KEY REFERENCES slot_media(id) ON DELETE CASCADE);
    INSERT INTO fal_template_cache VALUES ('source','https://cdn.test/original',9999999999999);
  `);
  legacy.close();
  const db = openDatabase(dir);
  const work = join(dir, 'media', 'fal-input');
  const first = createTemplateCache(db, dir, async () => { throw new Error('Unexpected upload'); });
  assert.equal(first.resolveInputs(high)?.get('source'), 'https://cdn.test/original');
  assert.equal(first.resolveInputs(low), undefined);
  await first.stop();
  assert.deepEqual(await readdir(work), []);
  assert.equal(db.prepare('SELECT count(*) FROM fal_template_pending').pluck().get(), 1);

  const files: Blob[] = [];
  const probes: string[] = [];
  const cache = createTemplateCache(db, dir, async file => {
    files.push(file);
    if (files.length === 1) throw new Error('Transient upload error');
    await writeFile(join(dir, 'uploaded.mp4'), Buffer.from(await file.arrayBuffer()));
    return 'https://cdn.test/resized';
  }, { backoffMs: 1, fetch: async url => { probes.push(String(url)); return new Response(null, { status: 410 }); } });
  t.after(async () => { await cache.stop(); db.close(); await rm(dir, { recursive: true, force: true }); });
  cache.warm(low);
  await until(() => !cache.status()?.pending);
  assert.equal(cache.resolveInputs(low)?.get('source'), 'https://cdn.test/resized');
  assert.equal(cache.resolveInputs(high)?.get('source'), 'https://cdn.test/original');
  assert.equal(files.length, 2);
  assert.equal(files[0], files[1]);
  assert.equal(files[0].type, 'video/mp4');
  const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', join(dir, 'uploaded.mp4')], { encoding: 'utf8' }));
  const [video, audio] = streams;
  assert.deepEqual([video.width, video.height, video.sample_aspect_ratio, video.codec_name, video.pix_fmt, audio.codec_name],
    [720, 1440, '1:1', 'h264', 'yuv420p', 'aac']);
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(await readdir(work), []);
  assert.equal(await cache.invalidateMissing(low), true);
  assert.deepEqual(probes, ['https://cdn.test/resized']);
  assert.equal(cache.resolveInputs(high)?.get('source'), 'https://cdn.test/original');
  cache.warm(low);
  await until(() => !cache.status()?.pending);
  assert.deepEqual(removeUnusedMaterials(db, dir, ['source']).sort(), ['https://cdn.test/original', 'https://cdn.test/resized']);
  assert.equal(db.prepare('SELECT count(*) FROM fal_template_cache').pluck().get(), 0);
});

test('failed preparation never uploads the invalid original or poisons a different variant', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reelme-invalid-'));
  const db = openDatabase(dir);
  await writeFile(join(dir, 'media', 'source'), 'broken');
  db.exec(`INSERT INTO slot_media(id,path,kind,mime,size,width,height) VALUES ('source','source','video','video/mp4',6,1600,900);
    INSERT INTO fal_template_cache(media_id,url,expires_at) VALUES ('source','https://cdn.test/original',9999999999999)`);
  let uploads = 0;
  const cache = createTemplateCache(db, dir, async () => { uploads++; return 'https://cdn.test/unexpected'; });
  t.after(async () => { await cache.stop(); db.close(); await rm(dir, { recursive: true, force: true }); });
  cache.warm(low);
  await until(() => !cache.status()?.pending);
  assert.throws(() => cache.resolveInputs(low), { code: 'INPUT_PREPARATION_FAILED' });
  assert.equal(uploads, 0);
  assert.equal(cache.resolveInputs(high)?.get('source'), 'https://cdn.test/original');
  assert.deepEqual(await readdir(join(dir, 'media', 'fal-input')), []);
});
