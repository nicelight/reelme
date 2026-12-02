/** Tests the guest-independent paid-test UI with a loopback provider and a lost start response. */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { photoProcess } from './photo-process.js';

test('контрольный запуск после потерянного ответа открывает один приватный результат', async ({ page, request }) => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-test-slot-'));
  const photo = await photoProcess(dir, true);
  const admin = page.request;
  const headers = { origin: photo.origin };
  const hold = join(dir, 'hold-poll');
  try {
    await writeFile(hold, 'wait');
    expect((await admin.post(photo.origin + '/photo/api/auth/login', { headers, data: { username: 'admin', password: photo.adminPassword } })).ok()).toBe(true);
    const input = sharp({ create: { width: 32, height: 24, channels: 3, background: '#117acc' } });
    const jpeg = await input.clone().jpeg().toBuffer();
    const ref = await input.png().toBuffer();
    async function upload(buffer: Buffer, name: string, mimeType: string) {
      const r = await admin.post(photo.origin + '/photo/api/admin/slot-media', { headers, multipart: { file: { buffer, name, mimeType } } });
      expect(r.status()).toBe(201);
      return (await r.json()).id as string;
    }
    const slot = {
      description: 'Сохранённый тест', visible: false, mode: 'PHOTO', model: 'meta/muse-image/edit',
      operation: 'image_edit', prompt: 'Первоначальный промпт', parameters: { aspect_ratio: 'auto' }, coverId: null,
      referenceId: await upload(ref, 'reference.png', 'image/png'), testPhotoId: await upload(jpeg, 'guest.jpg', 'image/jpeg'),
    };
    const create = await admin.post(photo.origin + '/photo/api/admin/slots', { data: slot, headers });
    expect(create.status()).toBe(201);
    const base = photo.origin + '/photo/api/admin/slots/' + (await create.json()).id;
    await page.goto(photo.origin + '/photo/admin');
    let sessionId: string | undefined;
    let startKey: string | undefined;
    await page.route('**/test-generations', async route => {
      startKey = route.request().postDataJSON().startRequestId;
      const r = await route.fetch();
      expect(r.status()).toBe(201);
      sessionId = (await r.json()).sessionId;
      await route.abort('connectionreset');
    }, { times: 1 });
    await page.getByRole('button', { name: 'Запустить платный тест' }).click();
    const retry = page.getByRole('button', { name: 'Повторить запрос' });
    await expect(retry).toBeVisible();
    const edit = await admin.put(base, { headers, data: { ...slot, prompt: 'Новый текст', referenceId: null } });
    expect(edit.status()).toBe(200);
    const retryResponse = page.waitForResponse(r => r.url() === base + '/test-generations' && r.request().method() === 'POST');
    await retry.click();
    const resumed = await retryResponse;
    expect(resumed.status()).toBe(200);
    expect(resumed.request().postDataJSON().startRequestId).toBe(startKey);
    expect((await resumed.json()).sessionId).toBe(sessionId);
    await rm(hold);
    const generated = page.getByAltText('Результат обработки');
    await expect(generated).toBeVisible();
    const imagePath = '/results/' + sessionId + '/image';
    const read = () => admin.get(base + imagePath);
    const result = await read();
    expect(result.status()).toBe(200);
    expect(result.headers()['content-type']).toBe('image/png');
    const resultBytes = await result.body();
    const md = await sharp(resultBytes).metadata();
    expect([md.width, md.height]).toEqual([41, 53]);
    expect((await request.get(base + imagePath)).status()).toBe(401);
    await photo.stop();
    await photo.start();
    await page.reload();
    await expect(page.getByAltText('Результат обработки')).toBeVisible();
    expect((await admin.get(base + '/latest-result')).ok()).toBe(true);
    expect(await (await read()).body()).toEqual(resultBytes);
    const calls = (await readFile(join(dir, 'mock-muse.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: slot.model, prompt: slot.prompt, image: hash(jpeg), reference: hash(ref) });
    expect((await request.get(calls[0].inputUrl)).status()).toBe(404);
  } finally { await photo.stop(); await rm(dir, { recursive: true, force: true }); }
});
