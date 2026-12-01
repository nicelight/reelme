/** Manual admin test → local video transport → guest playback and download.
 * REELME_E2E_MEDIA can supply prepared portrait clips, mark.png and music.wav. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import jsQR from 'jsqr';
import sharp from 'sharp';
import { test, expect } from './browser-fixture';
import { recastId } from '../src/shared/scenarios';

test.use({ runGeneration: true, testVideoOnly: true, capturePort: 0 });

async function prepareMedia(dir: string) {
  for (const [name, color, seconds] of [['intro', 'red', 1], ['source', 'green', 5], ['outro', 'blue', 2]] as const) {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=180x320:r=30:d=${seconds}`, '-c:v', 'libx264', join(dir, name + '.mp4')]);
  }
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.5:f=220', join(dir, 'music.wav')]);
  await sharp({ create: { width: 24, height: 24, channels: 4, background: '#efec90' } }).png().toFile(join(dir, 'mark.png'));
}

function duration(path: string) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path], { encoding: 'utf8' }).trim());
}

function centerFrame(path: string, seconds: number) {
  return execFileSync('ffmpeg', ['-v', 'error', '-ss', String(seconds), '-i', path, '-frames:v', '1', '-vf', 'crop=iw/2:ih/2,scale=32:48', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
}

test('manual multiV2V test delivers the assembled portrait MP4 without camera or provider', async ({ page, browser, app }) => {
  test.setTimeout(90_000);
  const media = process.env.REELME_E2E_MEDIA ?? app.dataDir;
  if (!process.env.REELME_E2E_MEDIA) await prepareMedia(media);
  await page.goto(app.origin + '/admin');
  await page.getByLabel('Логин').fill('admin');
  await page.getByLabel('Пароль', { exact: true }).fill(app.password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Новый сюжет', exact: true })).toBeVisible();
  const headers = { Origin: app.origin };
  const id = randomUUID();
  async function upload(path: string, mimeType: string, url = '/api/admin/slot-media') {
    const response = await page.request.post(app.origin + url, { headers, multipart: { file: { name: basename(path), mimeType, buffer: await readFile(path) } } });
    expect(response.status(), await response.text()).toBe(201);
    return (await response.json()).id as string;
  }
  const intro = join(media, 'intro.mp4'), outro = join(media, 'outro.mp4');
  const introId = await upload(intro, 'video/mp4');
  const videoId = await upload(join(media, 'source.mp4'), 'video/mp4', `/api/admin/slots/${id}/template-video?orientation=portrait&model=${encodeURIComponent(recastId)}`);
  const outroId = await upload(outro, 'video/mp4');
  const watermarkId = await upload(join(media, 'mark.png'), 'image/png');
  const musicId = await upload(join(media, 'music.wav'), 'audio/wav');
  const thumbnailId = await upload(app.image, 'image/png');
  const testPhotoId = await upload(app.jpeg, 'image/jpeg');
  const saved = await page.request.post(app.origin + '/api/admin/slots', { headers, data: {
    id, description: 'Вертикальный монтаж', visible: false, mode: 'multiV2V', model: recastId, orientation: 'portrait', resolution: '768P',
    thumbnailId, videoId, referenceIds: [], testPhotoIds: [testPhotoId], participants: 1, photosPerParticipant: 1,
    recastShotsConfirmed: true, simulateGeneration: true, simulationOutput: 'video',
    composition: { introId, outroId, watermarkId, musicId, corner: 'top-right', margin: 16, opacity: 80, watermarkHeightPercent: 7.5, volumes: { intro: 10, middle: 30, outro: 55 } },
  } });
  expect(saved.status(), await saved.text()).toBe(201);
  await page.reload();
  await page.getByRole('button', { name: /Вертикальный монтаж/ }).click();
  await expect(page.getByLabel('Режим генерации', { exact: true })).toHaveValue('video');
  const accepted = page.waitForResponse(response => response.url().endsWith('/test-generations') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Отправить тестовую генерацию' }).click();
  const response = await accepted;
  expect(response.status(), await response.text()).toBe(201);
  const { sessionId } = await response.json();
  await expect(page.locator('.test-result')).toContainText('Видео готово', { timeout: 45_000 });
  expect(app.sessionCount()).toBe(1);
  const photos = await app.photos(sessionId);
  expect(photos.map(photo => photo.bytes)).toEqual([await readFile(app.jpeg)]);

  const qr = await page.request.get(`${app.origin}/api/display/${sessionId}/qr`);
  expect(qr.ok()).toBe(true);
  const image = await sharp(await qr.body()).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const link = jsQR(new Uint8ClampedArray(image.data), image.info.width, image.info.height)?.data;
  expect(link).toMatch(new RegExp('^' + app.origin + '/receive/'));
  const guest = await browser.newPage();
  try {
    await guest.goto(link!);
    await expect(guest.getByRole('heading', { name: 'История № 1' })).toBeVisible();
    const player = guest.locator('video');
    await player.evaluate(node => (node as HTMLVideoElement).play());
    await expect.poll(() => player.evaluate(node => (node as HTMLVideoElement).currentTime)).toBeGreaterThan(0.1);
    const downloading = guest.waitForEvent('download');
    await guest.getByRole('link', { name: 'Скачать видео' }).click();
    const download = await downloading;
    const output = process.env.REELME_E2E_OUTPUT ?? join(app.dataDir, 'download.mp4');
    await mkdir(dirname(output), { recursive: true });
    await download.saveAs(output);
    const middle = 'public/test-videos/portrait.mp4';
    let start = 0;
    for (const clip of [intro, middle, outro]) {
      const length = duration(clip), offset = Math.floor(length * 15) / 30;
      const reference = centerFrame(clip, offset), sample = centerFrame(output, start + offset);
      expect(sample.length).toBe(reference.length);
      const meanError = sample.reduce((sum, channel, i) => sum + Math.abs(channel - reference[i]), 0) / sample.length;
      expect(meanError, basename(clip)).toBeLessThan(9);
      start += Math.round(length * 30) / 30;
    }
    expect(Math.abs(duration(output) - start)).toBeLessThan(0.06);
  } finally { await guest.close(); }
});
