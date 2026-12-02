/** The guest gallery and personal receipt are separate capabilities. The injected
 * clock crosses the exact 15-minute boundary without changing retention dates. */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'node:test';
import sharp from 'sharp';
import {createPhotoApp} from '../src/server/app.js';
import {openPhotoDatabase} from '../src/server/db.js';
import {setupPhoto} from '../src/server/setup.js';
import {photoDate} from '../src/server/sessions/store.js';
import {secret} from '../src/server/credentials.js';

test('event-scoped gallery keeps a single timed grant, independently of staff hiding and private delivery', async () => {
  const dataDir = await mkdtemp(join(tmpdir(),'photo-gallery-'));
  const config = {dataDir,origin:'http://localhost:3100',host:'127.0.0.1',port:3100};
  const credentials = {adminPassword:randomUUID(),operatorPassword:randomUUID()};
  let time = Date.UTC(2026,11,2,3);
  const date = photoDate(time), second = date+'~2';
  const options = {now:()=>time,worker:{autoStart:false}};
  await setupPhoto(config,credentials);
  const db = openPhotoDatabase(dataDir);
  let app = await createPhotoApp(config,options);
  try {
    const a = randomUUID(), b = randomUUID();
    db.prepare('INSERT INTO events(key,date,event_no,name,closed_at) VALUES(?,?,1,?,?)').run(date,date,'Закрытое',time);
    db.prepare('INSERT INTO events(key,date,event_no,name) VALUES(?,?,2,?)').run(second,date,'Открытое');
    for (const id of [a,b]) db.prepare('INSERT INTO slots VALUES(?,?)').run(id,JSON.stringify({description:'Обновлённое описание'}));
    async function seed(key: string, slot: string, n: number, kind='guest', hidden=false) {
      const id = randomUUID();
      const receive = secret(), download = secret();
      const dir = join('media','results',id);
      const image = sharp({create:{width:14,height:16,channels:3,background:n%2?'red':'blue'}});
      const data = await image.clone().png().toBuffer();
      const thumb = await image.clone().jpeg().toBuffer();
      await mkdir(join(dataDir,dir),{recursive:true});
      await writeFile(join(dataDir,dir,'result'),data);
      await writeFile(join(dataDir,dir,'thumb.jpg'),thumb);
      db.prepare(`INSERT INTO sessions(id,start_request_id,event_key,date,number,slot_id,kind,snapshot,state,created_at,ready_at,result_path,result_size,result_mime)
        VALUES(?,?,?,?,?,?,?,?,'ready',?,?,?,?,'image/png')`)
        .run(id,randomUUID(),key,date,n,slot,kind,JSON.stringify({description:slot===a?'Снимок в студии':'Портрет в горах'}),time,time+n,join(dir,'result'),data.length);
      if (kind==='guest') db.prepare('INSERT INTO session_delivery(session_id,receive_token,download_token,display_hidden) VALUES(?,?,?,?)')
        .run(id,receive,download,Number(hidden));
      return {id,receive,download,data,thumb,dir};
    }
    const first = await seed(date,a,1,'guest',true);
    const other = await seed(date,b,2);
    const manual = await seed(date,b,3,'manual_test');
    const neighboring = await seed(second,a,4);
    async function login(username:'admin'|'operator') {
      const response = await app.inject({method:'POST',url:'/photo/api/auth/login',headers:{origin:config.origin},
        payload:{username,password:credentials[username==='admin'?'adminPassword':'operatorPassword']}});
      assert.equal(response.statusCode,200);
      return {origin:config.origin,cookie:response.cookies[0].name+'='+response.cookies[0].value};
    }
    const admin = await login('admin'), operator = await login('operator');
    const url = '/photo/api/admin/events/'+date+'/gallery-share';
    const request = (method:'GET'|'POST'|'DELETE',path=url,headers:Record<string,string>=admin) => app.inject({method,url:path,headers});
    const get = (path:string)=> request('GET',path,{});
    assert.equal((await request('GET',url,operator)).statusCode,403);
    assert.equal((await request('POST',url,{})).statusCode,401);
    assert.equal((await request('POST',url,{...admin,origin:'https://wrong.example'})).statusCode,403);
    assert.deepEqual((await request('GET')).json(),{share:null});
    const opened = (await request('POST')).json();
    assert.match(opened.url,/^http:\/\/localhost:3100\/photo\/gallery\/[\w-]{43}$/);
    const page = new URL(opened.url).pathname;
    const gallery = page.replace('/photo/gallery/','/photo/api/gallery/');
    assert.equal(opened.expiresAt,time+900_000);
    ++time;
    assert.deepEqual((await request('POST')).json(),opened);
    assert.deepEqual((await request('GET')).json(),{share:opened});
    await app.close();
    app = await createPhotoApp(config,options);
    assert.deepEqual((await request('POST')).json(),opened);
    assert.equal((await get(page)).statusCode,200);
    const response = await get(gallery);
    assert.equal(response.statusCode,200,response.body);
    assert.equal(response.headers['cache-control'],'private, no-store');
    const view = response.json();
    assert.equal(view.eventName,'Закрытое');
    assert.equal(view.expiresAt,opened.expiresAt);
    assert.deepEqual(view.items.map((row:{id:string})=>row.id),[other.id,first.id]);
    const item = view.items[1];
    assert.equal(item.slotId,a);
    assert.equal(item.slotName,'Снимок в студии');
    assert.equal(item.number,1);
    assert.equal(item.result.mime,'image/png');
    for (const path of [item.thumbnailUrl,item.result.url,item.downloadUrl]) assert.ok(path.startsWith(gallery+'/'));
    const scaled = await get(item.thumbnailUrl);
    assert.equal(scaled.headers['content-type'],'image/jpeg');
    assert.deepEqual(scaled.rawPayload,first.thumb);
    const download = await get(item.downloadUrl);
    assert.match(String(download.headers['content-disposition']),/attachment.*reelme-1\.png/);
    assert.deepEqual(download.rawPayload,first.data);
    assert.deepEqual((await get(item.result.url)).rawPayload,first.data);
    for (const id of [manual.id,neighboring.id]) for (const type of ['image','thumbnail','image?download=1']) {
      assert.equal((await get(gallery+'/'+id+'/'+type)).statusCode,404);
    }
    const otherGrant = (await request('POST',url.replace(date,second))).json();
    assert.notEqual(otherGrant.url,opened.url);
    const otherGallery = new URL(otherGrant.url).pathname.replace('/photo/gallery/','/photo/api/gallery/');
    assert.equal((await get(otherGallery)).json().items.length,1);

    const privateDownload = '/photo/download/'+first.download;
    assert.equal((await request('DELETE',url,operator)).statusCode,403);
    assert.equal((await request('DELETE')).statusCode,204);
    assert.equal((await request('DELETE')).statusCode,204);
    assert.deepEqual((await request('GET')).json(),{share:null});
    for (const path of [page,gallery,item.thumbnailUrl,item.result.url,item.downloadUrl]) {
      assert.equal((await get(path)).statusCode,404,path);
    }
    assert.deepEqual((await get(privateDownload)).rawPayload,first.data);
    const rotated = (await request('POST')).json();
    assert.notEqual(rotated.url,opened.url);
    const rotatedPage = new URL(rotated.url).pathname;
    const rotatedGallery = rotatedPage.replace('/photo/gallery/','/photo/api/gallery/');
    time = rotated.expiresAt-1;
    const scoped = (await get(rotatedGallery)).json().items[0];
    assert.equal((await get(scoped.result.url)).statusCode,200);
    time++;
    for (const path of [rotatedPage,rotatedGallery,scoped.thumbnailUrl,scoped.result.url,scoped.downloadUrl]) {
      assert.equal((await get(path)).statusCode,404,path);
    }
    assert.deepEqual((await request('GET')).json(),{share:null});
    assert.deepEqual((await get(privateDownload)).rawPayload,first.data);

    const fresh = (await request('POST')).json();
    assert.notEqual(fresh.url,rotated.url);
    const last = new URL(fresh.url).pathname.replace('/photo/gallery/','/photo/api/gallery/');
    const valid = (await get(last)).json().items[0];
    await rm(join(dataDir,other.dir,'result'));
    assert.equal((await get(valid.result.url)).statusCode,404);
    assert.equal((await get(valid.thumbnailUrl)).statusCode,404);
    db.prepare('UPDATE events SET deleting=1 WHERE key=?').run(date);
    for (const path of [last,last+'/'+first.id+'/image',privateDownload]) assert.equal((await get(path)).statusCode,404);
    assert.equal((await request('POST')).statusCode,404);
    db.prepare('DELETE FROM events WHERE key=?').run(date);
    assert.equal(db.prepare('SELECT 1 FROM event_gallery WHERE event_key=?').get(date),undefined);
  } finally {
    await app.close();
    db.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});
