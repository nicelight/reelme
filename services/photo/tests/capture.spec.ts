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
  test.setTimeout(60_000);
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
    const neighbor = await request.post(base + '/photo/api/admin/slots', {headers, data:{...story, description:'Вечерний портрет'}});
    expect(neighbor.status()).toBe(201);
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
    const choose = page.getByRole('button', {name:'Выбрать этот сюжет', exact:true});
    const panel = page.getByRole('dialog', {name:'Камера Canon · WebUSB'});
    async function connect() {
      await page.getByRole('button', {name:'Камера не подключена'}).click();
      await panel.getByRole('button', {name:'Выбрать камеру'}).click();
      await expect(panel.getByRole('status')).toHaveText('Canon OK');
      await expect(panel.getByText('Заряд камеры · 75%')).toBeVisible();
      await panel.getByRole('button', {name:'Закрыть'}).click();
    }
    await page.setViewportSize({width:390,height:844});
    const started = await page.goto(base + '/photobooth');
    expect(started?.headers()['cross-origin-embedder-policy']).toBe('require-corp');
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    await page.getByLabel('Ключ установки').fill((await readFile(join(dir,'installation-key.txt'),'utf8')).trim());
    await page.getByRole('button',{name:'Подключить установку'}).click();
    await expect(choose).toBeVisible();
    await page.goto(base+'/photobooth#setup');
    await page.getByLabel('Ключ установки').fill('invalid-installation-key');
    await page.getByRole('button',{name:'Подключить установку'}).click();
    await expect(page.getByRole('alert')).toHaveText('Ключ фотоустановки не принят.');
    await page.goto(base+'/photobooth');
    await page.getByRole('button', {name:'Сюжет 2: Вечерний портрет'}).click();
    await expect(page.locator('.story.center h2').first()).toHaveText('Вечерний портрет');
    await page.getByRole('button', {name:'Сюжет 1: '+story.description}).click();
    await expect(page.locator('.story.center h2').first()).toHaveText(story.description);
    await expect(choose).toBeInViewport({ratio:1});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await choose.click();
    await page.getByLabel('Название',{exact:true}).fill('Фестиваль');
    await page.getByLabel('Количество участников').selectOption('50–100');
    await page.route('**/photo/api/capture/sessions', async route => {
      expect((await route.fetch()).status()).toBe(201);
      await route.abort('connectionreset');
    },{times:1});
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    await expect(page.getByRole('button',{name:'Проверить и продолжить'})).toBeVisible();
    await page.reload();
    await connect();
    const shutter = page.getByRole('button',{name:'Снять фото',exact:true});
    await expect(shutter).toBeVisible();
    const play = page.getByRole('button',{name:'Начать съёмку с таймером'});
    await expect(play).toBeInViewport({ratio:1});
    await play.click();
    await expect(page.getByRole('button',{name:'Пауза'})).toHaveAttribute('aria-pressed','true');
    await page.getByRole('button',{name:'Пауза'}).click();
    await expect(shutter).toBeVisible();
    expect(await page.evaluate('window.usbTest.shots')).toBe(0);
    // Real disconnect listener must leave the session usable.
    await page.evaluate(() => {
      const device = (window as Window & {cameraDevice?: unknown}).cameraDevice;
      const usb = (navigator as Navigator & {usb: EventTarget}).usb;
      usb.dispatchEvent(Object.assign(new Event('disconnect'), {device}));
    });
    await connect();
    await shutter.click();
    await expect(page.getByAltText('Снятый кадр',{exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:'Подтвердить фото'})).toBeInViewport({ratio:1});
    await expect(page.getByRole('button',{name:'Переснять',exact:true})).toBeInViewport({ratio:1});
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    const update = await request.put(base + '/photo/api/admin/slots/' + slotId,{headers,data:{...story, prompt:'Новый промпт'}});
    expect(update.status()).toBe(200);
    await page.getByRole('button',{name:'Переснять',exact:true}).click();
    await shutter.click();
    await expect(page.getByAltText('Снятый кадр',{exact:true})).toBeVisible();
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
    await connect();
    await shutter.click();
    await page.getByRole('button',{name:'Переснять',exact:true}).click();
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
    await page.unroute('**/photo/api/capture/sessions/*/photos/0');
    await page.unroute('**/photo/api/capture/sessions/*/finalize');
    await page.reload();
    await expect(page.getByRole('heading',{name:'Ищите фото под номером 001 на промоэкране'})).toBeVisible();
    await expect(page.locator('.visitor-number')).toHaveText('001');
    expect([uploads,finalizes]).toEqual([1,1]);
    await expect.poll(async () => {
      try { return JSON.parse((await readFile(join(dir,'mock-muse.ndjson'),'utf8')).trim()); }
      catch { return null; }
    }).toMatchObject({prompt:story.prompt, image:createHash('sha256').update(chosen).digest('hex')});
    await page.getByRole('button',{name:'Следующий посетитель'}).click({position:{x:3,y:3}});
    await choose.click();
    await connect();
    await expect(shutter).toBeVisible();
    const current = await page.evaluate(() => JSON.parse(sessionStorage.getItem('reelme.photo.capture')!).sessionId);
    const second = await request.get(base + '/photo/api/capture/sessions/' + current,{headers:{Authorization:'Bearer ' + install}});
    expect(await second.json()).toMatchObject({number:2, finalized:false});
    // A complete timer cycle captures once, and the guest still reviews it before any submission.
    await play.click();
    await expect(page.getByAltText('Снятый кадр',{exact:true})).toBeVisible({timeout:10_000});
    expect(await page.evaluate('window.usbTest.shots')).toBe(1);
    const beforeAgreement = await request.get(base + '/photo/api/capture/sessions/' + current,{headers:{Authorization:'Bearer ' + install}});
    expect(await beforeAgreement.json()).toMatchObject({number:2, acceptedPhotoId:null, finalized:false});
    await page.getByRole('button',{name:'Выбрать другой сюжет'}).click();
    await page.getByRole('dialog', {name:'Выбрать другой сюжет?'}).getByRole('button', {name:'Отмена'}).click();
    await page.getByRole('button',{name:'Подтвердить фото'}).click();
    await expect(page.locator('.visitor-number')).toHaveText('002');
    await expect(choose).toBeVisible({timeout:8_000});

    await choose.click();
    await expect(shutter).toBeVisible();
    const abandoned = await page.evaluate(() => JSON.parse(sessionStorage.getItem('reelme.photo.capture')!).sessionId);
    const abandonedPath = base + '/photo/api/capture/sessions/' + abandoned;
    await page.route(abandonedPath + '/cancel', async route => {
      expect((await route.fetch()).status()).toBe(204);
      await route.abort('connectionreset');
    }, {times:1});
    await page.getByRole('button',{name:'Выбрать другой сюжет'}).click();
    await page.getByRole('dialog',{name:'Выбрать другой сюжет?'}).getByRole('button',{name:'Выбрать сюжет',exact:true}).click();
    await expect(page.getByRole('button',{name:'Проверить и продолжить'})).toBeVisible();
    await page.reload();
    await expect(choose).toBeVisible();
    const cancelled = await request.get(abandonedPath,{headers:{Authorization:'Bearer ' + install}});
    expect(await cancelled.json()).toMatchObject({number:3, state:'cancelled', finalized:false});
    expect(await page.evaluate(() => sessionStorage.getItem('reelme.photo.capture'))).toBeNull();
  } finally { await server.stop(); await rm(dir,{recursive:true, force:true}); }
});
