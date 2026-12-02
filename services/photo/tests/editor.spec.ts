/** Browser smoke for the built Photo client served by its own Fastify app. */
import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { photoProcess } from './photo-process.js';

test('администратор сохраняет и вновь открывает скрытый фотослот с материалами', async ({ page }) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'photoprint-editor-'));
  const server = await photoProcess(dataDir);
  try {
    await page.goto(server.origin + '/photo/admin');
    await page.getByLabel('Логин', { exact: true }).fill('admin');
    await page.getByLabel('Пароль', { exact: true }).fill(server.adminPassword);
    await page.getByRole('button', { name: 'Войти' }).click();
    const title = 'Портрет на плёнку';
    await page.getByLabel('Название сюжета', { exact: true }).fill(title);
    await page.getByLabel('Промпт', { exact: true }).fill('Сохранить выражение лица');
    const image = sharp({ create: { width: 32, height: 24, channels: 3, background: '#789abc' } });
    await page.getByLabel('Тестовый JPEG', { exact: true }).setInputFiles({
      name: 'portrait.jpg', mimeType: 'image/jpeg', buffer: await image.clone().jpeg().toBuffer(),
    });
    await expect(page.getByRole('img', { name: 'Тестовый JPEG' })).toBeVisible();
    await page.getByLabel('Референс', { exact: true }).setInputFiles({
      name: 'style.png', mimeType: 'image/png', buffer: await image.png().toBuffer(),
    });
    const saved = page.waitForResponse(response =>
      response.url().endsWith('/photo/api/admin/slots') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    expect((await saved).status()).toBe(201);
    await page.reload();
    await page.getByRole('button', { name: new RegExp(title) }).click();
    await expect(page.getByLabel('Название сюжета', { exact: true })).toHaveValue(title);
    await expect(page.getByLabel('Промпт', { exact: true })).toHaveValue('Сохранить выражение лица');
    await expect(page.getByLabel('Показывать в каталоге')).not.toBeChecked();
    const previews = page.locator('img[src*="/photo/api/admin/slot-media/"]');
    await expect(previews).toHaveCount(2);
    await expect.poll(() => previews.evaluateAll(images => images.every(image =>
      image instanceof HTMLImageElement && image.complete && image.naturalWidth === 32))).toBe(true);
  } finally {
    await server.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
