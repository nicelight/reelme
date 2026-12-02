import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import sharp from 'sharp';
import { createPhotoApp } from '../src/server/app.js';
import { setupPhoto } from '../src/server/setup.js';
import { openPhotoDatabase } from '../src/server/db.js';
import { getSession } from '../src/server/sessions/store.js';

async function multipart(bytes: Buffer) {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(bytes)], {type: 'image/jpeg'}), 'portrait.jpg');
  const response = new Response(form);
  return {type: response.headers.get('content-type')!, bytes: Buffer.from(await response.arrayBuffer())};
}

test('Photo booth fixes its event and snapshot, accepts retakes until finalize and survives retries', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'photo-guest-api-'));
  const config = {dataDir, origin:'http://localhost:3100', port:3100, host:'127.0.0.1',
    captureSettings: {photoMaxEdge: 1024 as const, rotateWebUsb180:true, countdownSeconds:2, startMode:'automatic' as const}};
  const credentials = {adminPassword:randomUUID(), operatorPassword:randomUUID()};
  const offline = {worker: {autoStart:false}};
  await setupPhoto(config, credentials);
  const db = openPhotoDatabase(dataDir);
  let app = await createPhotoApp(config, offline);
  try {
    const login = await app.inject({method:'POST', url:'/photo/api/auth/login', headers:{origin:config.origin},
      payload:{username:'admin', password:credentials.adminPassword}});
    const admin = {origin:config.origin, cookie:login.cookies[0].name+'='+login.cookies[0].value};
    const installation = {authorization:'Bearer '+(await readFile(join(dataDir,'installation-key.txt'),'utf8')).trim()};
    const get = (url: string, headers: Record<string,string> = installation) => app.inject({url,headers});
    const post = (url: string, payload?: object, headers: Record<string,string> = installation) =>
      app.inject({method:'POST',url,headers,payload});
    const putJpeg = async (url: string, bytes: Buffer) => {
      const form = await multipart(bytes);
      return app.inject({method:'PUT',url,headers:{...installation,'content-type':form.type},payload:form.bytes});
    };
    const red = sharp({create:{width:16,height:20,channels:3,background:'red'}});
    const original = await red.clone().jpeg().toBuffer();
    const chosen = await sharp({create:{width:16,height:20,channels:3,background:'blue'}}).jpeg().toBuffer();
    const coverForm = await multipart(original);
    const uploaded = await app.inject({method:'POST',url:'/photo/api/admin/slot-media',
      headers:{...admin,'content-type':coverForm.type},payload:coverForm.bytes});
    const cover = uploaded.json().id;
    const slot = {mode:'PHOTO',model:'meta/muse-image/edit',operation:'image_edit',description:'Мой сюжет',visible:true,
      prompt:'Исходный промпт',parameters:{aspect_ratio:'auto'},coverId:cover,referenceId:cover,testPhotoId:cover};
    const id = (await post('/photo/api/admin/slots',slot,admin)).json().id;
    const hidden = (await post('/photo/api/admin/slots',{...slot,visible:false},admin)).json().id;
    const testSession = (await post('/photo/api/admin/slots/'+id+'/test-generations',{startRequestId:randomUUID()},admin)).json().sessionId;

    const base = '/photo/api/capture/sessions';
    assert.equal((await get('/photo/api/catalog',{})).statusCode,401);
    assert.equal((await get('/photo/api/catalog',admin)).statusCode,401);
    assert.equal((await get('/photo/api/admin/slots')).statusCode,401);
    const card = {id,description:slot.description,coverUrl:'/photo/api/catalog/'+id+'/cover?v='+cover};
    assert.deepEqual((await get('/photo/api/catalog')).json(),{slots:[card]});
    assert.deepEqual((await get('/photo/api/catalog/'+id)).json(),card);
    assert.deepEqual((await get(card.coverUrl)).rawPayload,original);
    assert.equal((await get('/photo/api/catalog/'+hidden)).statusCode,404);
    assert.equal((await get('/photo/api/catalog/'+hidden+'/cover')).statusCode,404);
    assert.equal((await post(base,{slotId:hidden,startRequestId:randomUUID()})).statusCode,404);
    assert.equal((await get(base+'/'+testSession)).statusCode,404);
    const start = {slotId:id,startRequestId:randomUUID(),eventSetup:{action:'check'}};
    const required = await post(base,start);
    assert.equal(required.statusCode,409,required.body);
    assert.equal(required.json().code,'EVENT_SETUP_REQUIRED');
    const started = await post(base,{...start,eventSetup:{action:'save', name:'Выставка',location:'Томск',participantRange:'50–100'}});
    assert.equal(started.statusCode,201,started.body);
    const first = started.json();
    const session = base+'/'+first.sessionId;
    assert.equal(first.number,2);
    assert.deepEqual(first.captureSettings,{...config.captureSettings,receiptSeconds:5});
    assert.deepEqual(db.prepare('SELECT name,location,participant_range,setup_complete FROM events').all(),[
      { name:'Выставка',location:'Томск',participant_range:'50–100',setup_complete:1 }
    ]);
    assert.equal((await post(session+'/finalize')).statusCode,409);
    assert.equal((await putJpeg(session+'/photos/1',original)).statusCode,400);
    assert.equal((await putJpeg(session+'/photos/0',Buffer.from('invalid'))).statusCode,400);
    assert.equal((await putJpeg(session+'/photos/0',await red.clone().png().toBuffer())).statusCode,400);

    const edit = {...slot,description:'Другое название',coverId:null,prompt:'Промпт после старта',visible:false,referenceId:null};
    assert.equal((await app.inject({method:'PUT',url:'/photo/api/admin/slots/'+id,headers:admin,payload:edit})).statusCode,200);
    assert.equal((await get(card.coverUrl)).statusCode,404);
    assert.equal(first.story.description,slot.description);
    assert.deepEqual((await get(first.story.coverUrl)).rawPayload,original);
    assert.equal((await get(first.story.coverUrl,admin)).statusCode,401);
    assert.equal((await get(base+'/'+testSession+'/cover')).statusCode,404);
    assert.deepEqual((await post(base,start)).json(),first);
    const accepted = (await putJpeg(session+'/photos/0',original)).json();
    const retake = (await putJpeg(session+'/photos/0',chosen)).json();
    assert.notEqual(accepted.acceptedPhotoId,retake.acceptedPhotoId);
    assert.equal(retake.acceptedPhotoSha256,createHash('sha256').update(chosen).digest('hex'));
    assert.equal((await post(session+'/finalize',{acceptedPhotoSha256:accepted.acceptedPhotoSha256})).statusCode,409);
    assert.deepEqual(retake.acceptedPoseIndices,[0]);
    assert.equal((await get('/photo/api/admin/slot-media/'+retake.acceptedPhotoId,admin)).statusCode,404);
    assert.equal((await post('/photo/api/admin/slots',{...slot,referenceId:retake.acceptedPhotoId},admin)).statusCode,400);

    // Hold a replacement body open while a competing finalize fixes the previously accepted JPEG.
    const delayed = await multipart(original);
    let beginning!: () => void;
    const reading = new Promise<void>(resolve => { beginning = resolve; });
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const slowBody = Readable.from((async function* () {
      yield delayed.bytes.subarray(0,-8);
      beginning();
      await gate;
      yield delayed.bytes.subarray(-8);
    })());
    const late = app.inject({method:'PUT',url:session+'/photos/0',
      headers:{...installation,'content-type':delayed.type},payload:slowBody}).then(result=>result);
    await reading;
    const finalized = await post(session+'/finalize',{acceptedPhotoSha256:retake.acceptedPhotoSha256});
    resume();
    assert.equal(finalized.statusCode,200,finalized.body);
    assert.equal(finalized.json().finalized,true);
    assert.equal((await late).statusCode,409);
    assert.equal((await putJpeg(session+'/photos/0',original)).statusCode,409);
    assert.equal((await post(session+'/finalize')).json().acceptedPhotoId,retake.acceptedPhotoId);

    const current = getSession(db,first.sessionId)!;
    const snapshot = JSON.parse(current.snapshot);
    assert.equal(snapshot.prompt,slot.prompt);
    assert.equal(snapshot.referenceId,slot.referenceId);
    const input = db.prepare('SELECT path FROM slot_materials WHERE owner_session_id=?').get(first.sessionId) as {path:string};
    assert.deepEqual(await readFile(join(dataDir,input.path)),chosen);
    assert.equal((await readdir(join(dataDir,'media','captures',first.sessionId))).length,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs WHERE session_id=?').pluck().get(first.sessionId),1);

    await app.close();
    app = await createPhotoApp({...config, captureSettings:{photoMaxEdge:0,rotateWebUsb180:false, countdownSeconds:5, startMode:'manual'}},offline);
    assert.deepEqual((await get(session)).json(),finalized.json());
    assert.deepEqual((await post(base,start)).json(),finalized.json());
    assert.equal((await app.inject({method:'PUT',url:'/photo/api/admin/slots/'+id,headers:admin,payload:{...edit,visible:true,coverId:cover}})).statusCode,200);
    const second = await post(base,{...start,startRequestId:randomUUID()});
    assert.equal(second.statusCode,201,second.body);
    assert.equal(second.json().number,first.number+1);
    assert.equal(second.json().captureSettings.photoMaxEdge,0);
    const updatedSettings = {photoMaxEdge:2048,rotateWebUsb180:true,startMode:'automatic',countdownSeconds:12,receiptSeconds:19};
    const updated = await app.inject({method:'PUT',url:'/photo/api/admin/capture-settings',headers:admin,payload:updatedSettings});
    assert.equal(updated.statusCode,200,updated.body);
    const third = await post(base,{...start,startRequestId:randomUUID()});
    assert.equal(third.statusCode,201,third.body);
    assert.deepEqual(third.json().captureSettings,updatedSettings);
    assert.deepEqual((await get(base+'/'+second.json().sessionId)).json().captureSettings,second.json().captureSettings);
    assert.deepEqual((await post(base,start)).json().captureSettings,first.captureSettings);
    // Historical snapshots may contain only the first two settings. Recovery must never adopt today's timers.
    db.prepare(`UPDATE sessions SET snapshot=json_remove(snapshot,'$.captureSettings.countdownSeconds',
      '$.captureSettings.startMode','$.captureSettings.receiptSeconds') WHERE id=?`).run(first.sessionId);
    assert.deepEqual((await get(session)).json().captureSettings,{
      photoMaxEdge:1024,rotateWebUsb180:true,startMode:'manual',countdownSeconds:5,receiptSeconds:5,
    });
    const cancelled = base+'/'+second.json().sessionId;
    await putJpeg(cancelled+'/photos/0',chosen);
    assert.equal((await post(cancelled+'/cancel')).statusCode,204);
    assert.equal((await post(cancelled+'/cancel')).statusCode,204);
    assert.equal((await get(cancelled)).json().finalized,false);
    assert.equal((await post(cancelled+'/finalize')).statusCode,409);
    assert.equal((await putJpeg(cancelled+'/photos/0',original)).statusCode,409);
    assert.equal((await post(session+'/cancel')).statusCode,409);
    assert.deepEqual(db.pragma('foreign_key_check'),[]);

    db.prepare('UPDATE events SET deleting=1').run();
    assert.equal((await get(session)).statusCode,404);
    assert.equal((await post(base,start)).statusCode,404);
    db.prepare('DELETE FROM events').run();
    assert.equal(db.prepare('SELECT 1 FROM slot_materials WHERE id=?').get(retake.acceptedPhotoId),undefined);
    assert.ok(db.prepare('SELECT 1 FROM slot_materials WHERE id=?').get(cover));
  } finally {
    await app.close();
    db.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});
