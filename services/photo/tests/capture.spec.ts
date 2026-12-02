/** Real Photo API/client and the shipped camera JS with a simulated Canon and queued provider. */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { mockUsbCamera } from '../../../tests/usb-camera-fixture.js';
import { photoProcess } from './photo-process.js';

test('пересъёмка, потеря подтверждений и выдача второго номера при занятой обработке', async ({page, request}) => {
  test.setTimeout(45_000);
  const dir = await mkdtemp(join(tmpdir(), 'photoprint-booth-'));
  const server = await photoProcess(dir, true);
  const base = server.origin;
  const headers = {origin: base};
  try {
    await writeFile(join(dir, 'hold-poll'), 'wait');
    const admin = await request.post(base + '/photo/api/auth/login', {headers, data:{username:'admin', password:server.adminPassword}});
    expect(admin.ok()).toBe(true);
    const portrait = (background: string) => sharp({create:{width:256, height:320, channels:3, background}}).jpeg().toBuffer();
    const first = await portrait('#2397b4');
    const chosen = await portrait('#7e419d');
    const cover = await request.post(base + '/photo/api/admin/slot-media', {headers, multipart:{file:{name:'cover.jpg', mimeType:'image/jpeg', buffer:first}}});
    const story = {description:'Цветной портрет', visible:true, mode:'PHOTO', model:'meta/muse-image/edit', operation:'image_edit',
      prompt:'Первый промпт', parameters:{aspect_ratio:'auto'}, coverId:(await cover.json()).id, referenceId:null, testPhotoId:null};
    const created = await request.post(base + '/photo/api/admin/slots', {headers, data:story});
    expect(created.status()).toBe(201);
    const slotId = (await created.json()).id;
    await mockUsbCamera(page, first);
    // Give the second shutter a distinguishable image via the browser device fixture.
    await page.addInitScript(second => {
      const jpeg = Uint8Array.from(atob(second), c => c.charCodeAt(0));
      const NativeFile = window.File;
      window.File = class extends NativeFile {
        constructor(parts: BlobPart[], name: string, options?: FilePropertyBag) {
          super(name === 'frame-2.jpg' ? [jpeg] : parts, name, options);
        }
      };
    }, chosen.toString('base64'));
    await page.goto(base + '/photobooth');
    await page.getByLabel('Ключ установки').fill((await readFile(join(dir,'installation-key.txt'),'utf8')).trim());
    await page.getByRole('button',{name:'Подключить установку'}).click();
    await page.getByRole('button',{name:story.description}).click();
    await page.getByLabel('Название',{exact:true}).fill('Фестиваль');
    await page.getByLabel('Количество участников').selectOption('50–100');
    await page.route('**/photo/api/capture/sessions', async route => {
      expect((await route.fetch()).status()).toBe(201);
      await route.abort('connectionreset');
    },{times:1});
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(page.getByRole('button',{name:'Проверить и продолжить'})).toBeVisible();
    await page.reload();
    await page.getByRole('button',{name:'Подключить камеру'}).click();
    const shutter = page.getByRole('button',{name:'Снять фото',exact:true});
    await expect(shutter).toBeVisible();
    // Real disconnect listener must leave the session usable.
    await page.evaluate(() => {
      const device = (window as Window & {cameraDevice?: unknown}).cameraDevice;
      const usb = (navigator as Navigator & {usb: EventTarget}).usb;
      usb.dispatchEvent(Object.assign(new Event('disconnect'), {device}));
    });
    await page.getByRole('button',{name:'Подключить камеру'}).click();
    await shutter.click();
    await expect(page.getByAltText('Снятый кадр')).toBeVisible();
    const update = await request.put(base + '/photo/api/admin/slots/' + slotId,{headers,data:{...story, prompt:'Новый промпт'}});
    expect(update.status()).toBe(200);
    await page.getByRole('button',{name:'Переснять'}).click();
    await shutter.click();
    await expect(page.getByAltText('Снятый кадр')).toBeVisible();
    const install = (await readFile(join(dir,'installation-key.txt'),'utf8')).trim();
    await page.route('**/photo/api/capture/sessions/*/photos/0', async route => {
      const stale = await request.put(route.request().url(), {
        headers:{Authorization:'Bearer ' + install},
        multipart:{file:{name:'earlier.jpg', mimeType:'image/jpeg', buffer:first}},
      });
      expect(stale.ok()).toBe(true);
      await route.abort('connectionreset');
    }, {times:1});
    await page.route('**/photo/api/capture/sessions/*', route => route.abort('connectionreset'), {times:1});
    await page.getByRole('button',{name:'Подтвердить фото'}).click();
    await expect(page.getByRole('button',{name:'Проверить и продолжить'})).toBeVisible();
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('Снимите фото ещё раз');
    await page.getByRole('button',{name:'Подключить камеру'}).click();
    await shutter.click();
    await page.getByRole('button',{name:'Переснять'}).click();
    await shutter.click();
    let uploads = 0;
    let finalizes = 0;
    let committed = false;
    await page.route('**/photo/api/capture/sessions/*/photos/0', async route => {
      uploads++;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('connectionreset');
    });
    await page.route('**/photo/api/capture/sessions/*/finalize', async route => {
      finalizes++;
      expect((await route.fetch()).ok()).toBe(true);
      committed = true;
      await route.abort('connectionreset');
    });
    await page.route('**/photo/api/capture/sessions/*', async route => {
      if (committed) await route.abort('connectionreset');
      else await route.continue();
    });
    await page.getByRole('button',{name:'Подтвердить фото'}).click();
    await expect(page.getByRole('button',{name:'Проверить и продолжить'})).toBeVisible();
    await page.unroute('**/photo/api/capture/sessions/*');
    await page.reload();
    await expect(page.getByRole('heading',{name:'Ваш номер'})).toBeVisible();
    await expect(page.locator('.ticket strong')).toHaveText('1');
    expect([uploads,finalizes]).toEqual([1,1]);
    await expect.poll(async () => {
      try { return JSON.parse((await readFile(join(dir,'mock-muse.ndjson'),'utf8')).trim()); }
      catch { return null; }
    }).toMatchObject({prompt:story.prompt, image:createHash('sha256').update(chosen).digest('hex')});
    await page.getByRole('button',{name:'Следующий гость'}).click();
    await page.getByRole('button',{name:story.description}).click();
    await expect(page.getByRole('button',{name:'Подключить камеру'})).toBeVisible();
    const current = await page.evaluate(() => JSON.parse(sessionStorage.getItem('reelme.photo.capture')!).sessionId);
    const second = await request.get(base + '/photo/api/capture/sessions/' + current,{headers:{Authorization:'Bearer ' + install}});
    expect(await second.json()).toMatchObject({number:2, finalized:false});
  } finally { await server.stop(); await rm(dir,{recursive:true, force:true}); }
});
