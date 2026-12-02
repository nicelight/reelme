/** The actual editor, SQLite worker and fal adapter run against a recorded HTTP
 * transport. Queue URLs never leave the local test process. */
import { expect, test } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { photoProcess } from './photo-process.js';

const grok='xai/grok-imagine-image/v2.0/edit', flux='blackforestlabs/flux-3/edit-image', muse='meta/muse-image/edit';
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
test('фоторедактор запускает Grok и FLUX с их параметрами, очередь продолжает работу по сохранённой квитанции', async ({page}) => {
  test.setTimeout(60_000);
  const dir=await mkdtemp(join(tmpdir(),'photo-fal-'));
  const photo=await photoProcess(dir,true),{origin}=photo;
  const headers={origin};
  const db=new Database(join(dir,'photo.sqlite'),{readonly:true});
  try {
    const admin=page.request, list=origin+'/photo/api/admin/slots';
    expect((await admin.post(origin+'/photo/api/auth/login',{headers,data:{username:'admin',password:photo.adminPassword}})).ok()).toBe(true);
    const jpeg=await sharp({create:{width:256,height:256,channels:3,background:'purple'}}).jpeg().toBuffer();
    const ref=await sharp({create:{width:256,height:256,channels:3,background:'coral'}}).png().toBuffer();
    await page.goto(origin+'/photo/admin');
    const model=page.getByRole('combobox',{name:/^Модель/}), ratio=page.getByRole('combobox',{name:/^Пропорции/});
    await page.getByLabel('Название сюжета').fill('Тест фактуры');
    const prompt='  Сохрани отражения  ';
    await page.getByLabel('Промпт',{exact:true}).fill(prompt);
    await model.selectOption(grok);
    await ratio.selectOption('19.5:9');
    await model.selectOption(flux);
    await expect(ratio).toHaveValue('auto');
    await expect(ratio.getByRole('option',{name:'19.5:9'})).toHaveCount(0);
    await model.selectOption(grok);
    await page.getByLabel('Тестовый JPEG',{exact:true}).setInputFiles({name:'guest.jpg',mimeType:'image/jpeg',buffer:jpeg});
    await expect(page.getByAltText('Тестовый JPEG')).toBeVisible();
    await page.getByLabel('Референс',{exact:true}).setInputFiles({name:'ref.png',mimeType:'image/png',buffer:ref});
    await expect(page.getByAltText('Референс')).toBeVisible();
    async function save(method: string) {
      const done=page.waitForResponse(r=>r.url().startsWith(list) && r.request().method()===method);
      await page.getByRole('button',{name:'Сохранить',exact:true}).click();
      const result=await done;
      expect(result.ok()).toBe(true);
      return result.json();
    }
    const saved=await save('POST');
    const base=list+'/'+saved.id;
    async function startViaEditor() {
      const started=page.waitForResponse(r=>r.url()===base+'/test-generations' && r.request().method()==='POST');
      await page.getByRole('button',{name:'Запустить платный тест'}).click();
      const response=await started;
      expect(response.status()).toBe(201);
      return (await response.json()).sessionId as string;
    }
    async function inspectReady(id:string) {
      const image=page.getByAltText('Результат обработки');
      await expect(image).toHaveAttribute('src',new RegExp('/'+id+'/image$'));
      const raw=await admin.get(base+'/results/'+id+'/image');
      expect(raw.headers()['content-type']).toBe('image/png');
      expect(await sharp(await raw.body()).metadata()).toMatchObject({format:'png',width:41,height:53});
    }
    const hold=join(dir,'hold-poll');
    await writeFile(hold,'wait');
    const first=await startViaEditor();
    await expect.poll(()=>db.prepare('SELECT request_id FROM jobs WHERE session_id=?').pluck().get(first)).toBe(hash(jpeg));
    const receipt='https://queue.fal.run/'+grok+'/requests/'+hash(jpeg);
    expect(db.prepare('SELECT status_url,response_url FROM jobs WHERE session_id=?').get(first)).toEqual({
      status_url:receipt+'/status',response_url:receipt,
    });
    await photo.stop(); await rm(hold); await photo.start();
    await page.reload();
    await page.getByRole('button',{name:/Тест фактуры/}).click();
    await inspectReady(first);
    await model.selectOption(flux);
    expect((await save('PUT')).model).toBe(flux);
    const second=await startViaEditor();
    await inspectReady(second);
    const calls=(await readFile(join(dir,'mock-muse.ndjson'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(calls.map(c=>c.model)).toEqual([grok,flux]);
    for (const call of calls) {
      expect([call.image,call.reference]).toEqual([hash(jpeg),hash(ref)]);
      expect(call.payload).toEqual({prompt,aspect_ratio:'auto',image_urls:[call.inputUrl,call.referenceUrl],output_format:'png',resolution:'1k',
        ...(call.model===grok?{quality:'medium',num_images:1}:{enable_prompt_expansion:false})});
    }
    const polls=(await readFile(join(dir,'mock-fal-polls.ndjson'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    expect(polls).toContain(receipt+'/status');
    expect(polls).toContain(receipt);
    // Old Muse rows hold only the provider ID. Reopen the process during observation.
    await model.selectOption(muse);await save('PUT');await writeFile(hold,'wait');
    const legacy=await startViaEditor();
    await expect.poll(()=>db.prepare('SELECT request_id FROM jobs WHERE session_id=?').pluck().get(legacy)).toBe(hash(jpeg));
    expect(db.prepare('SELECT status_url,response_url FROM jobs WHERE session_id=?').get(legacy)).toEqual({status_url:null,response_url:null});
    await photo.stop();await rm(hold);await photo.start();await page.reload();
    await page.getByRole('button',{name:/Тест фактуры/}).click();
    await inspectReady(legacy);
    const oldRoot='https://queue.fal.run/meta/muse-image/requests/'+hash(jpeg);
    const resumed=await readFile(join(dir,'mock-fal-polls.ndjson'),'utf8');
    expect(resumed).toContain(JSON.stringify(oldRoot+'/status'));
    expect(resumed).toContain(JSON.stringify(oldRoot));
    const count=(await readFile(join(dir,'mock-muse.ndjson'),'utf8')).trim().split('\n').length;
    expect(count).toBe(3);
    for (const [target,broken] of [[grok,'empty-images'],[flux,'corrupt-image']]) {
      await model.selectOption(target);await save('PUT');
      await writeFile(join(dir,broken),'fail');
      const start=await admin.post(base+'/test-generations',{headers,data:{startRequestId:randomUUID()}});
      expect(start.status()).toBe(201);
      const id=(await start.json()).sessionId;
      await expect.poll(async ()=>(await (await admin.get(base+'/sessions/'+id)).json()).state).toBe('failed');
      const status=await (await admin.get(base+'/sessions/'+id)).json();
      expect(status).toMatchObject({result:null,errorCode:'INVALID_RESULT'});
      expect((await admin.get(base+'/results/'+id+'/image')).status()).toBe(404);
      await rm(join(dir,broken));
    }
  } finally {db.close();await photo.stop();await rm(dir,{recursive:true,force:true});}
});
