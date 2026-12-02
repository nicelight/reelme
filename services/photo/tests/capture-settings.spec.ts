import { expect, test } from '@playwright/test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { mockUsbCamera } from '../../../tests/usb-camera-fixture.js';
import { photoProcess } from './photo-process.js';

test('сохранённые настройки управляют съёмкой и временем показа номера новой сессии', async ({browser,page}) => {
  const dir = await mkdtemp(join(tmpdir(),'photo-capture-settings-'));
  const server = await photoProcess(dir,true);
  const guest = await browser.newContext();
  const {origin} = server;
  const api = origin + '/photo/api';
  const headers = {origin};
  const settings = {startMode:'automatic', countdownSeconds:2, receiptSeconds:9, photoMaxEdge:1024, rotateWebUsb180:true};
  try {
    await writeFile(join(dir,'hold-poll'),'wait');
    const admin = page.request;
    expect((await admin.post(api+'/auth/login',{headers,data:{username:'admin',password:server.adminPassword}})).ok()).toBe(true);
    await page.goto(origin+'/photo/admin');
    await page.getByRole('link',{name:'Настройки съёмки'}).click();
    await expect(page).toHaveURL(origin+'/photo/admin/settings');

    const mode = page.locator('[name="startMode"]');
    const countdown = page.locator('[name="countdownSeconds"]');
    const receipt = page.locator('[name="receiptSeconds"]');
    const size = page.locator('[name="photoMaxEdge"]');
    const rotate = page.locator('[name="rotateWebUsb180"]');
    const save = page.getByRole('button',{name:'Сохранить параметры съёмки'});
    await mode.selectOption('automatic');
    await countdown.fill('2');
    await receipt.fill('9');
    await size.selectOption('1024');
    await rotate.check();
    await save.click();
    await expect(page.getByText('Параметры сохранены для новых фотосессий.')).toBeVisible();
    await page.reload();
    await expect(mode).toHaveValue('automatic');
    await expect(countdown).toHaveValue('2');
    await expect(receipt).toHaveValue('9');
    await expect(size).toHaveValue('1024');
    await expect(rotate).toBeChecked();
    await expect(save).toBeDisabled();

    const marker = await sharp({create:{width:200,height:180,channels:3,background:'red'}}).png().toBuffer();
    const jpeg = await sharp({create:{width:1400,height:700,channels:3,background:'white'}})
      .composite([{input:marker,left:0,top:0}]).jpeg().toBuffer();
    const cover = await admin.post(api+'/admin/slot-media',{headers,multipart:{file:{buffer:jpeg,name:'cover.jpg',mimeType:'image/jpeg'}}});
    expect(cover.status()).toBe(201);
    const slot = await admin.post(api+'/admin/slots',{headers,data:{
      description:'Студийный портрет',visible:true,mode:'PHOTO',model:'meta/muse-image/edit',operation:'image_edit',
      prompt:'Студийный портрет',parameters:{aspect_ratio:'auto'},coverId:(await cover.json()).id,referenceId:null,testPhotoId:null,
    }});
    expect(slot.status()).toBe(201);

    const booth = await guest.newPage();
    await mockUsbCamera(booth,jpeg);
    const key = (await readFile(join(dir,'installation-key.txt'),'utf8')).trim();
    await booth.addInitScript(value => localStorage.setItem('reelme.photo.installationKey',value),key);
    // Advance only the browser's receipt clock; the backend and USB mock run normally during capture.
    await booth.clock.install({time:new Date('2030-01-01T12:00:00Z')});
    await booth.goto(origin+'/photobooth');
    const choose = booth.getByRole('button',{name:'Выбрать этот сюжет'});
    await choose.click();
    const started = booth.waitForResponse(r => r.url() === api+'/capture/sessions' && r.status() === 201);
    await booth.getByRole('button',{name:'Пропустить'}).click();
    const session = await (await started).json();
    expect(session.captureSettings).toEqual(settings);
    await booth.getByRole('button',{name:'Подключить камеру'}).click();
    const image = booth.getByRole('img',{name:'Снятый кадр',exact:true});
    await expect(image).toBeVisible({timeout:8_000});
    expect(await booth.evaluate('window.usbTest.shots')).toBe(1);
    await expect(image).toHaveJSProperty('naturalWidth',1024);
    await expect(image).toHaveJSProperty('naturalHeight',512);
    const pixel = await image.evaluate((element:HTMLImageElement) => {
      const canvas = document.createElement('canvas');
      canvas.width = 1; canvas.height = 1;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(element,element.naturalWidth-10,element.naturalHeight-10,1,1,0,0,1,1);
      return Array.from(ctx.getImageData(0,0,1,1).data);
    });
    expect(pixel[0]).toBeGreaterThan(230);
    expect(pixel[1]).toBeLessThan(25);
    expect(pixel[2]).toBeLessThan(25);

    // Another settings save must not shorten a session already started with nine seconds.
    await receipt.fill('1');
    await save.click();
    await expect(page.getByText('Параметры сохранены для новых фотосессий.')).toBeVisible();
    await booth.clock.pauseAt(new Date('2030-01-01T12:05:00Z'));
    await booth.getByRole('button',{name:'Подтвердить фото'}).click();
    const number = booth.locator('.visitor-number');
    await expect(number).toHaveText('001');
    await booth.clock.fastForward(8999);
    await expect(number).toHaveText('001');
    await booth.clock.fastForward(1);
    await expect(choose).toBeVisible();
  } finally {
    await guest.close();
    await server.stop();
    await rm(dir,{recursive:true,force:true});
  }
});
