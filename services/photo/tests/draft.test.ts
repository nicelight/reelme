import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import {openPhotoDatabase} from '../src/server/db.js';
import {setupPhoto} from '../src/server/setup.js';
import {createPhotoApp} from '../src/server/app.js';
import {MUSE_MODEL} from '../src/shared/models.js';
import type {ProviderInput} from '../src/server/providers/types.js';

test('manual draft tests bind immutable editor materials without altering the published slot',async () => {
  const dataDir = await mkdtemp(join(tmpdir(),'photo-slot-draft-'));
  const config = {dataDir,origin:'http://localhost:3100',host:'127.0.0.1',port:3100};
  const password = randomUUID();
  await setupPhoto(config,{adminPassword:password,operatorPassword:randomUUID()});
  const db = openPhotoDatabase(dataDir);
  const jpeg = await sharp({create:{width:16,height:20,channels:3,background:'red'}}).jpeg().toBuffer();
  const png = await sharp(jpeg).png().toBuffer();
  const calls: ProviderInput[] = [];
  const app = await createPhotoApp(config,{worker:{intervalMs:10,providerFor:()=>({
    kind:'direct',async generate(input) {calls.push(input); return png;}
  })}});
  try {
    async function media(bytes: Buffer,extension: string) {
      const id = randomUUID(), path = join('media',id+'.'+extension);
      await writeFile(join(dataDir,path),bytes);
      db.prepare('INSERT INTO slot_materials(id,path,mime,width,height) VALUES(?,?,?,16,20)').run(id,path,'image/'+extension);
      return id;
    }
    const original = await media(jpeg,'jpeg');
    const candidate = await media(jpeg,'jpeg');
    const reference = await media(png,'png');
    const slot = {description:'Гостевой сюжет', visible:true, mode:'PHOTO', model:MUSE_MODEL, operation:'image_edit',
      prompt:'Опубликованный промпт',parameters:{aspect_ratio:'auto'},coverId:original,referenceId:null,testPhotoId:original};
    const login = await app.inject({method:'POST',url:'/photo/api/auth/login',headers:{origin:config.origin},
      payload:{username:'admin',password}});
    const admin = {origin:config.origin,cookie:login.cookies[0].name+'='+login.cookies[0].value};
    const installation = {authorization:'Bearer '+(await readFile(join(dataDir,'installation-key.txt'),'utf8')).trim()};
    const post = (url: string,payload: object,headers: Record<string,string>=admin) =>
      app.inject({method:'POST',url,payload,headers});
    const id = (await post('/photo/api/admin/slots',slot)).json().id;
    const base = '/photo/api/admin/slots/'+id;
    const start = (payload: object) => post(base+'/test-generations',payload);
    const draft = {...slot,prompt:'  Тест черновика. ',referenceId:reference,testPhotoId:candidate};
    for (const invalid of [null,{}, {...draft,testPhotoId:reference}, {...draft,referenceId:randomUUID()}]) {
      assert.equal((await start({startRequestId:randomUUID(),draft:invalid})).statusCode,400);
    }
    assert.equal(db.prepare('SELECT count(*) FROM sessions').pluck().get(),0);
    assert.equal(calls.length,0);
    const key = randomUUID();
    const initial = await start({startRequestId:key,draft});
    assert.equal(initial.statusCode,201,initial.body);
    const sessionId = initial.json().sessionId;
    const deadline = Date.now()+5000;
    while (db.prepare('SELECT state FROM sessions WHERE id=?').pluck().get(sessionId)!=='ready') {
      assert.ok(Date.now()<deadline,'draft generation should complete'); await delay(15);
    }
    for (const later of [null,{...draft,prompt:'Поздняя правка'}]) {
      const replay = await start({startRequestId:key,draft:later});
      assert.equal(replay.statusCode,200);
      assert.equal(replay.json().sessionId,sessionId);
    }
    assert.equal(calls.length,1);
    assert.equal(calls[0].slot.prompt,draft.prompt);
    assert.equal(calls[0].slot.testPhotoId,candidate);
    assert.equal(calls[0].slot.referenceId,reference);
    assert.deepEqual((await app.inject({url:base,headers:admin})).json(),{...slot,id});
    assert.equal((await post('/photo/api/capture/sessions',{slotId:id,startRequestId:randomUUID(),draft},installation)).statusCode,400);
    const guest = await post('/photo/api/capture/sessions',{slotId:id,startRequestId:randomUUID()},installation);
    assert.equal(guest.statusCode,201);
    const guestSnapshot = db.prepare('SELECT snapshot FROM sessions WHERE id=?').pluck().get(guest.json().sessionId) as string;
    assert.equal(JSON.parse(guestSnapshot).prompt,slot.prompt);
    assert.equal((await start({startRequestId:randomUUID()})).statusCode,201);
    const latest = db.prepare("SELECT snapshot FROM sessions WHERE kind='manual_test' ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
    assert.equal(JSON.parse(latest).prompt,slot.prompt);
    assert.deepEqual(db.pragma('foreign_key_check'),[]);
  } finally {await app.close();db.close();await rm(dataDir,{recursive:true,force:true});}
});
