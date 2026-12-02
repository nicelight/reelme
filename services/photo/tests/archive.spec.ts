/** Exercise archive navigation with a staff login, the real Photo APIs and a local provider. */
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { captureGuests } from './guest-fixture.js';
import { photoProcess } from './photo-process.js';

test('сотрудник завершает мероприятие, видит фото и тест; администратор удаляет только выбранное событие', async ({ page, request }) => {
  test.setTimeout(45_000);
  const dir = await mkdtemp(join(tmpdir(), 'photo-archive-'));
  const photo = await photoProcess(dir, true);
  const { origin } = photo;
  const api = origin + '/photo/api';
  const headers = {origin};
  try {
    const frame = await sharp({create:{width:32,height:40,channels:3,background:'navy'}}).jpeg().toBuffer();
    const [firstId] = await captureGuests(request, photo, dir, [frame]);
    const slot = (await (await request.get(api + '/admin/slots')).json()).slots[0];
    const {id:slotId, ...config} = slot;
    expect((await request.put(api + '/admin/slots/' + slotId, {headers,data:{
      ...config, description:'Обновлённый портрет', testPhotoId:config.coverId,
    }})).ok()).toBe(true);
    const manual = await request.post(api + '/admin/slots/' + slotId + '/test-generations', {headers,data:{startRequestId:randomUUID()}});
    expect(manual.status()).toBe(201);
    const testId = (await manual.json()).sessionId;
    await expect.poll(async () => {
      const r = await request.get(api + '/admin/slots/' + slotId + '/sessions/' + testId);
      return (await r.json()).state;
    }).toBe('ready');

    await page.goto(origin + '/photo/operator');
    await page.getByLabel('Логин').fill('operator');
    await page.getByLabel('Пароль').fill(photo.operatorPassword);
    await page.getByRole('button', {name:'Войти'}).click();
    await page.getByRole('link', {name:/Session_1/}).click();
    await expect(page.getByRole('heading', {name:'Session_1'})).toBeVisible();
    await expect(page.getByText('Тест администратора')).toHaveCount(1);
    await expect(page.locator('article').filter({hasText:'Два портрета'})).toHaveCount(1);
    const firstPhoto = page.getByRole('link', {name:'Открыть фото № 1',exact:true});
    const firstUrl = (await firstPhoto.getAttribute('href'))!;
    const thumbnail = firstPhoto.getByRole('img');
    await expect.poll(() => thumbnail.evaluate((el:HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
    const full = await page.request.get(origin + firstUrl);
    expect(full.headers()['content-type']).toBe('image/png');
    const [firstFile,testFile] = await Promise.all([firstId,testId].map(id => readFile(join(dir,'media/results',id,'result'))));
    expect(await full.body()).toEqual(firstFile);
    await expect(page.getByText('Сессий 2 · ' + (firstFile.length + testFile.length).toLocaleString('ru-RU') + ' Б', {exact:true})).toBeVisible();
    const unauth = await page.context().browser()!.newContext();
    try { expect((await unauth.request.get(origin + firstUrl)).status()).toBe(401); }
    finally { await unauth.close(); }

    const firstKey = new URL(page.url()).searchParams.get('event')!;
    await page.getByRole('button', {name:'Завершить мероприятие'}).click();
    await page.getByRole('dialog').getByRole('button', {name:'Завершить',exact:true}).click();
    await expect(page.getByText(/Завершено/)).toBeVisible();
    await expect(page.getByRole('button', {name:'Удалить мероприятие'})).toHaveCount(0);

    const install = {Authorization:'Bearer ' + (await readFile(join(dir,'installation-key.txt'),'utf8')).trim()};
    const second = await request.post(api + '/capture/sessions', {headers:install,data:{
      startRequestId:randomUUID(), slotId,
      eventSetup:{action:'save',name:'Вечерняя смена',location:'Новосибирск',participantRange:'0–50'},
    }});
    expect(second.status()).toBe(201);
    const secondSession = await second.json();
    expect(secondSession.number).toBe(3);
    const secondBase = api + '/capture/sessions/' + secondSession.sessionId;
    const another = await sharp(frame).negate().jpeg().toBuffer();
    expect((await request.put(secondBase+'/photos/0',{headers:install,multipart:{file:{name:'next.jpg',mimeType:'image/jpeg',buffer:another}}})).ok()).toBe(true);
    expect((await request.post(secondBase+'/finalize',{headers:install})).ok()).toBe(true);
    await expect.poll(async () => (await (await request.get(secondBase,{headers:install})).json()).state).toBe('ready');
    await page.getByRole('link', {name:'Все мероприятия'}).click();
    await expect(page.getByRole('link', {name:/Session_1/})).toBeVisible();
    await page.getByRole('link', {name:/Вечерняя смена/}).click();
    expect(new URL(page.url()).searchParams.get('event')).toBe(firstKey+'~2');
    const secondUrl = (await page.getByRole('link',{name:'Открыть фото № 3'}).getAttribute('href'))!;
    const secondBytes = await (await page.request.get(origin + secondUrl)).body();
    expect(secondBytes).not.toEqual(await full.body());

    await page.getByRole('button', {name:'Выйти'}).click();
    await page.getByLabel('Логин').fill('admin');
    await page.getByLabel('Пароль').fill(photo.adminPassword);
    await page.getByRole('button', {name:'Войти'}).click();
    await page.getByRole('link',{name:'Все мероприятия'}).click();
    await page.getByRole('link',{name:/Session_1/}).click();
    const remove = page.getByRole('button', {name:'Удалить мероприятие',exact:true});
    await remove.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Session_1');
    await dialog.getByRole('button', {name:'Отмена'}).click();
    expect((await page.request.get(origin + firstUrl)).ok()).toBe(true);
    await remove.click();
    await dialog.getByRole('button', {name:'Удалить',exact:true}).click();
    await expect(page.getByRole('heading', {name:'Фотомероприятия'})).toBeVisible();
    await expect(page.getByRole('link', {name:/Session_1/})).toHaveCount(0);
    expect((await page.request.get(origin + firstUrl)).status()).toBe(404);
    expect(await (await page.request.get(origin + secondUrl)).body()).toEqual(secondBytes);
  } finally { await photo.stop(); await rm(dir, {recursive:true,force:true}); }
});
