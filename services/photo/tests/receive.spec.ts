/** Two independent guests scan real server-generated QR codes. The loopback Muse
 * fixture encodes a color derived from each JPEG into its own PNG result. */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { photoProcess } from './photo-process.js';
import { captureGuests, decodeQr } from './guest-fixture.js';

const hash = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');

test('две карточки открывают на телефоне разные сохранённые фото, скачивание и Web Share', async ({ browser, page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), 'photo-receive-'));
  const photo = await photoProcess(dir, true);
  const hold = join(dir, 'hold-poll');
  const { origin } = photo;
  const staff = page.request;
  try {
    await writeFile(hold, 'wait');
    const originals = await Promise.all(['#0c8c97', '#c35e48'].map(background =>
      sharp({ create: { width: 64, height: 80, channels: 3, background } }).jpeg().toBuffer()));
    const ids = await captureGuests(staff, photo, dir, originals);
    await rm(hold);
    interface Card { id: string; number: number; card: { qrUrl: string; result: { url: string } } | null }
    const cards = async (): Promise<Card[]> =>
      (await (await staff.get(origin + '/photo/api/display/today')).json()).sessions;
    await expect.poll(async () => (await cards()).filter(row => row.card).length).toBe(2);
    const ready = await cards();
    const qrUrls: string[] = [];
    for (const row of ready) {
      const qr = await staff.get(origin + row.card!.qrUrl);
      expect(qr.headers()['content-type']).toContain('image/png');
      const url = new URL(await decodeQr(await qr.body()));
      expect(url.origin).toBe(origin);
      expect(url.pathname).toMatch(/^\/photo\/receive\/[\w-]+$/);
      qrUrls[row.number - 1] = url.href;
    }
    expect(qrUrls[0]).not.toBe(qrUrls[1]);
    await page.goto(origin + '/photo/results');
    await expect(page.locator('.card[data-session]')).toHaveCount(2);
    const firstCard = page.locator('.card[data-session="1"]');
    const showActions = () => firstCard.hover({ position: { x: 30, y: 30 } });
    await showActions();
    await page.getByRole('link', { name: 'Посмотреть' }).click();
    const full = page.getByAltText('Обработанное фото', { exact: true });
    await expect(full).toBeVisible();
    const first = ready.find(row => row.number === 1)!;
    expect(await full.getAttribute('src')).toBe(first.card!.result.url);
    await page.getByRole('link', { name: 'Назад к результатам' }).click();
    await showActions();
    await page.getByRole('button', { name: 'Большой QR' }).click();
    const enlargedQr = page.getByRole('dialog', { name: 'Большой QR истории № 001' }).getByAltText('QR для получения фото');
    await expect(enlargedQr).toBeVisible();
    expect(await decodeQr(await enlargedQr.screenshot())).toBe(qrUrls[0]);

    for (const [i, url] of qrUrls.entries()) {
      const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      try {
        const phone = await mobile.newPage();
        await phone.addInitScript(enable => {
          Object.defineProperty(navigator, 'canShare', { value: enable ? (data: ShareData) => !!data.files?.length : undefined });
          Object.defineProperty(navigator, 'share', { value: enable ? async ({ files }: ShareData) => {
            const f = files![0];
            const bytes = new Uint8Array(await f.arrayBuffer());
            sessionStorage.setItem('shared', JSON.stringify({ name: f.name, mime: f.type, bytes: Array.from(bytes) }));
          } : undefined });
        }, i === 1);
        expect((await phone.goto(url))?.status()).toBe(200);
        await expect(phone.getByRole('heading', { name: 'Фотография № ' + (i + 1) })).toBeVisible();
        const img = phone.getByAltText('Обработанная фотография');
        await expect(img).toBeVisible();
        await expect.poll(() => img.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(41);
        const token = new URL(url).pathname.split('/').at(-1);
        const receipt = await (await phone.request.get(origin + '/photo/api/receive/' + token)).json();
        const original = await phone.request.get(origin + receipt.photoUrl);
        expect(original.headers()['content-type']).toBe('image/jpeg');
        expect(await original.body()).toEqual(originals[i]);
        const image = await phone.request.get(origin + receipt.result.url);
        expect(image.headers()['content-type']).toBe('image/png');
        const generated = await image.body();
        const expected = await readFile(join(dir, 'media', 'results', ids[i], 'result'));
        expect(generated).toEqual(expected);
        const pixels = await sharp(generated).raw().toBuffer();
        expect(pixels.subarray(0,3).toString('hex')).toBe(hash(originals[i]).slice(0,6));
        expect(await phone.getByRole('link', { name: 'Открыть фото в полном размере' }).getAttribute('href')).toBe(receipt.result.url);
        const pending = phone.waitForEvent('download');
        await phone.getByRole('link', { name: 'Скачать фото' }).click();
        const download = await pending;
        expect(download.suggestedFilename()).toBe('reelme-' + (i + 1) + '.png');
        expect(await readFile((await download.path())!)).toEqual(expected);
        const share = phone.getByRole('button', { name: 'Поделиться фото' });
        if (i === 0) await expect(share).toHaveCount(0);
        else {
          await share.click();
          await expect.poll(() => phone.evaluate(() => sessionStorage.getItem('shared'))).not.toBeNull();
          const shared = await phone.evaluate(() => JSON.parse(sessionStorage.getItem('shared')!));
          expect(shared.name).toBe(download.suggestedFilename());
          expect(shared.mime).toBe('image/png');
          expect(Buffer.from(shared.bytes)).toEqual(expected);
        }
      } finally { await mobile.close(); }
    }
    expect((await readFile(join(dir, 'mock-muse.ndjson'), 'utf8')).trim().split('\n')).toHaveLength(2);
  } finally { await photo.stop(); await rm(dir, { recursive: true, force: true }); }
});
