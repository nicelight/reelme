/** The real Video service observes one emulated paid job while the separate
 * Photo process stops. Both use disposable SQLite/files; the output is a local MP4. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { fixture, imageBytes, seedLegacySlot, videoBytes } from '../../../tests/helpers.js';
import { createApp as createVideoApp } from '../../../src/server/app.js';
import { openDatabase } from '../../../src/server/db.js';
import { photoProcess } from './photo-process.js';

test('остановка отдельного Photo оставляет действующему Video собственную очередь и выдачу', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photoprint-independence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const photo = await photoProcess(dir, true);
  t.after(photo.stop);
  const f = await fixture();
  t.after(() => f.close());
  const cookie = await f.login();
  const image = await imageBytes();
  const thumb = await f.upload(cookie, image);
  const guest = await f.upload(cookie, await sharp(image).jpeg().toBuffer(), 'image/jpeg', 'guest.jpg');
  const mp4 = await videoBytes(f.root, 5);
  const source = await f.upload(cookie, mp4, 'video/mp4', 'source.mp4');
  const db = openDatabase(f.config.dataDir);
  let slotId: string;
  try {
    slotId = seedLegacySlot(db, {
      mode: 'V2V', model: 'minimax/h3-max/recast', description: 'Независимая видеоочередь', visible: false,
      thumbnailId: thumb.id, testPhotoId: guest.id, videoId: source.id, resolution: '768P',
      recastShotsConfirmed: true, referenceIds: [], simulateGeneration: false,
    }).id;
  } finally { db.close(); }

  let allowCompletion = false;
  let submits = 0;
  let polls = 0;
  const video = await createVideoApp(f.config, {
    now: () => Date.UTC(2026, 0, 1),
    generation: {
      intervalMs: 15, client: {
        async submit() {
          submits++;
          return { request_id: 'video-job', status_url: 'https://provider.invalid/status', response_url: 'https://provider.invalid/result' };
        },
        async status() { polls++; return { status: allowCompletion ? 'COMPLETED' : 'IN_PROGRESS' }; },
        async result() { return { video: { url: 'https://provider.invalid/video.mp4' } }; },
      },
      download: async () => new Response(new Uint8Array(mp4)),
    },
  });
  t.after(() => video.close());
  const origin = await video.listen({ host: '127.0.0.1', port: 0 });
  const base = origin + '/api/admin/slots/' + slotId;
  const started = await fetch(base + '/test-generations', {
    method: 'POST', headers: { cookie, origin: f.config.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ startRequestId: randomUUID() }),
  });
  assert.equal(started.status, 201, await started.clone().text());
  const { sessionId } = await started.json();
  async function waitFor(check: () => boolean | Promise<boolean>) {
    const deadline = Date.now() + 12_000;
    while (!await check()) {
      assert.ok(Date.now() < deadline, 'Video does not advance in the isolated fixture');
      await delay(30);
    }
  }
  await waitFor(() => polls > 0);
  await photo.stop();
  await assert.rejects(fetch(photo.origin + '/photo/api/auth/session'));
  allowCompletion = true;
  await waitFor(async () => {
    const result = await fetch(base + '/sessions/' + sessionId, { headers: { cookie } });
    const { state } = await result.json();
    assert.notEqual(state, 'failed'); return state === 'ready';
  });
  const response = await fetch(base + '/results/' + sessionId + '/video', { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /video\/mp4/);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert.equal(submits, 1);
  await photo.start();
  assert.equal((await fetch(base + '/results/' + sessionId + '/video', { headers: { cookie } })).status, 200);
});
