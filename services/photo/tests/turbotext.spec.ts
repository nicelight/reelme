/** Exercise the Image2Image controls and guest/reference bindings through the real Photo worker. */
import {test, expect} from '@playwright/test';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {photoProcess} from './photo-process.js';

test('TurboText сохраняет настройки Image2Image и получает файл из очереди', async ({page}) => {
  const dir = await mkdtemp(join(tmpdir(),'photo-turbo-editor-'));
  const photo = await photoProcess(dir,true);
  const {origin} = photo;
  try {
    const admin = page.request;
    expect((await admin.post(origin+'/photo/api/auth/login',{headers:{origin},
      data:{username:'admin',password:photo.adminPassword}})).ok()).toBe(true);
    await page.goto(origin+'/photo/admin');
    await page.getByRole('combobox',{name:/^Модель/}).selectOption('turbotext');
    await expect(page.getByRole('combobox',{name:/^Пропорции/})).toHaveCount(0);
    await page.getByLabel('Название сюжета').fill('Портрет на плёнку');
    const prompt = '  Сохрани фактуру.  ';
    await page.getByLabel('Промпт',{exact:true}).fill(prompt);
    await page.getByText('Параметры TurboText',{exact:true}).click();
    await page.getByLabel(/strength/).fill('35');
    await page.getByLabel('Негативный промпт',{exact:true}).fill('Шум');
    const pattern = sharp({create:{width:60,height:80,channels:3,background:'gold'}});
    const jpeg = await pattern.clone().jpeg().toBuffer();
    const reference = await pattern.png().toBuffer();
    await page.getByLabel('Тестовый JPEG',{exact:true}).setInputFiles({name:'guest.jpg',mimeType:'image/jpeg',buffer:jpeg});
    await expect(page.getByAltText('Тестовый JPEG')).toBeVisible();
    await page.getByLabel('Референс',{exact:true}).setInputFiles({name:'ref.png',mimeType:'image/png',buffer:reference});
    await expect(page.getByAltText('Референс')).toBeVisible();
    const saved = page.waitForResponse(r=>r.url().endsWith('/api/admin/slots') && r.request().method()==='POST');
    await page.getByRole('button',{name:'Сохранить',exact:true}).click();
    const response = await saved;
    expect(response.status()).toBe(201);
    expect(await response.json()).toMatchObject({model:'turbotext',operation:'image2image',
      parameters:{form_field:'url_image_target',negative_prompt:'Шум'}});
    await page.getByRole('button',{name:'Запустить платный тест'}).click();
    const image = page.getByAltText('Результат обработки');
    await expect(image).toBeVisible({timeout:15_000});
    const result = await admin.get(origin + await image.getAttribute('src'));
    expect((await sharp(await result.body()).metadata()).format).toBe('webp');
    const call = JSON.parse(await readFile(join(dir,'mock-turbotext.ndjson'),'utf8'));
    const sha = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');
    expect(call).toMatchObject({fields:{do:'create_queue',strength:'35',negative_prompt:'Шум',content:prompt},
      frame:sha(jpeg),reference:sha(reference)});
  } finally {
    await photo.stop();
    await rm(dir,{recursive:true,force:true});
  }
});
