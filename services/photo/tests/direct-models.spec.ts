/** Saves each direct model through the editor and reads its actual published image.
 * The child runs the ordinary worker and substitutes the provider HTTP transport. */
import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { photoProcess } from './photo-process.js';

test('редактор сохраняет прямые модели и показывает результат каждого теста', async ({page}) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(),'photo-direct-editor-'));
  const photo = await photoProcess(dir,true);
  try {
    const {origin} = photo;
    const admin = page.request;
    expect((await admin.post(origin+'/photo/api/auth/login',{headers:{origin},
      data:{username:'admin',password:photo.adminPassword}})).ok()).toBe(true);
    await page.goto(origin+'/photo/admin');
    const scenario = 'Портрет в студии';
    const prompt = '  Сохрани свет и выражение лица.  ';
    await page.getByLabel('Название сюжета').fill(scenario);
    await page.getByLabel('Промпт',{exact:true}).fill(prompt);
    const frame = sharp({create:{width:40,height:32,channels:3,background:'steelblue'}});
    await page.getByLabel('Тестовый JPEG',{exact:true}).setInputFiles({
      name:'frame.jpg',mimeType:'image/jpeg',buffer:await frame.clone().jpeg().toBuffer()
    });
    await expect(page.getByAltText('Тестовый JPEG')).toBeVisible();
    await page.getByLabel('Референс',{exact:true}).setInputFiles({
      name:'ref.png',mimeType:'image/png',buffer:await frame.png().toBuffer()
    });
    await expect(page.getByAltText('Референс')).toBeVisible();

    const model = page.getByRole('combobox',{name:/^Модель/});
    const ratio = page.getByRole('combobox',{name:/^Пропорции/});
    for (const id of ['gemini-2.5-flash-image','gemini-3-pro-image-preview','gpt-image-1.5']) {
      await model.selectOption(id);
      await expect(page.getByLabel('Промпт',{exact:true})).toHaveValue(prompt);
      await expect(page.getByAltText('Референс')).toBeVisible();
      if (id === 'gemini-2.5-flash-image') {
        await page.getByRole('combobox',{name:/^Операция/}).selectOption('style_transfer');
      }
      await ratio.selectOption('2:3');
      if (id === 'gemini-3-pro-image-preview') {
        await page.getByRole('combobox',{name:/Разрешение|Размер/}).selectOption('2K');
      }
      const saved = page.waitForResponse(r => /\/photo\/api\/admin\/slots(?:\/[^/]+)?$/.test(r.url()) &&
        ['POST','PUT'].includes(r.request().method()));
      await page.getByRole('button',{name:'Сохранить',exact:true}).click();
      const response = await saved;
      expect(response.ok()).toBe(true);
      const slot = await response.json();
      expect(slot).toMatchObject({model:id,prompt});
      if (id === 'gemini-2.5-flash-image') expect(slot.operation).toBe('style_transfer');
      const start = page.waitForResponse(r=>r.url().endsWith('/test-generations') && r.request().method()==='POST');
      await page.getByRole('button',{name:'Запустить платный тест'}).click();
      const session = await (await start).json();
      const result = page.getByAltText('Результат обработки');
      await expect(result).toHaveAttribute('src', new RegExp('/'+session.sessionId+'/image$'));
      const image = await admin.get(origin + await result.getAttribute('src'));
      expect(image.ok()).toBe(true);
      expect((await sharp(await image.body()).metadata()).format).toBe(id === 'gpt-image-1.5' ? 'png' : 'jpeg');
    }
  } finally {
    await photo.stop();
    await rm(dir,{recursive:true,force:true});
  }
});
