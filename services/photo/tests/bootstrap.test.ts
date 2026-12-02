/** Setup and editor contracts run against a fresh photo data directory, with Video stopped. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { openPhotoDatabase } from '../src/server/db.js';
import { createPhotoApp } from '../src/server/app.js';
import { setupPhoto } from '../src/server/setup.js';

test('private Photo setup, authenticated slot editor, immutable materials and restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'photoprint-setup-'));
  const config = { dataDir, origin: 'http://localhost:8450', host: '127.0.0.1', port: 8450 };
  const credentials = { adminPassword: randomUUID(), operatorPassword: randomUUID() };
  let app: Awaited<ReturnType<typeof createPhotoApp>> | undefined;
  try {
    await setupPhoto(config, credentials);
    const originalKey = await readFile(join(dataDir, 'installation-key.txt'), 'utf8');
    assert.ok(originalKey.trim());
    const db = openPhotoDatabase(dataDir);
    try {
      assert.equal(db.name, join(dataDir, 'photo.sqlite'));
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
      assert.deepEqual(db.pragma('foreign_key_check'), []);
    } finally {
      db.close();
    }

    app = await createPhotoApp(config);
    for (const videoPath of ['/', '/booth', '/admin', '/api/auth/session', '/api/catalog', '/api/admin/models',
      '/cam-test-web-assets/v0.4.1/build/camera.js']) {
      assert.equal((await app.inject(videoPath)).statusCode, 404, videoPath);
    }
    async function login(username: string, password: string) {
      const response = await app!.inject({
        method: 'POST', url: '/photo/api/auth/login', headers: { origin: config.origin }, payload: { username, password },
      });
      assert.ok(response.statusCode >= 200 && response.statusCode < 300, response.body);
      assert.ok(response.cookies[0]?.value, 'issued account cookie');
      assert.equal(response.cookies[0].path, '/photo');
      const { name, value } = response.cookies[0];
      return { cookie: name + '=' + value, origin: config.origin };
    }
    const admin = await login('admin', credentials.adminPassword);
    const operator = await login('operator', credentials.operatorPassword);
    assert.equal((await app.inject({ url: '/photo/api/auth/session', headers: admin })).json().role, 'admin');
    assert.equal((await app.inject({ url: '/photo/api/admin/slots' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/photo/api/admin/slots', headers: operator })).statusCode, 403);
    const models = await app.inject({ url: '/photo/api/admin/models', headers: admin });
    assert.ok(models.json().models.some((m: { id: string }) => m.id === 'meta/muse-image/edit'));

    async function upload(bytes: Buffer, mime: string, fileName: string) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fileName);
      const encoded = new Response(form);
      return app!.inject({
        method: 'POST', url: '/photo/api/admin/slot-media',
        headers: { ...admin, 'content-type': encoded.headers.get('content-type')! },
        payload: Buffer.from(await encoded.arrayBuffer()),
      });
    }
    const image = sharp({ create: { width: 16, height: 20, channels: 3, background: '#334455' } });
    const jpeg = await image.clone().jpeg().toBuffer();
    const png = await image.clone().png().toBuffer();
    const testImage = await upload(jpeg, 'image/jpeg', 'portrait.jpg');
    const reference = await upload(png, 'image/png', 'reference.png');
    assert.equal(testImage.statusCode, 201, testImage.body);
    assert.equal(reference.statusCode, 201, reference.body);
    assert.equal((await upload(Buffer.from('invalid file'), 'image/jpeg', 'broken.jpg')).statusCode, 400);
    const slot = {
      mode: 'PHOTO', model: 'meta/muse-image/edit', operation: 'image_edit', description: 'Портрет',
      visible: false, prompt: ' Сохранить лицо. ', parameters: { aspect_ratio: 'auto' },
      coverId: null, referenceId: null, testPhotoId: testImage.json().id,
    };
    const create = await app.inject({ method: 'POST', url: '/photo/api/admin/slots', headers: admin, payload: slot });
    assert.equal(create.statusCode, 201, create.body);
    const id = create.json().id;
    const url = '/photo/api/admin/slots/' + id;
    const update = (payload: typeof slot, headers = admin) => app!.inject({ method: 'PUT', url, payload, headers });
    const withReference = { ...slot, referenceId: reference.json().id };
    assert.equal((await update(withReference)).statusCode, 200);
    assert.equal((await update({ ...slot, visible: true })).statusCode, 400);
    assert.equal((await update({ ...slot, testPhotoId: reference.json().id })).statusCode, 400);
    assert.equal((await update(slot, operator)).statusCode, 403);
    assert.equal((await update(slot, { ...admin, origin: 'https://unrelated.example' })).statusCode, 403);
    const mediaUrl = '/photo/api/admin/slot-media/' + testImage.json().id;
    assert.equal((await app.inject({ url: mediaUrl })).statusCode, 401);
    await app.close();
    app = undefined;

    await setupPhoto(config, { adminPassword: randomUUID(), operatorPassword: randomUUID() });
    assert.equal(await readFile(join(dataDir, 'installation-key.txt'), 'utf8'), originalKey);
    app = await createPhotoApp(config);
    const afterRestart = await login('admin', credentials.adminPassword);
    const loaded = await app.inject({ url, headers: afterRestart });
    assert.equal(loaded.statusCode, 200);
    assert.deepEqual(loaded.json(), { ...withReference, id });
    assert.deepEqual((await app.inject({ url: mediaUrl, headers: afterRestart })).rawPayload, jpeg);
    const persistedReference = await app.inject({ url: '/photo/api/admin/slot-media/' + withReference.referenceId, headers: afterRestart });
    assert.deepEqual(persistedReference.rawPayload, png);
  } finally {
    await app?.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
