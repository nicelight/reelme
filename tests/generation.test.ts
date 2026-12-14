/** Recast acceptance on real SQLite/files/FFmpeg with explicit fake fal transport.
 * No paid calls or external input uploads occur in this suite. Source: docs/slot-setup/matrix.md. */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { fixture, imageBytes, videoBytes, multipart } from './helpers.js';
import { inspectMedia } from '../src/server/scenarios/media.js';
import { openDatabase } from '../src/server/db.js';
import { createTemplateCache, falTemplateUpload } from '../src/server/sessions/template-cache.js';
import { publishReady } from '../src/server/sessions/receive.js';
import { createGenerationWorker } from '../src/server/sessions/generation.js';
import { falHistoryReason } from '../src/server/sessions/generation-errors.js';
import { createFalTransport, falHeaders, type FalTransport } from '../src/server/sessions/fal.js';
import { createApp } from '../src/server/app.js';
import type { CaptureStatus } from '../src/shared/capture.js';

const installation = { authorization: `Bearer ${'a'.repeat(43)}` };
const endpoint = 'minimax/h3-max/recast';
const receipt = (id: string) => ({ request_id: id, status_url: `https://queue.fal.run/minimax/h3-max/requests/${id}/status`, response_url: `https://queue.fal.run/minimax/h3-max/requests/${id}`, cancel_url: `https://queue.fal.run/minimax/h3-max/requests/${id}/cancel` });
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function eventually(check: () => void | Promise<void>) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    try { await check(); return; }
    catch (error) { if (performance.now() >= deadline) throw error; }
    await delay(20);
  }
}
async function setup(t: TestContext) {
  const f = await fixture(); t.after(() => f.close());
  const cookie = await f.login();
  const thumb = await f.upload(cookie, await imageBytes());
  const bytes = await videoBytes(f.root, 5);
  const clip = await f.importTemplate(cookie, bytes);
  const input = { participants: 1, photosPerParticipant: 1, orientation: 'landscape', description: 'Recast fixture', visible: true, thumbnailId: thumb.id, referenceIds: [], mode: 'V2V', model: endpoint, videoId: clip.id, resolution: '768P', recastShotsConfirmed: true };
  const response = await f.app.inject({ method: 'POST', url: '/api/admin/slots', headers: { cookie, origin: f.config.origin }, payload: { ...input, id: clip.slotId } });
  assert.equal(response.statusCode, 201, response.body);
  return { f, cookie, input, slotId: response.json().id as string, bytes };
}
function visitorJpeg(background: string) {
  return sharp({ create: { width: 64, height: 48, channels: 3, background } }).jpeg().toBuffer();
}
async function captured(f: Pick<Fixture, 'app'>, slotId: string, photos?: Buffer[]) {
  const response = await f.app.inject({ method: 'POST', url: '/api/capture/sessions', headers: installation, payload: { slotId, startRequestId: randomUUID() } });
  assert.equal(response.statusCode, 201, response.body);
  const id = response.json().sessionId as string;
  const frames = photos ?? [await visitorJpeg('#aabbcc')];
  for (const [index, bytes] of frames.entries()) {
    const part = multipart(bytes, 'image/jpeg', 'visitor.jpg');
    const upload = await f.app.inject({ method: 'PUT', url: `/api/capture/sessions/${id}/photos/${index}`, headers: { ...installation, 'content-type': part.contentType }, payload: part.bytes });
    assert.equal(upload.statusCode, 200, upload.body);
  }
  const finalized = await f.app.inject({ method: 'POST', url: `/api/capture/sessions/${id}/finalize`, headers: installation });
  assert.equal(finalized.statusCode, 200, finalized.body);
  return id;
}
async function state(f: Fixture, id: string) {
  const res = await f.app.inject({ url: `/api/capture/sessions/${id}`, headers: installation });
  assert.equal(res.statusCode, 200); return res.json<CaptureStatus>();
}
function fake() {
  const calls = { submit: [] as { endpoint: string; input: Record<string, unknown> }[], status: [] as string[], result: [] as string[], download: [] as string[] };
  const client: FalTransport = {
    async submit(endpoint, input) { calls.submit.push({ endpoint, input }); return receipt(`request-${calls.submit.length}`); },
    async status(_endpoint, id) { calls.status.push(id); return { status: 'COMPLETED' }; },
    async result(_endpoint, id) { calls.result.push(id); return { video: { url: `https://cdn.fal.test/${id}.mp4` } }; },
  };
  return { calls, client };
}
function worker(f: Fixture, client: FalTransport, download: typeof fetch) {
  const db = openDatabase(f.config.dataDir);
  const runner = createGenerationWorker(db, f.config.dataDir, f.config.origin, f.app.log, { client, download });
  return { db, ...runner, async close() { await runner.stop(); db.close(); } };
}

test('saved A/B snapshots, stable scoped provider URLs and verified files survive restart without resubmit/redownload', async t => {
  const { f, cookie, input, slotId, bytes } = await setup(t);
  const a = await captured(f, slotId);
  const replacementBytes = await videoBytes(f.root, 6);
  const replacement = await f.importTemplate(cookie, replacementBytes, slotId);
  const changed = await f.app.inject({ method: 'PUT', url: `/api/admin/slots/${slotId}`, headers: { cookie, origin: f.config.origin }, payload: { ...input, videoId: replacement.id, resolution: '1080P' } });
  assert.equal(changed.statusCode, 200);
  const b = await captured(f, slotId); const c = await captured(f, slotId);
  const { calls, client } = fake();
  const download: typeof fetch = async url => { calls.download.push(String(url)); return new Response(bytes); };
  let w = worker(f, client, download); t.after(() => w.close());
  await w.runOnce();
  assert.equal(calls.submit.length, 3);
  const byId = (id: string) => {
    const job = w.db.prepare('SELECT request_id FROM generation_jobs WHERE session_id=?').get(id) as { request_id: string };
    return calls.submit[Number(job.request_id.split('-')[1]) - 1].input;
  };
  const ai = byId(a), bi = byId(b), ci = byId(c);
  assert.equal(ai.resolution, '768P'); assert.equal(bi.resolution, '1080P'); assert.equal('prompt' in ai, false);
  assert.notEqual(ai.video_url, bi.video_url); assert.equal(bi.video_url, ci.video_url);
  assert.equal((ai.reference_image_urls as string[]).length, 1);
  for (const [url, expected] of [[ai.video_url, bytes], [bi.video_url, replacementBytes]] as const) {
    const res = await f.app.inject({ url: new URL(String(url)).pathname });
    assert.equal(res.statusCode, 200); assert.deepEqual(res.rawPayload, expected);
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
  }
  const photo = await f.app.inject({ url: new URL((ai.reference_image_urls as string[])[0]).pathname });
  assert.equal(photo.statusCode, 200); assert.equal((await sharp(photo.rawPayload).metadata()).format, 'jpeg');
  assert.equal((await f.app.inject({ url: '/provider-media/' + 'a'.repeat(43) })).statusCode, 404);
  assert.equal((await f.app.inject({ url: '/provider-media/' })).statusCode, 404);
  assert.equal((await f.app.inject({ url: `/api/admin/slot-media/${input.videoId}` })).statusCode, 401);
  assert.equal((await f.app.inject({ url: '/api/admin/slots', headers: { authorization: `Bearer ${String(ai.video_url).split('/').pop()}` } })).statusCode, 401);
  const saved = w.db.prepare('SELECT * FROM generation_jobs WHERE session_id=?').get(a) as Record<string, unknown>;
  assert.ok(saved.status_url); assert.ok(saved.response_url); assert.ok(saved.cancel_url);
  await w.close(); await f.restart(); w = worker(f, client, download);
  await w.runOnce(); assert.equal((await state(f, a)).state, 'preparing');
  await w.runOnce();
  const job = w.db.prepare('SELECT * FROM generation_jobs WHERE session_id=?').get(a) as { video_path: string; frame_path: string; duration: number; width: number };
  assert.equal(job.duration, 5); assert.equal(job.width, 320);
  assert.deepEqual(await readFile(join(f.config.dataDir, 'media', job.video_path)), bytes);
  assert.equal((await sharp(join(f.config.dataDir, 'media', job.frame_path)).metadata()).format, 'jpeg');
  assert.equal((await state(f, a)).state, 'preparing'); assert.equal((await state(f, a)).error, undefined);
  await w.close(); await f.restart(); w = worker(f, client, download); await w.runOnce();
  assert.equal(calls.submit.length, 3); assert.equal(calls.download.length, 3);
  assert.equal((await state(f, a)).complete, true);
  const artifacts = process.env.REELME_GENERATION_ARTIFACTS;
  if (artifacts) {
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, 'generation-observations.json'), JSON.stringify({
      transport: 'controlled fake fal; no external API calls',
      sessions: [a, b, c],
      jobs: w.db.prepare('SELECT session_id,request_id,video_size,frame_size,width,height,duration FROM generation_jobs ORDER BY session_id').all(),
      inputAResolution: ai.resolution, inputBResolution: bi.resolution,
      oldAndNewVideoUrlsDiffer: ai.video_url !== bi.video_url,
      unchangedMaterialUrlIsStable: bi.video_url === ci.video_url,
      submitCount: calls.submit.length, downloadCount: calls.download.length,
      stateAfterRestart: (await state(f, a)).state,
      videoSha256: createHash('sha256').update(bytes).digest('hex'),
      verified: ['ffprobe 320x240, 5 seconds', 'JPEG extracted', 'no ready before issuance'],
    }, null, 2) + '\n');
  }
});

test('missing submit acknowledgement retries, confirmed ID resumes after restart and transient polling only polls', async t => {
  const { f, slotId, bytes } = await setup(t); const id = await captured(f, slotId);
  const { calls, client } = fake();
  const submit = client.submit; let lost = true;
  client.submit = async (...args) => { if (lost) { lost = false; calls.submit.push({ endpoint: args[0], input: args[1] }); throw new TypeError('lost response'); } return submit(...args); };
  let w = worker(f, client, async () => new Response(bytes)); t.after(() => w.close());
  await w.runOnce(); assert.equal((await state(f, id)).state, 'submit_pending'); assert.equal((await state(f, id)).error?.code, 'GENERATION_RETRY');
  await w.runOnce(); assert.equal((await state(f, id)).state, 'observing'); assert.equal(calls.submit.length, 2);
  const status = client.status; let transient = true;
  client.status = async (...args) => { if (transient) { transient = false; throw Object.assign(new Error('poll unavailable'), { status: 503 }); } return status(...args); };
  await w.close(); await f.restart(); w = worker(f, client, async () => new Response(bytes));
  await w.runOnce(); assert.equal((await state(f, id)).state, 'observing');
  await w.runOnce(); assert.equal((await state(f, id)).state, 'preparing');
  assert.deepEqual(calls.status, ['request-2']); assert.deepEqual(calls.result, ['request-2']); assert.equal(calls.submit.length, 2);
  const history = w.db.prepare("SELECT event, outcome, json_extract(detail,'$.attempt') attempt, json_extract(detail,'$.requestId') requestId FROM session_history WHERE session_id=? AND step='fal.submit' ORDER BY id").all(id);
  assert.deepEqual(history, [
    { event: 'submit_started', outcome: 'started', attempt: 1, requestId: null },
    { event: 'ack_missing', outcome: 'unknown', attempt: 1, requestId: null },
    { event: 'submit_started', outcome: 'started', attempt: 2, requestId: null },
    { event: 'acknowledged', outcome: 'succeeded', attempt: 2, requestId: 'request-2' },
  ]);
});

test('history write failure cannot roll back capture, resubmit a confirmed job or suppress download', async t => {
  const { f, slotId, bytes } = await setup(t);
  const { calls, client } = fake();
  const w = worker(f, client, async () => new Response(bytes)); t.after(() => w.close());
  for (const broken of [false, true]) {
    if (broken) w.db.exec("CREATE TRIGGER broken_history BEFORE INSERT ON session_history BEGIN SELECT RAISE(ABORT,'write failed'); END");
    const prev = calls.submit.length;
    const id = await captured(f, slotId);
    for (let pass = 0; pass < 3; pass++) await w.runOnce();
    await publishReady(w.db, f.config.dataDir, id, f.config.origin);
    const { download_token } = w.db.prepare('SELECT download_token FROM session_delivery WHERE session_id=?').get(id) as {download_token:string};
    assert.deepEqual((await f.app.inject('/download/' + download_token)).rawPayload, bytes);
    assert.equal((await state(f,id)).state, 'ready');
    assert.equal(calls.submit.length - prev, 1);
    const steps = w.db.prepare('SELECT DISTINCT step FROM session_history WHERE session_id=?').all(id) as {step:string}[];
    if (broken) assert.equal(steps.length, 0);
    else for (const step of ['capture.start','capture.photo','capture.finalize','fal.submit','fal.result','video.download','video.probe','video.frame','delivery.publish']) {
      assert.ok(steps.some(row => row.step === step), step);
    }
  }
});

test('explicit submit refusals and terminal COMPLETED errors never resubmit or erase photos', async t => {
  const { f, slotId, bytes } = await setup(t);
  for (const kind of ['refusal', 'result-error', 'status-error', 'result-http']) {
    const id = await captured(f, slotId); const { calls, client } = fake();
    if (kind === 'refusal') client.submit = async (...args) => { calls.submit.push({ endpoint: args[0], input: args[1] }); throw Object.assign(new Error('private provider detail'), { status: 422 }); };
    if (kind === 'result-error') client.result = async () => ({ error: 'private model error', video: { url: 'https://cdn.fal.test/no.mp4' } });
    if (kind === 'status-error') client.status = async () => ({ status: 'COMPLETED', error: 'terminal provider failure' });
    if (kind === 'result-http') client.result = async () => { throw Object.assign(new Error('Unprocessable Entity'), {
      status: 422, body: { detail: [{ loc: ['body', 'video_url'], msg: 'Every shot must be at most 15 seconds long.', type: 'value_error', input: 'https://private.test/media', url: 'https://private.test/error' }] },
    }); };
    const w = worker(f, client, async () => new Response(bytes));
    for (let i = 0; i < 4; i++) await w.runOnce();
    assert.equal(calls.submit.length, 1, kind);
    const value = await state(f, id); assert.equal(value.state, 'failed', kind); assert.equal(value.complete, true);
    assert.ok(value.error); assert.doesNotMatch(JSON.stringify(value), /private|provider failure|validation error/);
    const event = w.db.prepare("SELECT detail FROM session_history WHERE session_id=? AND event='error' AND outcome='failed'").get(id) as {detail:string};
    const detail = JSON.parse(event.detail);
    if (kind === 'result-http') {
      assert.equal(detail.providerField, 'video_url');
      assert.equal(detail.providerReason, 'Every shot must be at most 15 seconds long.');
      assert.equal(detail.httpStatus, 422);
      assert.doesNotMatch(event.detail, /private\.test|value_error|Unprocessable Entity/);
      assert.doesNotMatch(JSON.stringify(value), /Every shot/);
    }
    if (kind === 'refusal') assert.equal(detail.providerReason, undefined);
    if (kind === 'result-error') assert.equal(detail.providerReason, 'private model error');
    if (kind === 'status-error') assert.equal(detail.providerReason, 'terminal provider failure');
    assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM capture_photos WHERE session_id=?').get(id) as { n: number }).n, 1);
    await w.close();
  }
});

test('HTTP 503 retries the saved result URL; HTTP 410 permanently stops downloads and explains the failure to the operator', async t => {
  const { f, cookie, slotId } = await setup(t);
  const id = await captured(f, slotId);
  const { calls, client } = fake();
  const download: typeof fetch = async url => {
    calls.download.push(String(url));
    return new Response(null, { status: calls.download.length === 1 ? 503 : 410 });
  };
  const w = worker(f, client, download);
  t.after(() => w.close());
  await w.runOnce(); await w.runOnce(); await w.runOnce();
  assert.equal((await state(f, id)).state, 'preparing');
  assert.equal((await state(f, id)).error?.code, 'GENERATION_RETRY');
  await w.runOnce(); await w.runOnce();
  const failed = await state(f, id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error?.code, 'RESULT_GONE');
  const display = await f.app.inject({ url: '/api/display/today', headers: { cookie } });
  assert.equal(display.statusCode, 200);
  assert.match(display.json().sessions.find((row: { id: string }) => row.id === id).error, /видео больше недоступно/);
  assert.deepEqual(calls.download, Array(2).fill('https://cdn.fal.test/request-1.mp4'));
  assert.equal(calls.submit.length, 1);
  assert.deepEqual(calls.result, ['request-1']);
});

test('frame extraction failure names the local step and preserves the confirmed job', async t => {
  const { f, slotId, bytes } = await setup(t);
  const id = await captured(f, slotId);
  const { calls, client } = fake();
  const w = worker(f, client, async () => new Response(bytes)); t.after(() => w.close());
  await w.runOnce(); await w.runOnce();
  const bin = join(f.root, 'broken-frame-extractor');
  await mkdir(bin);
  await writeFile(join(bin, 'ffmpeg'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ':' + previousPath;
  try { await w.runOnce(); } finally { process.env.PATH = previousPath; }
  await w.runOnce();
  assert.equal(calls.submit.length, 1);
  assert.equal((await state(f,id)).state, 'failed');
  const error = w.db.prepare("SELECT step, json_extract(detail,'$.requestId') requestId FROM session_history WHERE session_id=? AND outcome='failed'").get(id);
  assert.deepEqual(error, {step:'video.frame', requestId:'request-1'});
});

test('download retry and preparing restart reuse saved result; empty/corrupt video never becomes ready', async t => {
  const { f, slotId, bytes } = await setup(t); const id = await captured(f, slotId);
  const { calls, client } = fake(); let attempts = 0;
  const download: typeof fetch = async url => { calls.download.push(String(url)); if (++attempts === 1) throw new TypeError('temporary download loss'); return new Response(bytes); };
  const w = worker(f, client, download);
  try {
    await w.runOnce(); await w.runOnce(); await w.runOnce();
    assert.equal((await state(f, id)).state, 'preparing'); assert.equal((await state(f, id)).error?.code, 'GENERATION_RETRY');
  } finally { await w.close(); }
  await f.restart();
  const restarted = await createApp(f.config, { now: () => Date.UTC(2026, 0, 1), generation: { client, download } });
  try {
    await restarted.ready();
    await eventually(async () => assert.equal((await state(f, id)).state, 'ready'));
    assert.equal((await state(f, id)).error, undefined);
    assert.equal(calls.submit.length, 1); assert.deepEqual(calls.status, ['request-1']); assert.deepEqual(calls.result, ['request-1']);
    assert.deepEqual(calls.download, Array(2).fill('https://cdn.fal.test/request-1.mp4'));
  } finally { await restarted.close(); }
  for (const bytes of [Buffer.alloc(0), Buffer.from('corrupt video')]) {
    const bad = await captured(f, slotId); const fakeClient = fake();
    const broken = worker(f, fakeClient.client, async () => new Response(bytes));
    await broken.runOnce(); await broken.runOnce(); await broken.runOnce(); await broken.runOnce();
    const status = await state(f, bad); assert.equal(status.state, 'failed'); assert.equal(status.error?.code, 'INVALID_RESULT'); assert.equal(status.complete, true);
    assert.equal(fakeClient.calls.submit.length, 1); await broken.close();
  }
});

test('fal SDK sends the accepted headers and model payload without CDN uploads; status/result target confirmed ID', async () => {
  const requests: { url: string; method: string; headers: Headers; body?: unknown }[] = [];
  const transport: typeof fetch = async (url, options) => {
    requests.push({ url: String(url), method: options?.method ?? 'GET', headers: new Headers(options?.headers), body: options?.body ? JSON.parse(String(options.body)) : undefined });
    const data = options?.method?.toUpperCase() === 'POST' ? receipt('confirmed') : String(url).includes('/status') ? { status: 'COMPLETED', request_id: 'confirmed' } : { video: { url: 'https://cdn.fal.test/result.mp4' } };
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'x-fal-request-id': 'confirmed' } });
  };
  const client = createFalTransport('test-server-key', transport);
  const input = { video_url: 'https://reelme.test/provider-media/video', reference_image_urls: ['https://reelme.test/provider-media/photo'], resolution: '768P' };
  assert.equal((await client.submit(endpoint, input)).request_id, 'confirmed');
  await client.status(endpoint, 'confirmed'); await client.result(endpoint, 'confirmed');
  assert.equal(requests.length, 3); assert.deepEqual(requests[0].body, input);
  assert.equal(requests[0].headers.get('authorization'), 'Key test-server-key');
  for (const [header, value] of Object.entries(falHeaders)) assert.equal(requests[0].headers.get(header), value);
  assert.equal(requests[0].headers.has('x-fal-no-retry'), false);
  assert.match(requests[1].url, /\/requests\/confirmed\/status/); assert.match(requests[2].url, /\/requests\/confirmed$/);
  assert.ok(requests.every(r => r.url.startsWith('https://queue.fal.run/')));
});

test('background fal submission does not hold capture HTTP and startup consumes persisted pending sessions', async t => {
  const { f, slotId } = await setup(t); const first = await captured(f, slotId);
  const { client } = fake(); let release!: () => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  client.submit = async () => { entered(); await gate; return receipt('slow'); };
  const app = await createApp(f.config, { now: () => Date.UTC(2026, 0, 1), generation: { client, intervalMs: 100_000 } });
  t.after(async () => { release(); await app.close(); });
  await app.listen({ host: '127.0.0.1', port: 0 }); await started;
  const status = await app.inject({ url: `/api/capture/sessions/${first}`, headers: installation });
  assert.equal(status.statusCode, 200); assert.equal(status.json().finalized, true);
  const next = await app.inject({ method: 'POST', url: '/api/capture/sessions', headers: installation, payload: { slotId, startRequestId: randomUUID() } });
  assert.equal(next.statusCode, 201); assert.notEqual(next.json().sessionId, first);
  release();
});

test('fal accepts B while A is still downloading; preparation serves each guest their own MP4, QR and frame', async t => {
  const { f, cookie, slotId, bytes: blue } = await setup(t);
  const red = await videoBytes(f.root, 6, 'red');
  const { client, calls } = fake();
  const acceptedAt: number[] = [];
  const submit = client.submit;
  client.submit = async (...args) => {
    acceptedAt.push(performance.now());
    return submit(...args);
  };
  const releaseA = Promise.withResolvers<void>();
  const firstUrl = 'https://cdn.fal.test/request-1.mp4';
  const secondUrl = 'https://cdn.fal.test/request-2.mp4';
  const app = await createApp(f.config, { now: () => Date.UTC(2026, 0, 1), generation: {
    client, intervalMs: 20,
    async download(url) {
      calls.download.push(String(url));
      if (String(url) === firstUrl) {
        await releaseA.promise;
        return new Response(blue);
      }
      assert.equal(String(url), secondUrl);
      return new Response(red);
    },
  } });
  try {
    await app.ready();
    const guestA = await captured({ app }, slotId);
    await eventually(() => assert.deepEqual(calls.download, [firstUrl]));
    const guestB = await captured({ app }, slotId);
    const finalizedAt = performance.now();
    // B has progressed all the way through fal, but only A may start local preparation.
    await eventually(() => assert.deepEqual(calls.result, ['request-1', 'request-2']));
    assert.equal(calls.submit.length, 2);
    assert.deepEqual(calls.download, [firstUrl]);
    t.diagnostic(`B finalize response → fal submit: ${(acceptedAt[1] - finalizedAt).toFixed(1)} ms (20 ms test polling interval); A's download was held throughout`);
    releaseA.resolve();
    await eventually(async () => {
      assert.equal((await state(f, guestA)).state, 'ready');
      assert.equal((await state(f, guestB)).state, 'ready');
    });
    assert.equal(calls.submit.length, 2);
    assert.deepEqual(calls.download, [firstUrl, secondUrl]);
    for (const [guest, expectedVideo, channel] of [[guestA, blue, 2], [guestB, red, 0]] as const) {
      const qr = await app.inject({ url: `/api/display/${guest}/qr`, headers: { cookie } });
      assert.equal(qr.statusCode, 200);
      const { data, info } = await sharp(qr.rawPayload).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const link = jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data;
      assert.ok(link?.startsWith(f.config.origin + '/receive/'));
      const page = new URL(link!).pathname;
      assert.equal((await app.inject(page)).statusCode, 200);
      const view = (await app.inject('/api' + page)).json();
      assert.deepEqual((await app.inject(view.downloadUrl)).rawPayload, expectedVideo);
      const frame = await app.inject({ url: `/api/display/${guest}/frame`, headers: { cookie } });
      assert.equal(frame.headers['content-type'], 'image/jpeg');
      assert.ok((await sharp(frame.rawPayload).stats()).channels[channel].mean > 200);
    }
  } finally {
    releaseA.resolve();
    await app.close();
  }
});

test('provider failure details stay server-side with credentials and capability URLs redacted', async t => {
  const { f, slotId } = await setup(t); const id = await captured(f, slotId);
  const logs: unknown[] = []; const secret = 'test-private-fal-key'; const { client } = fake();
  client.submit = async () => { throw Object.assign(new Error(`Refused Key ${secret}`), { status: 422, body: { detail: `Cannot fetch https://reelme.test/provider-media/private-capability with ${secret}`, request_id: 'safe-request-id', token: 'private-token' } }); };
  const db = openDatabase(f.config.dataDir);
  const logger = { ...f.app.log, error: (record: unknown) => { logs.push(record); } } as typeof f.app.log;
  const w = createGenerationWorker(db, f.config.dataDir, f.config.origin, logger, { client, secret });
  t.after(async () => { await w.stop(); db.close(); });
  await w.runOnce();
  const logged = JSON.stringify(logs); assert.match(logged, /safe-request-id/); assert.match(logged, /422/);
  assert.doesNotMatch(logged, /test-private-fal-key|private-capability|private-token/);
  const staff = db.prepare('SELECT detail FROM session_history WHERE session_id=?').all(id);
  assert.doesNotMatch(JSON.stringify(staff), /test-private-fal-key|private-capability|private-token|Cannot fetch/);
  const publicStatus = await state(f, id);
  assert.doesNotMatch(JSON.stringify(publicStatus), /safe-request-id|private|Cannot fetch/);
  assert.doesNotMatch(JSON.stringify(publicStatus.error), /422/); // UUIDs may legitimately contain these digits.
});

test('staff history accepts bounded provider explanations and omits echoed input', () => {
  const message = 'Choose 768P/1080P and a duration of at least 0.5 seconds.';
  assert.equal(falHistoryReason({ body: { detail: message } }).providerReason, message);
  const error = (msg: string) => ({ body: { detail: [{ loc: ['body', 'prompt'], msg, input: 'a private scene' }] } });
  for (const msg of ['Rejected: a private scene', 'Cannot fetch https://test.invalid/a', 'Bearer credential',
    'Contact user@example.com', 'Input was my private prompt', 'Failure at 192.0.2.1', 'x'.repeat(321)]) {
    assert.deepEqual(falHistoryReason(error(msg), undefined, 'my private prompt'), {});
  }
});

test('Kling Flash gets one resized CDN copy for two visitors and staff still see the 528px original', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const cookie = await f.login();
  const model = 'kling/v4/flash/video-to-video';
  const video = await videoBytes(f.root, 5, 'blue', 24, '960x528');
  const clip = await f.importTemplate(cookie, video, randomUUID(), model);
  const reference = await imageBytes();
  const image = await f.upload(cookie, reference);

  // Count actual SDK storage requests and inspect their bytes at the HTTP boundary.
  let initiated = 0;
  const puts: { url: string; bytes: Buffer }[] = [];
  const submissions: { video_url: string; resolution: string; image_urls: string[]; elements: { frontal_image_url: string; reference_image_urls: string[] }[] }[] = [];
  const transport: typeof fetch = async (url, init) => {
    const address = new URL(String(url));
    if (address.pathname.endsWith('/initiate')) {
      const fileUrl = `https://cdn.test/file/${++initiated}`;
      return Response.json({ file_url: fileUrl, upload_url: fileUrl });
    }
    if (address.host === 'cdn.test' && init?.method === 'PUT') {
      puts.push({ url: address.href, bytes: Buffer.from(await new Response(init.body).arrayBuffer()) });
      return new Response(null, { status: 200 });
    }
    assert.equal(address.host, 'queue.fal.run');
    if (init?.method === 'POST') {
      assert.equal(address.pathname, '/' + model);
      submissions.push(JSON.parse(String(init.body)));
      return Response.json({ request_id: `request-${submissions.length}` });
    }
    if (address.pathname.endsWith('/status')) return Response.json({ status: 'COMPLETED' });
    return Response.json({ video: { url: 'https://result.test/generated.mp4' } });
  };

  const app = await createApp(f.config, {
    now: () => Date.UTC(2026, 0, 1),
    templateUpload: falTemplateUpload('test-key', transport),
    generation: { client: createFalTransport('test-key', transport), intervalMs: 15, download: async () => new Response(video) },
  });
  t.after(() => app.close());
  const slot = { id: clip.slotId, description: 'Two visitors', visible: true, thumbnailId: image.id, model, mode: 'V2V',
    participants: 1, photosPerParticipant: 2, orientation: 'landscape', resolution: '720p', prompt: '@Element1 in @Image1', videoId: clip.id, referenceIds: [image.id] };
  const save = await app.inject({ method: 'POST', url: '/api/admin/slots', headers: { cookie, origin: f.config.origin }, payload: slot });
  assert.equal(save.statusCode, 201, save.body);
  await eventually(() => assert.equal(puts.length, 2));
  const uploaded = puts.find(put => !put.bytes.equals(reference))!;
  const copy = join(f.root, 'kling.mp4');
  await writeFile(copy, uploaded.bytes);
  const meta = await inspectMedia(copy, 'video/mp4');
  assert.equal(meta.height, 700);
  assert.equal(meta.width, 1272);
  assert.equal(meta.fps, 24);
  assert.equal(meta.duration, 5);
  const videoUrl = uploaded.url;
  const referenceUrl = puts.find(put => put.bytes.equals(reference))?.url;
  assert.ok(videoUrl && referenceUrl && videoUrl !== referenceUrl);

  const guestPhotoUrls = new Set<string>();
  for (const [index, colors] of [['red', 'orange'], ['blue', 'green']].entries()) {
    const photos = await Promise.all(colors.map(visitorJpeg));
    const session = await captured({ app }, clip.slotId, photos);
    await eventually(async () => assert.equal((await state(f, session)).state, 'ready'));
    assert.equal(submissions.length, index + 1);
    assert.equal(initiated, 2);
    assert.equal(puts.length, 2);
    const payload = submissions[index];
    assert.equal(payload.video_url, videoUrl);
    assert.equal(payload.resolution, '720p');
    assert.deepEqual(payload.image_urls, [referenceUrl]);
    assert.equal(payload.elements.length, 1);
    const staffCookie = index === 0 ? cookie : await f.login('operator');
    const history = (await app.inject({ url: '/api/statuses/' + session + '?requests=1', headers: { cookie: staffCookie } })).json();
    const record = history.entries.find((entry: {event:string}) => entry.event === 'submit_started');
    const [first, second, ref, original] = history.media;
    assert.deepEqual(record.detail.providerRequest, { endpoint: model, input: {
      ...payload, video_url: original.href, image_urls: [ref.href],
      elements: [{ frontal_image_url: first.href, reference_image_urls: [second.href] }],
    } });
    assert.equal(history.reconstructed, undefined);
    assert.doesNotMatch(JSON.stringify(history), /provider-media|cdn\.test/);
    for (const [file, bytes] of [[first, photos[0]], [second, photos[1]], [ref, reference], [original, video]]) {
      const served = await app.inject({ url: file.href, headers: { cookie: staffCookie } });
      assert.equal(served.statusCode, 200);
      assert.deepEqual(served.rawPayload, bytes);
      assert.equal((await app.inject(file.href)).statusCode, 401);
      assert.equal((await app.inject({ url: file.href, headers: installation })).statusCode, 403);
    }
    assert.equal((await app.inject({ url: '/api/statuses/' + session + '/materials/' + randomUUID(), headers: { cookie } })).statusCode, 404);
    const listed = (await app.inject({ url: '/api/statuses?requests=1&number=' + history.session.number, headers: { cookie } })).json();
    assert.deepEqual(listed.sessions.map((item: {id: string}) => item.id), [session]);
    // A pre-journal session has the same source files, but no recorded body.
    const db = openDatabase(f.config.dataDir);
    try {
      db.prepare("UPDATE session_history SET detail=json_remove(detail,'$.providerRequest') WHERE id=?").run(record.id);
      const legacy = (await app.inject({ url: '/api/statuses/' + session + '?requests=1', headers: { cookie } })).json();
      assert.deepEqual(legacy.reconstructed, record.detail.providerRequest);
      assert.ok(legacy.entries.every((entry: { detail: { providerRequest?: unknown } }) => !entry.detail.providerRequest));
    } finally { db.close(); }
    const element = payload.elements[0];
    const urls = [element.frontal_image_url, ...element.reference_image_urls];
    assert.equal(urls.length, photos.length);
    for (const [pose, url] of urls.entries()) {
      assert.ok(!guestPhotoUrls.has(url));
      guestPhotoUrls.add(url);
      const address = new URL(url);
      assert.equal(address.origin, f.config.origin);
      const served = await app.inject(address.pathname);
      assert.equal(served.statusCode, 200);
      assert.deepEqual(served.rawPayload, photos[pose]);
    }
  }

  const testPhotos = await Promise.all(['blue','green'].map(visitorJpeg));
  const testPhotoIds = [];
  for (const bytes of testPhotos) testPhotoIds.push((await f.upload(cookie, bytes, 'image/jpeg', 'test.jpg')).id);
  const headers = { cookie, origin: f.config.origin };
  const { id, ...settings } = slot;
  assert.equal((await app.inject({ method:'PUT', url:'/api/admin/slots/' + id, headers, payload:{ ...settings, testPhotoIds } })).statusCode, 200);
  const manual = await app.inject({ method:'POST', url:`/api/admin/slots/${id}/test-generations`, headers, payload:{ startRequestId:randomUUID() } });
  assert.equal(manual.statusCode, 201);
  const manualId = manual.json().sessionId;
  await eventually(async () => assert.equal((await state(f, manualId)).state, 'ready'));
  const manualHistory = (await app.inject({url:'/api/statuses/' + manualId + '?requests=1', headers})).json();
  const attempt = manualHistory.entries.find((entry: {event:string}) => entry.event === 'submit_started');
  assert.equal(attempt.detail.mode, 'manual_test');
  assert.deepEqual(attempt.detail.providerRequest.input.elements, [{
    frontal_image_url: manualHistory.media[0].href, reference_image_urls: [manualHistory.media[1].href],
  }]);
  assert.deepEqual((await app.inject({url:manualHistory.media[1].href, headers})).rawPayload, testPhotos[1]);
});

test('save warms the CDN, sessions share uploads and a replacement can submit and poll while the original is uploading', async t => {
  const { f, cookie, input, slotId, bytes } = await setup(t);
  const gates = new Map<string, () => void>();
  const calls: string[] = [];
  const { client, calls: queue } = fake();
  client.status = async (_model, id) => { queue.status.push(id); return { status: 'IN_PROGRESS' }; };
  const upload = async (blob: Blob) => {
    const content = createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
    calls.push(content);
    await new Promise<void>(resolve => gates.set(content, resolve));
    return 'https://cdn.test/' + content;
  };
  const start = () => createApp(f.config, { now: () => Date.UTC(2026, 0, 1), templateUpload: upload,
    generation: { client, intervalMs: 15 } });
  let app = await start();
  t.after(async () => { for (const release of gates.values()) release(); await app.close(); });
  const save = async (changes: object) => {
    const result = await app.inject({ method: 'PUT', url: '/api/admin/slots/' + slotId,
      headers: { cookie, origin: f.config.origin }, payload: { ...input, ...changes } });
    assert.equal(result.statusCode, 200, result.body);
  };
  await save({ simulateGeneration: true });
  const simulated = await captured(f, slotId);
  await eventually(async () => assert.equal((await state(f, simulated)).state, 'simulated'));
  assert.deepEqual(calls, []);
  await save({});
  await eventually(() => assert.equal(calls.length, 1));
  const a = await captured(f, slotId);
  const other = await captured(f, slotId);
  const bVideo = await f.importTemplate(cookie, await videoBytes(f.root, 6), slotId);
  await save({ videoId: bVideo.id }); await save({ videoId: bVideo.id, prompt: 'Edited' });
  const b = await captured(f, slotId);
  await eventually(() => assert.equal(gates.size, 2));
  assert.equal((await app.inject('/api/admin/template-uploads')).statusCode, 401);
  const progress = async () => (await app.inject({ url: '/api/admin/template-uploads', headers: { cookie } })).json().status;
  const waiting = await progress();
  assert.equal(waiting.totalFiles, 2); assert.equal(waiting.readyFiles, 0); assert.ok(waiting.pending);
  const [oldHash, newHash] = calls;
  assert.equal(oldHash, createHash('sha256').update(bytes).digest('hex'));
  gates.get(newHash)!();
  await eventually(() => assert.ok(queue.status.length > 0));
  assert.equal((await state(f, a)).state, 'submit_pending');
  assert.equal((await state(f, b)).state, 'observing');
  assert.deepEqual(queue.submit.map(s => s.input.video_url), ['https://cdn.test/' + newHash]);
  const partial = await progress();
  assert.equal(partial.readyFiles, 1); assert.equal(partial.sentBytes, bVideo.size);
  gates.get(oldHash)!();
  await eventually(async () => assert.equal((await state(f, other)).state, 'observing'));
  await eventually(async () => assert.equal((await state(f, a)).state, 'observing'));
  assert.deepEqual(queue.submit.slice(1).map(s => s.input.video_url), Array(2).fill('https://cdn.test/' + oldHash));
  await app.close(); app = await start(); await app.ready();
  const c = await captured(f, slotId);
  await eventually(async () => assert.equal((await state(f, c)).state, 'observing'));
  assert.equal(queue.submit.length, 4);
  assert.equal(queue.submit[3].input.video_url, 'https://cdn.test/' + newHash);
  assert.match(String(queue.submit[3].input.reference_image_urls), /reelme.test\/provider-media\//);
  assert.equal(calls.length, 2);
  assert.equal(await progress(), null);

  // Replace an already cached source through the same upload route as the web editor.
  const replacement = await videoBytes(f.root, 7);
  const part = multipart(replacement, 'video/mp4', 'reference.mp4');
  const params = new URLSearchParams({ orientation: 'landscape', model: endpoint });
  const uploaded = await app.inject({ method: 'POST', url: `/api/admin/slots/${slotId}/template-video?${params}`,
    headers: { cookie, origin: f.config.origin, 'content-type': part.contentType }, payload: part.bytes });
  assert.equal(uploaded.statusCode, 201, uploaded.body);
  const { id: replacementId } = uploaded.json();
  assert.notEqual(replacementId, bVideo.id);
  const beforeSave = await captured(f, slotId);
  await eventually(async () => assert.equal((await state(f, beforeSave)).state, 'observing'));
  assert.equal(queue.submit.at(-1)!.input.video_url, 'https://cdn.test/' + newHash);
  assert.equal(calls.length, 2);

  const replacementHash = createHash('sha256').update(replacement).digest('hex');
  await save({ videoId: replacementId });
  await eventually(() => assert.ok(gates.has(replacementHash)));
  const afterSave = await captured(f, slotId);
  assert.equal((await state(f, afterSave)).state, 'submit_pending');
  gates.get(replacementHash)!();
  await eventually(async () => assert.equal((await state(f, afterSave)).state, 'observing'));
  assert.equal(queue.submit.at(-1)!.input.video_url, 'https://cdn.test/' + replacementHash);
  assert.equal(calls.length, 3);
});

test('only confirmed CDN loss retries a refused submit; loss after acceptance repairs inputs for the next session', async t => {
  const { f, slotId } = await setup(t);
  const db = openDatabase(f.config.dataDir);
  const { client, calls } = fake();
  let uploads = 0, refused = false;
  const cache = createTemplateCache(db, f.config.dataDir, async () => 'https://cdn.test/' + ++uploads,
    { fetch: async () => new Response(null, { status: 404 }) });
  const submit = client.submit;
  client.submit = async (...args) => {
    if (!refused) {
      refused = true;
      throw Object.assign(new Error('Rejected input'), { status: 422 });
    }
    return submit(...args);
  };
  client.status = async () => ({ status: 'FAILED' });
  const w = createGenerationWorker(db, f.config.dataDir, f.config.origin, f.app.log, { client, templates: cache });
  t.after(async () => { await w.stop(); await cache.stop(); db.close(); });
  const first = await captured(f, slotId);
  await eventually(async () => {
    await w.runOnce();
    assert.equal((await state(f, first)).state, 'observing');
  });
  assert.equal(calls.submit[0].input.video_url, 'https://cdn.test/2');
  await w.runOnce();
  assert.equal((await state(f, first)).state, 'failed');
  const next = await captured(f, slotId);
  await eventually(async () => {
    await w.runOnce();
    assert.equal((await state(f, next)).state, 'observing');
  });
  assert.deepEqual(calls.submit.map(s => s.input.video_url), ['https://cdn.test/2', 'https://cdn.test/3']);
});
