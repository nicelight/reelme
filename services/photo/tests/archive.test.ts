/** Photo event ownership is exercised with real SQLite/files and HTTP routes.
 * The controlled provider lets deletion race an already-dispatched download. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { setupPhoto } from '../src/server/setup.js';
import { createPhotoApp } from '../src/server/app.js';
import { openPhotoDatabase } from '../src/server/db.js';
import { photoDate } from '../src/server/sessions/store.js';
import type { QueueProvider } from '../src/server/providers/types.js';
import { videoDownload } from './video-download.js';

const events = '/photo/api/events';
const capture = '/photo/api/capture/sessions';
const slots = '/photo/api/admin/slots';
const clock = Date.UTC(2026,11,1,17,0); // December 2, midnight in Novosibirsk.
const date = photoDate(clock);

async function waitFor(check: () => boolean, message: string) {
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    if (check()) return;
    await delay(15);
  }
  assert.fail(message);
}

async function installation(t: test.TestContext, model = 'meta/muse-image/edit') {
  const dataDir = await mkdtemp(join(tmpdir(),'photo-archive-'));
  const config = {dataDir,origin:'https://photo.test',port:3100,host:'127.0.0.1'};
  const password = randomUUID();
  await setupPhoto(config,{adminPassword:password,operatorPassword:password});
  const db = openPhotoDatabase(dataDir);
  const jpeg = await sharp({create:{width:256,height:260,channels:3,background:'#835187'}}).jpeg().toBuffer();
  const png = await sharp(jpeg).negate().png().toBuffer();
  const material = randomUUID(), materialPath = join('media',material+'.jpeg'), slotId = randomUUID();
  await writeFile(join(dataDir,materialPath),jpeg);
  db.prepare("INSERT INTO slot_materials(id,path,mime,width,height) VALUES(?,?,'image/jpeg',256,260)").run(material,materialPath);
  const reference=randomUUID(), referencePath=join('media',reference+'.jpeg');
  await writeFile(join(dataDir,referencePath),jpeg);
  db.prepare("INSERT INTO slot_materials(id,path,mime,width,height) VALUES(?,?,'image/jpeg',256,260)").run(reference,referencePath);
  const configSlot = {description:'Дымчатый портрет',visible:true,mode:'PHOTO',model,
    operation:'image_edit',prompt:'Первый сюжет',parameters:{aspect_ratio:'auto'},coverId:material,referenceId:reference,testPhotoId:material};
  db.prepare('INSERT INTO slots(id,config) VALUES(?,?)').run(slotId,JSON.stringify(configSlot));
  let beforeDownload: () => Promise<void> = async () => {};
  let removeOutput: (url:string) => Promise<void> = async () => {};
  const provider: QueueProvider = {kind:'queue',outputMime:'image/png',async submit(){return randomUUID();},
    async poll(id){return 'https://v3.fal.media/files/' + id;},async download(){await beforeDownload();return png;}};
  const open = async () => {
    const server = await createPhotoApp(config,{now:()=>clock,worker:{intervalMs:10,providerFor:()=>provider},
      cleanup:{deleteOutput:(url:string) => removeOutput(url),intervalMs:60_000}});
    await server.ready();
    return server;
  };
  let app = await open();
  t.after(async () => { await app.close(); db.close(); await rm(dataDir,{recursive:true,force:true}); });
  const origin = config.origin;
  async function login(username: string) {
    const r = await app.inject({method:'POST',url:'/photo/api/auth/login',headers:{origin},payload:{username,password}});
    assert.equal(r.statusCode,200);
    return {origin,cookie:r.cookies[0].name+'='+r.cookies[0].value};
  }
  const admin = await login('admin'), staff = await login('operator');
  const installation = {authorization:'Bearer '+(await readFile(join(dataDir,'installation-key.txt'),'utf8')).trim()};
  const get = (url:string,headers:Record<string,string> = staff) => app.inject({url,headers});
  const post = (url:string,headers:Record<string,string>,payload?:object) => app.inject({method:'POST',url,headers,payload});
  const remove = (key:string,headers:Record<string,string> = admin) => app.inject({method:'DELETE',url:events+'/'+key,headers});
  async function shoot(name: string) {
    const started = await post(capture,installation,{startRequestId:randomUUID(),slotId,
      eventSetup:{action:'save',name,location:'Омск',participantRange:'0–50'}});
    assert.equal(started.statusCode,201,started.body);
    const {sessionId:id,number} = started.json() as {sessionId:string;number:number};
    const form = new FormData();
    form.set('file',new Blob([new Uint8Array(jpeg)],{type:'image/jpeg'}),'guest.jpg');
    const body = new Response(form);
    const r = await app.inject({method:'PUT',url:capture+'/'+id+'/photos/0',headers:{...installation,'content-type':body.headers.get('content-type')!},payload:Buffer.from(await body.arrayBuffer())});
    assert.equal(r.statusCode,200,r.body);
    assert.equal((await post(capture+'/'+id+'/finalize',installation)).statusCode,200);
    return {id,number};
  }
  async function ready(id: string) {
    await waitFor(()=>db.prepare('SELECT state FROM sessions WHERE id=?').pluck().get(id)==='ready','session ready');
  }
  function delivery(id: string) {
    const row=db.prepare('SELECT receive_token,download_token FROM session_delivery WHERE session_id=?').get(id) as {receive_token:string;download_token:string};
    return {receive:'/photo/api/receive/'+row.receive_token,download:'/photo/download/'+row.download_token};
  }
  return {dataDir,db,material,materialPath,reference,referencePath,slotId,configSlot,png,jpeg,staff,admin,shoot,ready,delivery,remove,get,post,
    changeSlot:(description:string,referenceId:string|null = reference) => app.inject({method:'PUT',url:slots+'/'+slotId,headers:admin,payload:{...configSlot,description,referenceId}}),
    blockDownload:(fn:typeof beforeDownload) => {beforeDownload=fn;},
    onDelete:(fn:typeof removeOutput) => {removeOutput=fn;},
    async restart() {await app.close();app=await open();},
  };
}

test('closed events on the same date retain their snapshots, byte totals and staff-only media; deletion is isolated', async t => {
  const f=await installation(t);
  assert.equal((await f.get(events,{})).statusCode,401);
  assert.equal((await f.get(events+'/current')).json().event,null);
  const one=await f.shoot('Утро');
  await f.ready(one.id);
  const checkVideoDownload=await videoDownload(t,date,one.number);
  const first=f.delivery(one.id);
  const tested=await f.post(slots+'/'+f.slotId+'/test-generations',f.admin,{startRequestId:randomUUID()});
  assert.equal(tested.statusCode,201);
  const testId=tested.json().sessionId;
  await f.ready(testId);
  const current=(await f.get(events+'/current')).json().event;
  assert.equal(current.key,date);
  assert.equal(current.name,'Утро');
  assert.equal((await f.remove(date)).statusCode,409);
  assert.equal((await f.post(events+'/'+date+'/finish',{...f.staff,origin:'https://other.test'})).statusCode,403);
  assert.equal((await f.post(events+'/'+date+'/finish',f.staff)).statusCode,204);
  assert.equal((await f.changeSlot('Солнечный портрет')).statusCode,200);
  const two=await f.shoot('Вечер');
  await f.ready(two.id);
  const second=f.delivery(two.id);
  assert.equal((await f.changeSlot('Третий вариант',null)).statusCode,200); // Only snapshots still use this reference.
  assert.equal(two.number,one.number+2);
  const key2=date+'~2';
  assert.equal((await f.get(events+'/current')).json().event.key,key2);
  assert.equal((await f.post(events+'/'+key2+'/finish',f.staff)).statusCode,204);
  const list=(await f.get(events)).json().events;
  assert.deepEqual(list.map((item:{key:string})=>item.key),[key2,date]);
  const firstEvent=(await f.get(events+'/'+date)).json();
  assert.equal(firstEvent.photoBytes,2*f.png.length);
  assert.equal(firstEvent.sessionCount,2);
  const guest=firstEvent.sessions.find((s:{id:string})=>s.id===one.id);
  const manual=firstEvent.sessions.find((s:{id:string})=>s.id===testId);
  assert.equal(guest.description,'Дымчатый портрет');
  assert.equal(guest.test,false);
  assert.equal(manual.test,true);
  assert.equal(guest.resultBytes,f.png.length);
  assert.equal(manual.result.mime,'image/png');
  assert.deepEqual((await f.get(manual.result.url)).rawPayload,f.png);
  assert.equal((await f.get(guest.thumbnailUrl)).headers['content-type'],'image/jpeg');
  assert.equal((await f.get(guest.result.url,{})).statusCode,401);
  assert.equal((await f.get(events+'/'+key2+'/'+one.id+'/image')).statusCode,404);
  const secondEvent=(await f.get(events+'/'+key2)).json();
  assert.equal(secondEvent.sessions[0].description,'Солнечный портрет');
  assert.equal(secondEvent.photoBytes,f.png.length);
  assert.deepEqual((await f.get(secondEvent.sessions[0].result.url)).rawPayload,f.png);
  assert.equal((await f.remove(date,f.staff)).statusCode,403);
  assert.equal((await f.remove(date,{...f.admin,origin:'https://other.test'})).statusCode,403);
  const orphan=join(f.dataDir,'media','captures',one.id,'orphan-retake.jpg');
  await writeFile(orphan,f.jpeg);
  assert.equal((await f.remove(date)).statusCode,204);
  assert.equal((await f.get(guest.result.url)).statusCode,404);
  assert.equal((await f.get(first.receive,{})).statusCode,404);
  assert.equal((await f.get(first.download,{})).statusCode,404);
  assert.equal(existsSync(orphan),false);
  for (const id of [one.id,testId]) assert.equal(existsSync(join(f.dataDir,'media','results',id)),false);
  assert.equal((await f.get(second.receive,{})).statusCode,200);
  assert.deepEqual((await f.get(second.download,{})).rawPayload,f.png);
  assert.deepEqual(await readFile(join(f.dataDir,f.materialPath)),f.jpeg);
  assert.equal(f.db.prepare('SELECT id FROM slot_materials WHERE id=?').pluck().get(f.material),f.material);
  assert.deepEqual(await readFile(join(f.dataDir,f.referencePath)),f.jpeg);
  assert.equal(f.db.prepare('SELECT id FROM slot_materials WHERE id=?').pluck().get(f.reference),f.reference);
  assert.deepEqual(f.db.pragma('foreign_key_check'),[]);
  await checkVideoDownload();
});

test('a provider returning after deletion cannot recreate a result or publish personal tokens', async t => {
  const f=await installation(t);
  let downloading=false, removing=false;
  const finish=Promise.withResolvers<void>();
  const resumeCleanup=Promise.withResolvers<void>();
  f.blockDownload(async () => {downloading=true;await finish.promise;});
  f.onDelete(async url => {assert.match(url,/^https:\/\/v3\.fal\.media\/files\//);removing=true;await resumeCleanup.promise;});
  try {
    const shot=await f.shoot('Запоздалая обработка');
    await waitFor(()=>downloading,'download dispatched');
    const token=f.db.prepare('SELECT input_token FROM jobs WHERE session_id=?').pluck().get(shot.id);
    const source='/photo/provider-media/'+token;
    assert.deepEqual((await f.get(source,{})).rawPayload,f.jpeg);
    assert.equal((await f.post(events+'/'+date+'/finish',f.staff)).statusCode,204);
    const request=f.remove(date).then(response=>response.statusCode);
    await waitFor(()=>removing,'cleanup started');
    assert.equal((await f.get(events+'/'+date)).statusCode,404);
    assert.equal(f.db.prepare('SELECT deleting FROM events WHERE key=?').pluck().get(date),1);
    assert.equal((await f.get(source,{})).statusCode,404);
    resumeCleanup.resolve();
    assert.equal(await request,204);
    finish.resolve();
    await f.restart(); // Closing joins the outstanding worker pass.
    assert.equal(f.db.prepare('SELECT id FROM sessions WHERE id=?').get(shot.id),undefined);
    assert.equal(f.db.prepare('SELECT session_id FROM session_delivery WHERE session_id=?').get(shot.id),undefined);
    assert.equal(existsSync(join(f.dataDir,'media','results',shot.id)),false);
  } finally {finish.resolve();resumeCleanup.resolve();}
});

test('startup resumes a prior tombstone and expires day fifteen at local midnight', async t => {
  const f=await installation(t);
  const todayKey=photoDate(clock);
  assert.equal(todayKey,'2026-12-02');
  const expired=photoDate(clock-15*86400_000), keep=photoDate(clock-14*86400_000);
  const marked=photoDate(clock-86400_000);
  for (const key of [expired,keep,marked]) {
    f.db.prepare('INSERT INTO events(key,date,event_no,name,closed_at,deleting) VALUES(?,?,1,?,?,?)')
      .run(key,key,'Архив '+key,clock-1000,key===marked?1:0);
    const id=randomUUID();
    f.db.prepare(`INSERT INTO sessions(id,start_request_id,event_key,date,number,slot_id,kind,snapshot,state,created_at)
      VALUES(?,?,?,?,1,?,'guest','{}','capturing',?)`).run(id,randomUUID(),key,key,f.slotId,clock-2000);
    const path=join(f.dataDir,'media','captures',id);
    await mkdir(path,{recursive:true});await writeFile(join(path,'unfinished.jpg'),f.jpeg);
  }
  const receipts=f.db.prepare('SELECT id,event_key FROM sessions').all() as {id:string;event_key:string}[];
  await f.restart();
  await waitFor(()=>!f.db.prepare('SELECT 1 FROM events WHERE key IN (?,?)').get(expired,marked),'retention and tombstone recovery');
  assert.equal((await f.get(events+'/'+expired)).statusCode,404);
  assert.equal((await f.get(events+'/'+marked)).statusCode,404);
  assert.equal((await f.get(events+'/'+keep)).statusCode,200);
  for (const receipt of receipts) {
    assert.equal(existsSync(join(f.dataDir,'media','captures',receipt.id,'unfinished.jpg')),receipt.event_key===keep);
  }
});

test('Grok and FLUX cleanup discards only the fal output belonging to the removed session', async t => {
  for (const model of ['xai/grok-imagine-image/v2.0/edit','blackforestlabs/flux-3/edit-image']) {
    await t.test(model, async t => {
      const f=await installation(t,model),removed:string[]=[];
      f.onDelete(async url=>{removed.push(url);});
      const guest=await f.shoot('Гости');
      await f.ready(guest.id);
      const output=f.db.prepare('SELECT result_url FROM jobs WHERE session_id=?').pluck().get(guest.id);
      assert.equal((await f.post(events+'/'+date+'/finish',f.staff)).statusCode,204);
      assert.equal((await f.remove(date)).statusCode,204);
      assert.deepEqual(removed,[output]);
    });
  }
});
