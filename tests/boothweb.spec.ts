import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { defaultCaptureSettings } from '../src/shared/capture';
import { test, expect } from './browser-fixture';

test.use({
  capturePort: 0, runGeneration: true,
  launchOptions: { args: ['--use-fake-device-for-media-stream=device-count=2'] },
});

test.beforeEach(async ({ app, request, page }) => {
  const headers = { Origin: app.origin };
  await request.post(app.origin + '/api/auth/login', { headers, data: { username: 'admin', password: app.password } });
  const media = await request.post(app.origin + '/api/admin/slot-media', { headers, multipart: {
    file: { name: 'portrait.png', mimeType: 'image/png', buffer: await readFile(app.image) },
  } });
  const slot = await request.post(app.origin + '/api/admin/slots', { headers, data: {
    description: 'Кинопортрет', visible: true, thumbnailId: (await media.json()).id, referenceIds: [],
    mode: 'P2V', model: 'minimax/h3-max/reference-to-video', participants: 1, photosPerParticipant: 2,
    orientation: 'landscape', aspectRatio: '16:9', resolution: '768P', duration: 5, prompt: 'Portrait', promptExpansionMode: 'disabled',
  } });
  expect(slot.status()).toBe(201);
  expect((await request.put(app.origin + '/api/admin/capture-settings', { headers, data: {
    ...defaultCaptureSettings, countdownSeconds: 1, reviewSeconds: 30, photoMaxEdge: 1024, rotateWebUsb180: true,
  } })).ok()).toBe(true);

  await page.addInitScript(() => {
    const streams: MediaStream[] = [];
    const calls: MediaStreamConstraints[] = [];
    const encodes: string[] = [];
    Object.assign(window, { streams, calls, encodes });
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function(callback, type, quality) {
      if (type === 'image/jpeg') encodes.push(type);
      encode.call(this, callback, type, quality);
    };
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      calls.push(constraints!);
      const stream = await open(constraints);
      streams.push(stream);
      // Chromium fake devices lack facingMode. Keep their real tracks, video and pixels.
      const [track] = stream.getVideoTracks();
      const settings = track.getSettings.bind(track);
      track.getSettings = () => ({ ...settings(), facingMode: track.label.endsWith('0') ? 'user' : 'environment' });
      return stream;
    };
  });
  await page.goto(app.origin + '/boothweb');
  await page.getByRole('link', { name: 'Ввести ключ установки' }).click();
  await page.getByLabel('Ключ установки', { exact: true }).fill(app.installationKey);
  await page.getByRole('button', { name: 'Проверить и сохранить' }).click();
  await page.getByRole('link', { name: 'Открыть каталог' }).click();
  await page.getByRole('button', { name: 'Сюжет 1: Кинопортрет' }).click();
  await page.getByRole('button', { name: 'Выбрать этот сюжет' }).click();
  await expect(page.getByRole('button', { name: 'Включить камеру' })).toBeVisible();
  expect(await page.evaluate('window.calls.length')).toBe(0);
  await expect(page.getByRole('button', { name: 'Снять один кадр' })).toHaveCount(0);
});

test('portrait booth paints a flash, confirms two camera frames and sends real JPEGs to generation', async ({ app, page, context, request }) => {
  await context.grantPermissions(['camera'], { origin: app.origin });
  await page.setViewportSize({ width: 375, height: 812 });
  const video = page.locator('.live video');
  await page.getByRole('button', { name: 'Включить камеру' }).click();
  await expect(video).toBeVisible();
  await expect(video).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)');
  expect(await page.evaluate('window.calls[0]')).toMatchObject({ audio: false, video: { facingMode: { ideal: 'user' } } });
  expect(await video.evaluate((el: HTMLVideoElement) => el.playsInline && el.muted && !el.paused && el.videoWidth > 0)).toBe(true);
  await expect(page.locator('.play')).toBeInViewport({ ratio: 1 });
  const shutter = page.getByRole('button', { name: 'Снять один кадр' });
  expect(await page.evaluate('window.encodes.length')).toBe(0);
  await shutter.click();
  await expect(page.locator('.live .countdown')).toBeVisible();
  // Sample actual paint opportunities, not just insertion/removal in one task.
  const whiteFrames = await page.evaluate(async () => {
    const video = document.querySelector('.live video')!;
    const rect = video.getBoundingClientRect();
    let frames = 0;
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline && !document.querySelector('.captured-frame')) {
      await new Promise(requestAnimationFrame);
      const front = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (front?.matches('.capture-white') && getComputedStyle(front).backgroundColor === 'rgb(255, 255, 255)'
          && getComputedStyle(video).visibility === 'hidden') frames++;
    }
    return frames;
  });
  expect(whiteFrames).toBeGreaterThan(1);
  await expect(page.locator('.captured-frame')).toHaveCSS('transform', 'none');
  await expect(page.locator('.thumb-image')).toHaveCSS('rotate', 'none');
  await expect(video).toBeVisible();
  expect(await page.evaluate('window.streams.length === 1 && window.streams[0] === document.querySelector(".live video").srcObject')).toBe(true);
  await page.getByRole('combobox', { name: 'Камера' }).selectOption({ index: 1 });
  await expect(video).toBeVisible();
  await expect(video).toHaveCSS('transform', 'none');
  expect(await page.evaluate('window.streams.map(s => s.active)')).toEqual([false, true]);
  await page.getByRole('button', { name: 'Продолжить', exact: true }).click();
  const finish = page.getByRole('button', { name: 'Завершить фотосессию' });
  await expect(finish).toBeVisible();
  const id = await page.evaluate(() => JSON.parse(sessionStorage.getItem('reelme.captureStart')!).receipt.sessionId);
  expect(await app.photos(id)).toHaveLength(0);
  const url = app.origin + '/api/capture/sessions/' + id;
  const finalize = page.waitForResponse(url + '/finalize');
  await finish.click();
  expect(await (await finalize).json()).toMatchObject({ acceptedPoseIndices: [0, 1], complete: true, finalized: true });
  await expect(page.getByText('ФОТОГРАФИИ ПРИНЯТЫ')).toBeVisible();
  expect(await page.evaluate('window.streams.map(s => s.active)')).toEqual([false, false]);
  expect(await page.evaluate('window.encodes.length')).toBe(2);
  const photos = await app.photos(id);
  expect(photos.map(photo => photo.pose_index)).toEqual([0, 1]);
  for (const photo of photos) {
    expect(await sharp(photo.bytes).metadata()).toMatchObject({ format: 'jpeg', width: 1024, height: 576 });
  }
  await expect.poll(async () => (await (await request.get(url, {
    headers: { Authorization: 'Bearer ' + app.installationKey },
  })).json()).state, { timeout: 15000 }).toBe('ready');
});

test('permission denial and hiding require explicit recovery, leaving releases the camera', async ({ app, context, page }) => {
  const connect = page.getByRole('button', { name: 'Включить камеру' });
  await context.grantPermissions([], { origin: app.origin });
  await connect.click();
  await expect(page.getByRole('alert')).toContainText('Разрешите доступ');
  await expect(page.locator('.play')).toBeDisabled();
  await context.grantPermissions(['camera'], { origin: app.origin });
  await connect.click();
  await page.getByRole('button', { name: 'Снять один кадр' }).click();
  await expect(page.locator('.live .countdown')).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'hidden');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(connect).toBeVisible();
  expect(await page.evaluate('window.streams.map(s => s.active)')).toEqual([false]);
  await connect.click();
  await expect(page.locator('.live video')).toBeVisible();
  await page.getByRole('button', { name: 'Выбрать другой сценарий' }).click();
  await page.getByRole('button', { name: 'Выбрать сценарий', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Выбрать этот сюжет' })).toBeVisible();
  expect(await page.evaluate('window.streams.map(s => s.active)')).toEqual([false, false]);
});
