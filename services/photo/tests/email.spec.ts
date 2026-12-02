/** Guest browser + real Nodemailer on loopback. Drop the SMTP acknowledgement,
 * then let the guest retry explicitly. No external mailbox is contacted. */
import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { smtpFixture } from '../../../tests/email-smtp.js';
import { captureGuests, decodeQr } from './guest-fixture.js';
import { photoProcess } from './photo-process.js';

test('потерянный ответ не повторяет письмо; скачивание и ручной повтор работают после сбоя SMTP', async ({ page, request }) => {
  test.setTimeout(45_000);
  await page.setViewportSize({ width: 375, height: 812 });
  const dir = await mkdtemp(join(tmpdir(), 'photo-mail-'));
  const smtp = await smtpFixture(15_000);
  const photo = await photoProcess(dir, true, smtp.port);
  const { origin } = photo;
  let acknowledge: (reply: string | null) => void = () => {};
  smtp.setAction(() => new Promise(resolve => { acknowledge = resolve; }));
  try {
    const jpeg = await sharp({ create: { width: 48, height: 42, channels: 3, background: '#30a883' } }).jpeg().toBuffer();
    const [id] = await captureGuests(request, photo, dir, [jpeg]);
    const qr = origin + '/photo/api/display/' + id + '/qr';
    await expect.poll(async () => (await request.get(qr)).status()).toBe(200);
    const url = await decodeQr(await (await request.get(qr)).body());
    const endpoint = url.replace('/photo/receive/', '/photo/api/receive/') + '/email';
    await page.goto(url);
    const field = page.getByLabel('Ваш email');
    await field.fill('visitor@example.test');
    let submissions = 0;
    page.on('request', req => { if (req.url() === endpoint && req.method() === 'POST') submissions++; });
    // The form cannot know if the first POST was accepted until it reads status.
    await page.route(endpoint, async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort('connectionreset');
    }, { times: 1 });
    await page.getByRole('button', { name: 'Получить фото по email' }).click();
    await expect(page.getByRole('status')).toHaveText('Отправляем письмо…');
    await expect.poll(() => smtp.messages.length).toBe(1);
    const duplicate = () => page.request.post(endpoint, { headers: { origin }, data: { email: 'visitor@example.test' } });
    expect((await duplicate()).status()).toBe(409);
    acknowledge(null);
    await expect(page.getByRole('status')).toContainText('Подтверждение от почтового сервера не получено');
    expect(submissions).toBe(1);
    const pending = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Скачать фото' }).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe('reelme-1.png');
    const result = await readFile(join(dir, 'media', 'results', id, 'result'));
    expect(await readFile((await download.path())!)).toEqual(result);

    await page.reload();
    await field.fill('corrected@example.test');
    await page.getByRole('button', { name: 'Повторить отправку' }).click();
    await expect.poll(() => smtp.messages.length).toBe(2);
    expect(smtp.messages[1].recipient).toBe('corrected@example.test');
    const attachment = smtp.messages[1].raw.match(/Content-Type: image\/png[^]*?Content-Transfer-Encoding: base64[^]*?\r\n\r\n([^]*?)\r\n--/i);
    expect(attachment).not.toBeNull();
    expect(Buffer.from(attachment![1], 'base64')).toEqual(result);
    acknowledge('250 2.0.0 Accepted');
    await expect(page.getByRole('status')).toContainText('Письмо отправлено.');
    await expect(field).toHaveCount(0);
    expect((await duplicate()).status()).toBe(409);
    expect(submissions).toBe(2);
    expect((await readFile(join(dir, 'mock-muse.ndjson'), 'utf8')).trim().split('\n')).toHaveLength(1);
  } finally { acknowledge(null); await photo.stop(); await smtp.close(); await rm(dir, { recursive: true, force: true }); }
});
