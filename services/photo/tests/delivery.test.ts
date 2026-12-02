/** A crash can leave a complete result and an obsolete QR on disk. Restart must
 * publish a matching token, without calling the paid provider again. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import sharp from 'sharp';
import { openPhotoDatabase } from '../src/server/db.js';
import { setupPhoto } from '../src/server/setup.js';
import { createPhotoApp } from '../src/server/app.js';
import { photoDate } from '../src/server/sessions/store.js';

test('restores guest publication from disk and keeps personal delivery after a staff hide', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-ready-'));
  const config = { dataDir: dir, origin: 'https://photo.example', port: 3100, host: '127.0.0.1' };
  const password = randomUUID();
  let app: Awaited<ReturnType<typeof createPhotoApp>> | undefined;
  const image = sharp({create:{width:64,height:78,channels:3,background:'coral'}});
  const raw = await image.clone().jpeg().toBuffer();
  const result = await image.clone().negate().png().toBuffer();
  const id = randomUUID(), slot = randomUUID(), input = randomUUID();
  const date = photoDate(), resultDir = join(dir, 'media', 'results', id);
  let providerCalls = 0;
  const options = {worker:{intervalMs:10, providerFor:() => {providerCalls++; throw Error('unexpected generation');}}};
  try {
    await setupPhoto(config,{adminPassword:password,operatorPassword:password});
    const db = openPhotoDatabase(dir);
    try {
      const source = join('media','captures',id,'guest.jpeg');
      await mkdir(join(dir,'media','captures',id),{recursive:true});
      await writeFile(join(dir,source),raw);
      await mkdir(resultDir,{recursive:true});
      await writeFile(join(resultDir,'result'),result);
      await writeFile(join(resultDir,'qr.png'), await QRCode.toBuffer(config.origin+'/photo/receive/old-unpublished-token'));
      const snapshot = JSON.stringify({description:'Портрет',model:'meta/muse-image/edit'});
      db.prepare('INSERT INTO events(key,date,event_no,name) VALUES(?,?,1,?)').run(date,date,'Праздник');
      db.prepare('INSERT INTO slots(id,config) VALUES(?,?)').run(slot,snapshot);
      db.prepare(`INSERT INTO sessions(id,start_request_id,event_key,date,number,slot_id,kind,snapshot,state,created_at)
        VALUES(?,?,?,?,1,?,'guest',?,'preparing',?)`).run(id,randomUUID(),date,date,slot,snapshot,Date.now());
      db.prepare(`INSERT INTO slot_materials(id,path,mime,width,height,owner_session_id)
        VALUES(?,?,'image/jpeg',64,78,?)`).run(input,source,id);
      db.prepare('UPDATE sessions SET input_id=? WHERE id=?').run(input,id);
      db.prepare('INSERT INTO jobs(session_id,created_at,input_token,reference_token) VALUES(?,?,?,?)')
        .run(id,Date.now(),randomUUID(),randomUUID());
    } finally { db.close(); }
    app = await createPhotoApp(config,options);
    await app.ready();
    const display = '/photo/api/display/today';
    assert.equal((await app.inject(display)).statusCode,401);
    const login = await app.inject({method:'POST',url:'/photo/api/auth/login',headers:{origin:config.origin},payload:{username:'operator',password}});
    assert.equal(login.statusCode,200);
    const staff = {cookie:login.cookies[0].name+'='+login.cookies[0].value,origin:config.origin};
    const get = (url:string,headers = {}) => app!.inject({url,headers});
    let card: {thumbnailUrl:string;qrUrl:string;result:{url:string;mime:string}} | undefined;
    const deadline = Date.now()+5000;
    do {
      const projection = await get(display,staff);
      assert.equal(projection.statusCode,200,projection.body);
      card = projection.json().sessions.find((item:{id:string})=>item.id===id)?.card;
      if (!card) await delay(20);
    } while (!card && Date.now()<deadline);
    assert.ok(card,'worker publishes the restored image');
    assert.deepEqual((await get(card.result.url,staff)).rawPayload,result);
    assert.equal((await get(card.result.url)).statusCode,401);
    const qr = await get(card.qrUrl,staff);
    const {data,info} = await sharp(qr.rawPayload).ensureAlpha().raw().toBuffer({resolveWithObject:true});
    const link = jsQR(new Uint8ClampedArray(data),info.width,info.height)?.data;
    assert.ok(link);
    const receive = new URL(link);
    assert.equal(receive.origin,config.origin);
    assert.match(receive.pathname,/^\/photo\/receive\/[A-Za-z0-9_-]+$/);
    assert.ok(!receive.pathname.includes('old-unpublished-token'));
    const personal = receive.pathname.replace('/photo/receive/','/photo/api/receive/');
    const status = await get(personal);
    assert.equal(status.statusCode,200,status.body);
    const view = status.json();
    assert.equal(view.number,1);
    assert.deepEqual((await get(view.photoUrl)).rawPayload,raw);
    assert.deepEqual((await get(view.result.url)).rawPayload,result);
    assert.equal((await get('/photo/download/'+receive.pathname.split('/').pop())).statusCode,404);
    assert.equal((await get(personal.replace(/[^/]+$/,'unknown'))).statusCode,404);
    const hide = '/photo/api/display/'+id+'/hide';
    assert.equal((await app.inject({method:'POST',url:hide,headers:{...staff,origin:'https://elsewhere.example'}})).statusCode,403);
    assert.equal((await app.inject({method:'POST',url:hide,headers:staff})).statusCode,204);
    await app.close();
    app = await createPhotoApp(config,options);
    assert.equal((await get(card.result.url,staff)).statusCode,404);
    assert.equal((await get(card.qrUrl,staff)).statusCode,404);
    assert.equal((await get(card.thumbnailUrl,staff)).statusCode,404);
    const download = await get(view.downloadUrl);
    assert.equal(download.statusCode,200);
    assert.equal(download.headers['content-type'],'image/png');
    assert.match(String(download.headers['content-disposition']),/attachment.*reelme-1\.png/);
    assert.deepEqual(download.rawPayload,result);
    assert.deepEqual(await readFile(join(resultDir,'result')),result);
    await rm(join(resultDir,'result'));
    assert.equal((await get(view.downloadUrl)).statusCode,404);
    assert.equal(providerCalls,0);
  } finally { await app?.close(); await rm(dir,{recursive:true,force:true}); }
});
