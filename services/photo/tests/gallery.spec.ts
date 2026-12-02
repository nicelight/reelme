/** Use independent staff and mobile guest browser contexts; exercise real
 * gallery capabilities, archive controls and the saved photo download. */
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { captureGuests } from './guest-fixture.js';
import { photoProcess } from './photo-process.js';

test('администратор делится закрытой галереей одного события, гость получает снимок по сюжету до отзыва или истечения срока', async ({page,browser}) => {
  test.setTimeout(60_000);
  const dataDir=await mkdtemp(join(tmpdir(),'photo-gallery-'));
  const clockFile=join(dataDir,'test-now'), now=Date.now();
  await writeFile(clockFile,String(now));
  const photo=await photoProcess(dataDir,true), {origin}=photo;
  const mobile=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const guest=await mobile.newPage();
  const admin=page.request, api=origin+'/photo/api', headers={origin};
  try {
    const frame = (color:string) => sharp({create:{width:41,height:35,channels:3,background:color}}).jpeg().toBuffer();
    const blue=await frame('navy'), gold=await frame('gold');
    const ids=await captureGuests(admin,photo,dataDir,[blue,gold]);
    const [slot]=(await (await admin.get(api+'/admin/slots')).json()).slots;
    const {id,...config}=slot;
    const changed=await admin.put(api+'/admin/slots/'+id,{headers,data:{
      ...config,description:'Изменённое название',testPhotoId:slot.coverId,
    }});
    expect(changed.ok()).toBe(true);
    const create=await admin.post(api+'/admin/slots',{headers,data:{...config,description:'Портрет в движении'}});
    expect(create.status()).toBe(201);
    const other=(await create.json()).id;
    const install={Authorization:'Bearer '+(await readFile(join(dataDir,'installation-key.txt'),'utf8')).trim()};
    const session=await admin.post(api+'/capture/sessions',{headers:install,data:{startRequestId:randomUUID(),slotId:other}});
    expect(session.status()).toBe(201);
    const base=api+'/capture/sessions/'+(await session.json()).sessionId;
    expect((await admin.put(base+'/photos/0',{headers:install,multipart:{file:{name:'guest.jpg', mimeType:'image/jpeg',buffer:blue}}})).ok()).toBe(true);
    expect((await admin.post(base+'/finalize',{headers:install})).ok()).toBe(true);
    const trial=await admin.post(api+'/admin/slots/'+id+'/test-generations',{headers,data:{startRequestId:randomUUID()}});
    expect(trial.status()).toBe(201);
    const trialId=(await trial.json()).sessionId;
    await expect.poll(async ()=>(await (await admin.get(api+'/admin/slots/'+id+'/sessions/'+trialId)).json()).state).toBe('ready');
    const expected=await readFile(join(dataDir,'media','results',ids[0],'result'));
    expect((await admin.post(api+'/display/'+ids[0]+'/hide',{headers})).status()).toBe(204);

    await page.context().grantPermissions(['clipboard-read','clipboard-write'],{origin});
    await page.goto(origin+'/photo/operator');
    await page.getByRole('link',{name:/Session_1/}).click();
    const opening=page.getByRole('button',{name:'Открыть галерею на 15 минут'});
    const active=page.getByRole('link',{name:'Открыть галерею',exact:true});
    await opening.click();
    const initial=(await active.getAttribute('href'))!;
    await page.getByRole('button',{name:'Скопировать ссылку'}).click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe(initial);
    await page.getByRole('button',{name:'Завершить мероприятие'}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Завершить',exact:true}).click();
    await expect(page.getByText(/Завершено/)).toBeVisible();
    await page.reload();
    await expect(active).toHaveAttribute('href',initial);
    await expect(page.locator('time')).toHaveAttribute('datetime',new Date(now+15*60_000).toISOString());

    await guest.goto(initial);
    await expect(guest.getByRole('heading',{name:'Session_1',exact:true})).toBeVisible();
    await expect(guest.getByRole('heading',{name:'Два портрета',exact:true})).toBeVisible();
    await expect(guest.getByRole('heading',{name:'Портрет в движении',exact:true})).toBeVisible();
    await expect(guest.getByText('Изменённое название')).toHaveCount(0);
    await expect(guest.getByRole('link',{name:/^Открыть фото №/})).toHaveCount(3);
    const group = guest.locator('section').filter({has:guest.getByRole('heading',{name:'Два портрета',exact:true})});
    await expect(group.getByRole('link',{name:/^Открыть фото №/})).toHaveCount(2);
    const first=guest.getByRole('link',{name:'Открыть фото № 1',exact:true});
    await expect(first).toBeVisible();
    const thumb=first.getByRole('img');
    await expect.poll(()=>thumb.evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBeGreaterThan(0);
    const imageUrl=new URL((await first.getAttribute('href'))!,initial).href;
    const thumbUrl=new URL((await thumb.getAttribute('src'))!,initial).href;
    const save=guest.getByRole('link',{name:'Скачать фото № 1',exact:true});
    const downloadUrl=new URL((await save.getAttribute('href'))!,initial).href;
    const popupPromise=guest.waitForEvent('popup');
    await first.click();
    const full=await popupPromise;
    await expect(full).toHaveURL(imageUrl);
    await expect.poll(()=>full.locator('img').evaluate((el:HTMLImageElement)=>el.naturalWidth)).toBe(41);
    await full.close();
    const downloaded=guest.waitForEvent('download');
    await save.click();
    const file=await downloaded;
    expect(file.suggestedFilename()).toBe('reelme-1.png');
    expect(await readFile((await file.path())!)).toEqual(expected);

    const revoke=page.getByRole('button',{name:'Отозвать ссылку'});
    await revoke.click();
    await expect(opening).toBeVisible();
    for (const url of [initial,imageUrl,thumbUrl,downloadUrl]) expect((await mobile.request.get(url)).status()).toBe(404);
    await guest.reload();
    await expect(guest.getByRole('link',{name:/Скачать фото/})).toHaveCount(0);

    await opening.click();
    const renewed=(await active.getAttribute('href'))!;
    expect(renewed).not.toBe(initial);
    await guest.goto(renewed);
    const renewedImage=new URL((await first.getAttribute('href'))!,renewed).href;
    await writeFile(clockFile,String(now+15*60_000));
    expect((await mobile.request.get(renewedImage)).status()).toBe(404);
    expect((await guest.reload())!.status()).toBe(404);
    await page.reload();
    await opening.click();
    const finalLink=(await active.getAttribute('href'))!;
    expect(finalLink).not.toBe(renewed);
    await guest.goto(finalLink);
    const lastDownload=new URL((await save.getAttribute('href'))!,finalLink).href;
    await page.getByRole('button',{name:'Удалить мероприятие',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Удалить',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Фотомероприятия'})).toBeVisible();
    expect((await mobile.request.get(lastDownload)).status()).toBe(404);
    expect((await mobile.request.get(finalLink)).status()).toBe(404);
  } finally {await mobile.close();await photo.stop();await rm(dataDir,{recursive:true,force:true});}
});
