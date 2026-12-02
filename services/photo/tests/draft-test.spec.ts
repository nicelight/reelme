/** A paid draft can be in flight while the published slot serves a guest.
 * Lose the first acknowledgement and edit the UI again before retrying. */
import { expect, test } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { photoProcess } from './photo-process.js';

const sha = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');

test('черновик использует выбранные при запуске файлы и текст, гость снимается по опубликованной версии', async ({page})=>{
  const dir = await mkdtemp(join(tmpdir(),'photo-draft-'));
  const photo=await photoProcess(dir,true),{origin}=photo,headers={origin},admin=page.request,api=origin+'/photo/api';
  const db=new Database(join(dir,'photo.sqlite'),{readonly:true});
  try {
    const hold=join(dir,'hold-poll');await writeFile(hold,'wait');
    expect((await admin.post(api+'/auth/login',{headers,data:{username:'admin',password:photo.adminPassword}})).ok()).toBe(true);
    const jpg=(color:string)=>sharp({create:{width:40,height:56,channels:3,background:color}}).jpeg().toBuffer();
    const [oldJpeg,testJpeg,reference,laterJpeg,laterRef,guestJpeg]=await Promise.all(
      ['navy','magenta','coral','olive','lime','gold'].map(jpg)
    );
    const uploaded=await admin.post(api+'/admin/slot-media',{headers,multipart:{file:{name:'saved.jpg',mimeType:'image/jpeg',buffer:oldJpeg}}});
    expect(uploaded.status()).toBe(201);
    const savedId=(await uploaded.json()).id;
    const saved={description:'Портрет из каталога',visible:true,mode:'PHOTO',model:'meta/muse-image/edit',operation:'image_edit',
      parameters:{aspect_ratio:'auto'},prompt:'Портрет в синем',testPhotoId:savedId,referenceId:savedId,coverId:savedId};
    const created=await admin.post(api+'/admin/slots',{headers,data:saved});
    expect(created.status()).toBe(201);
    const slotId=(await created.json()).id,base=api+'/admin/slots/'+slotId;
    await page.goto(origin+'/photo/admin');
    await page.getByRole('button',{name:new RegExp(saved.description)}).click();
    async function attach(label:string,bytes:Buffer) {
      const done=page.waitForResponse(r=>r.url()===api+'/admin/slot-media' && r.request().method()==='POST');
      await page.getByLabel(label,{exact:true}).setInputFiles({name:'portrait.jpg',mimeType:'image/jpeg',buffer:bytes});
      const receipt=await done;expect(receipt.status()).toBe(201);
      const id=(await receipt.json()).id as string;
      await expect(page.getByAltText(label,{exact:true})).toHaveAttribute('src',new RegExp(id+'$'));
      return id;
    }
    const firstTitle='Портрет для пробы',firstPrompt='  Сохрани линии света.  ';
    const title=page.getByLabel('Название сюжета',{exact:true}),prompt=page.getByLabel('Промпт',{exact:true});
    await title.fill(firstTitle);await prompt.fill(firstPrompt);
    const testPhotoId=await attach('Тестовый JPEG',testJpeg),referenceId=await attach('Референс',reference);
    expect(db.prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0);
    let firstBody:object|undefined,testSession:string|undefined;
    await page.route('**/test-generations',async route=>{
      firstBody=route.request().postDataJSON();
      const response=await route.fetch();expect(response.status()).toBe(201);
      testSession=(await response.json()).sessionId;
      await route.abort('connectionreset');
    },{times:1});
    await page.getByRole('button',{name:'Запустить платный тест черновика'}).click();
    const retry=page.getByRole('button',{name:'Повторить запрос'});
    await expect(retry).toBeVisible();
    expect(firstBody).toMatchObject({draft:{...saved,description:firstTitle,prompt:firstPrompt,testPhotoId,referenceId}});
    const nextTitle='Ещё одна версия',nextPrompt='Новый свет после запуска';
    await title.fill(nextTitle);await prompt.fill(nextPrompt);
    await attach('Тестовый JPEG',laterJpeg);await attach('Референс',laterRef);
    expect(await (await admin.get(base)).json()).toMatchObject(saved);

    const install={Authorization:'Bearer '+(await readFile(join(dir,'installation-key.txt'),'utf8')).trim()};
    const catalog=await admin.get(api+'/catalog/'+slotId,{headers:install});
    expect((await catalog.json()).description).toBe(saved.description);
    const guestStart=await admin.post(api+'/capture/sessions',{headers:install,data:{slotId,startRequestId:randomUUID(),eventSetup:{action:'skip'}}});
    expect(guestStart.status()).toBe(201);
    const guestId=(await guestStart.json()).sessionId;
    const guestPath=api+'/capture/sessions/'+guestId;
    expect((await admin.put(guestPath+'/photos/0',{headers:install,multipart:{file:{buffer:guestJpeg,mimeType:'image/jpeg',name:'guest.jpg'}}})).ok()).toBe(true);
    expect((await admin.post(guestPath+'/finalize',{headers:install})).ok()).toBe(true);

    const replay=page.waitForResponse(r=>r.url()===base+'/test-generations' && r.request().method()==='POST');
    await retry.click();
    const reply=await replay;
    expect(reply.status()).toBe(200);
    expect(reply.request().postDataJSON()).toEqual(firstBody);
    expect((await reply.json()).sessionId).toBe(testSession);
    await rm(hold);
    await expect(page.getByAltText('Результат обработки')).toHaveAttribute('src',new RegExp('/'+testSession+'/image$'));
    await expect(title).toHaveValue(nextTitle);await expect(prompt).toHaveValue(nextPrompt);
    await expect.poll(async()=>(await (await admin.get(guestPath,{headers:install})).json()).state).toBe('ready');
    const calls=(await readFile(join(dir,'mock-muse.ndjson'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(calls.map(c=>[c.prompt,c.image,c.reference])).toEqual([
      [firstPrompt,sha(testJpeg),sha(reference)],[saved.prompt,sha(guestJpeg),sha(oldJpeg)],
    ]);
    expect(db.prepare("SELECT count(*) FROM sessions WHERE kind='manual_test'").pluck().get()).toBe(1);
    expect(db.prepare('SELECT attempts FROM jobs WHERE session_id=?').pluck().get(testSession)).toBe(1);
    expect(await (await admin.get(base)).json()).toMatchObject(saved);
  } finally {db.close();await photo.stop();await rm(dir,{recursive:true,force:true});}
});
