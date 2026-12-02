import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import sharp from 'sharp';
import { openPhotoDatabase } from '../src/server/db.js';
import { createFalProvider } from '../src/server/providers/fal.js';
import { ProviderFailure, type ProviderInput, type QueueProvider } from '../src/server/providers/types.js';
import { getSession, startSession } from '../src/server/sessions/store.js';
import { registerPhotoWorker } from '../src/server/worker.js';
import { MUSE_MODEL, type SlotConfig } from '../src/shared/slots.js';

const slot: SlotConfig = {
  mode: 'PHOTO', model: MUSE_MODEL, operation: 'image_edit', parameters: { aspect_ratio: 'auto' },
  prompt: '  Сохранить выражение лица  ', description: 'Портрет', visible: false,
  referenceId: null, coverId: null, testPhotoId: null,
};

test('Muse uses the editor snapshot and bounded trusted PNG delivery', async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const output = Buffer.from('transport bytes');
  const result = {images:[{url:'https://v3.fal.media/file.png', content_type:'image/png'}]};
  const transport: typeof fetch = async (resource, init) => {
    const url = String(resource);
    requests.push({ url, init });
    if (init?.method === 'POST') return Response.json({ request_id: 'abc' });
    if (url.endsWith('/status')) return Response.json({ status: 'COMPLETED' });
    if (url.endsWith('/abc')) return Response.json(result);
    return new Response(output);
  };
  const image = {path:'img', url:'https://photo.example/photo/provider-media/a', mime:'image/jpeg', width:100,height:100};
  const input: ProviderInput = {slot, image, reference:null};
  const provider = createFalProvider(MUSE_MODEL, 'private-test-key', transport);
  assert.equal(await provider.submit(input), 'abc');
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
    image_urls: [image.url], output_format:'png', num_images:1, prompt:slot.prompt,
  });
  assert.equal(requests[0].url, 'https://queue.fal.run/meta/muse-image/edit');
  const ref = {...image,url:'https://photo.example/photo/provider-media/ref'};
  await provider.submit({...input, slot:{...slot,parameters:{aspect_ratio:'2:3'}}, reference:ref});
  assert.deepEqual(JSON.parse(String(requests[1].init?.body)), {
    image_urls:[image.url,ref.url], aspect_ratio:'2:3', output_format:'png', num_images:1, prompt:slot.prompt,
  });
  const url = await provider.poll('abc');
  assert.equal(requests[2].url, 'https://queue.fal.run/meta/muse-image/requests/abc/status');
  assert.equal(requests[3].url, 'https://queue.fal.run/meta/muse-image/requests/abc');
  assert.equal(url, result.images[0].url);
  assert.deepEqual(await provider.download(url!),output);
  assert.equal(requests[4].init?.headers, undefined);
  assert.equal(requests[4].init?.redirect, 'manual');
  result.images[0].url='https://v3.fal.media.other.example/private';
  await assert.rejects(provider.poll('abc'), ProviderFailure);
  await assert.rejects(provider.download('https://other.example/path'),ProviderFailure);
});

test('one active photo, lost acknowledgement, persisted queue ID and file, invalid image', async () => {
  const dataDir = await mkdtemp(join(tmpdir(),'photo-queue-'));
  const config = {dataDir, origin:'https://photo.example', port:3100, host:'127.0.0.1'};
  const png = await sharp({create:{width:40,height:30,channels:3,background:'pink'}}).png().toBuffer();
  const jpeg = await sharp(png).jpeg().toBuffer();
  let submissions=0, downloads=0;
  const ids: string[]=[];
  let first = true;
  let keyAvailable = true;
  let providerLookups = 0;
  const provider: QueueProvider = {
    kind:'queue', outputMime:'image/png',
    async submit(input) {
      assert.equal(input.slot.prompt, slot.prompt);
      assert.deepEqual(await readFile(input.image.path),jpeg);
      submissions++;
      if(first){first=false;throw new Error('receipt lost');}
      return 'remote'+submissions;
    },
    async poll(id) { ids.push(id);return 'https://fal.media/'+id; },
    async download(){downloads++;return Buffer.from('truncated');},
  };
  function open() {
    const app = Fastify(); const db = openPhotoDatabase(dataDir);
    const hook = async () => {};
    const ctx = {app,db,config,admin:hook,staff:hook,installation:hook};
    const worker = registerPhotoWorker(ctx,{autoStart:false,providerFor:(model)=>{
      providerLookups++;
      return keyAvailable ? provider : createFalProvider(model,undefined);
    }});
    return {ctx,run:worker.runOnce,close:async()=>{await worker.stop();await app.close();db.close();}};
  }
  let runtime = open();
  try {
    const item=randomUUID(),slotId=randomUUID(),sourcePath=join('media',item+'.jpeg');
    await writeFile(join(dataDir,sourcePath),jpeg);
    runtime.ctx.db.prepare('INSERT INTO slot_materials(id,path,mime,width,height) VALUES(?,?,?,?,?)').run(item,sourcePath,'image/jpeg',40,30);
    runtime.ctx.db.prepare('INSERT INTO slots VALUES(?,?)').run(slotId,JSON.stringify({...slot,testPhotoId:item}));
    const one = startSession(runtime.ctx,slotId,randomUUID(),'manual_test').session.id;
    const two = startSession(runtime.ctx,slotId,randomUUID(),'manual_test').session.id;
    await Promise.all([runtime.run(),runtime.run()]);
    assert.equal(submissions,1);
    assert.equal(runtime.ctx.db.prepare('SELECT outcome FROM job_attempts').pluck().get(),'unknown');
    await runtime.run();
    assert.equal(getSession(runtime.ctx.db,one)?.state,'observing');
    assert.equal(getSession(runtime.ctx.db,two)?.state,'submit_pending');
    await runtime.close();runtime=open();
    keyAvailable=false;
    await runtime.run();
    assert.equal(getSession(runtime.ctx.db,one)?.state,'observing');
    assert.equal(runtime.ctx.db.prepare('SELECT request_id FROM jobs WHERE session_id=?').pluck().get(one),'remote2');
    keyAvailable=true;
    await runtime.run();
    assert.deepEqual(ids,['remote2']);
    assert.equal(submissions,2);
    assert.equal(getSession(runtime.ctx.db,one)?.state,'preparing');
    const dir=join(dataDir,'media','results',one);
    await mkdir(dir,{recursive:true});await writeFile(join(dir,'result'),png); // restart after atomic file move
    await runtime.close();runtime=open();
    keyAvailable=false;
    const lookupsBeforePublish=providerLookups;
    await runtime.run();
    assert.equal(providerLookups,lookupsBeforePublish);
    const ready=getSession(runtime.ctx.db,one)!;
    assert.equal(ready.state,'ready');assert.equal(ready.result_mime,'image/png');
    assert.equal(ready.width,40);assert.equal(ready.height,30);
    assert.deepEqual(await readFile(join(dataDir,ready.result_path!)),png);
    assert.equal(downloads,0);assert.equal(submissions,2);
    keyAvailable=true;
    await runtime.run();await runtime.run();await runtime.run();
    assert.equal(getSession(runtime.ctx.db,two)?.error_code,'INVALID_RESULT');
    assert.equal(submissions,3);assert.equal(downloads,1);
  } finally {await runtime.close();await rm(dataDir,{recursive:true,force:true});}
});
