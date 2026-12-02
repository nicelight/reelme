/** TurboText surface and worker recovery are exercised with local SQLite, local
 * JPEG inputs, a controlled clock and an in-process HTTP transport. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import Fastify from 'fastify';
import sharp from 'sharp';
import { createPhotoProvider } from '../src/server/providers/index.js';
import { createTurboTextProvider } from '../src/server/providers/turbotext.js';
import type { ProviderInput } from '../src/server/providers/types.js';
import { getSession, startSession } from '../src/server/sessions/store.js';
import { openPhotoDatabase } from '../src/server/db.js';
import { registerPhotoWorker } from '../src/server/worker.js';
import { slotConfigSchema, type SlotConfig } from '../src/shared/slots.js';

const model='turbotext',origin='https://www.turbotext.ru';
const endpoint=origin+'/api_ai/generate_image2image';
const prompt=' Свет & тень + вода. ';
const draft: SlotConfig = {description:'Фотопортрет',visible:false,mode:'PHOTO',model,operation:'image2image',
  prompt,parameters:{},testPhotoId:null,referenceId:null,coverId:null};
const input: ProviderInput={slot:draft,image:{url:'https://photo.test/photo/provider-media/guest',
  path:'unused',width:60,height:80,mime:'image/jpeg'},reference:null};
const ref={...input.image,url:'https://photo.test/photo/provider-media/reference',mime:'image/png'};
function photoKey(t:test.TestContext) {
  const before=process.env.PHOTO_TURBOTEXT_API_KEY;
  process.env.PHOTO_TURBOTEXT_API_KEY='fixture-tt';
  t.after(()=>{if(before===undefined) delete process.env.PHOTO_TURBOTEXT_API_KEY;else process.env.PHOTO_TURBOTEXT_API_KEY=before;});
}

test('Photo factory builds the local TurboText form including the reference binding and omits unset fields', async t=>{
  photoKey(t);
  const captured:Record<string,string>[]=[];
  const adapter=createPhotoProvider(model,async(resource,init)=>{
    assert.equal(String(resource),endpoint);
    assert.equal(init?.method,'POST');
    const request=new Request(resource,init);
    assert.equal(request.headers.get('authorization'),'Bearer fixture-tt');
    assert.match(request.headers.get('content-type')!,/^application\/x-www-form-urlencoded/);
    captured.push(Object.fromEntries(new URLSearchParams(await request.text())));
    return Response.json({success:true,queueid:42});
  });
  assert.equal(adapter.kind,'queue');
  const params = {strength:35,scale:7.5,negative_prompt:'блики & шум',user_id:0,seed:17,original_language:'ru',form_field:'url_image_target'};
  await adapter.submit({...input,slot:{...draft,referenceId:randomUUID(),parameters:params},reference:ref});
  await adapter.submit(input);
  assert.deepEqual(captured,[
    {do:'create_queue',url:input.image.url,content:prompt,url_image_target:ref.url,
      strength:'35',scale:'7.5',negative_prompt:'блики & шум',user_id:'0',seed:'17',original_language:'ru'},
    {do:'create_queue',url:input.image.url,content:prompt},
  ]);
  for (const form_field of ['do','url','content','strength','queueid']) {
    assert.equal(slotConfigSchema.safeParse({...draft,referenceId:randomUUID(),parameters:{form_field}}).success,false);
  }
  for(const parameters of [{strength:81},{scale:0},{seed:0},{aspect_ratio:'auto'}]) {
    assert.equal(slotConfigSchema.safeParse({...draft,parameters}).success,false);
  }
  assert.equal(slotConfigSchema.safeParse({...draft,referenceId:randomUUID()}).success,false);
});

test('only a trusted TurboText file or redirect receives the Photo key; rejected requests never follow another host',async()=>{
  const calls:string[]=[];
  let redirect='/cdn/result.webp';
  const file=Buffer.from('saved output');
  const adapter=createTurboTextProvider('fixture',async(resource,init)=>{
    const url=String(resource);calls.push(url);
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture');
    assert.equal(init?.redirect,'manual');
    if(url===origin+'/files/result') return new Response(null,{status:302,headers:{location:redirect}});
    assert.equal(url,origin+'/cdn/result.webp');
    return new Response(file,{headers:{'Content-Type':'image/webp'}});
  });
  assert.deepEqual(await adapter.download(origin+'/files/result'),{bytes:file,mime:'image/webp'});
  assert.deepEqual(calls,[origin+'/files/result',origin+'/cdn/result.webp']);
  calls.length=0;redirect='https://other.test/result';
  await assert.rejects(adapter.download(origin+'/files/result'),{code:'INVALID_RESULT'});
  for(const url of ['https://other.test/direct','//other.test/file','http://www.turbotext.ru/file']) {
    await assert.rejects(adapter.download(url),{code:'INVALID_RESULT'});
  }
  assert.deepEqual(calls,[origin+'/files/result']);
});

async function workerFixture(t:test.TestContext) {
  photoKey(t);
  const dataDir=await mkdtemp(join(tmpdir(),'photo-turbotext-'));
  const source=await sharp({create:{width:40,height:52,channels:3,background:'tan'}}).jpeg().toBuffer();
  const result=await sharp(source).negate().webp().toBuffer();
  await mkdir(join(dataDir,'media'));await writeFile(join(dataDir,'media','guest.jpeg'),source);
  const slotId=randomUUID(), material=randomUUID();
  let time=Date.now(),creates=0,downloads=0;
  const polled:string[]=[];
  let create:()=>Response=()=>Response.json({success:true,queueid:'accepted-'+creates});
  let poll:()=>Response=()=>Response.json({success:true,data:{uploaded_image:'image/output.webp'}});
  let bytes:Buffer=result;
  const transport: typeof fetch = async(resource,init)=>{
    const url=String(resource);
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer fixture-tt');
    if(url===endpoint) {
      const form=Object.fromEntries(new URLSearchParams(String(init?.body)));
      if(form.do==='create_queue') {creates++;return create();}
      assert.deepEqual(Object.keys(form).sort(),['do','queueid']);
      assert.equal(form.do,'get_result');polled.push(form.queueid);return poll();
    }
    assert.equal(url,origin+'/image/output.webp');
    downloads++;return new Response(bytes,{headers:{'content-type':'image/webp'}});
  };
  function open() {
    const app=Fastify(),db=openPhotoDatabase(dataDir),auth=async()=>{};
    const ctx={app,db,now:()=>time,config:{dataDir,origin:'https://photo.test',host:'127.0.0.1',port:3100},staff:auth,admin:auth,installation:auth};
    const worker=registerPhotoWorker(ctx,{autoStart:false,providerFor:id=>createPhotoProvider(id,transport)});
    return {ctx,run:worker.runOnce,async close(){await worker.stop();await app.close();db.close();}};
  }
  let r=open();
  r.ctx.db.prepare("INSERT INTO slot_materials(id,path,mime,width,height) VALUES(?,?,'image/jpeg',40,52)").run(material,join('media','guest.jpeg'));
  r.ctx.db.prepare('INSERT INTO slots(id,config) VALUES(?,?)').run(slotId,JSON.stringify({...draft,testPhotoId:material}));
  t.after(async()=>{await r.close();await rm(dataDir,{recursive:true,force:true});});
  return {dataDir,result,polled,start:()=>startSession(r.ctx,slotId,randomUUID(),'manual_test').session.id,
    state:(id:string)=>getSession(r.ctx.db,id)!,run:()=>r.run(),advance:(ms:number)=>{time+=ms;},
    async restart(){await r.close();r=open();},creates:()=>creates,downloads:()=>downloads,now:()=>time,
    job:(id:string)=>r.ctx.db.prepare('SELECT request_id,reconnect_count,next_poll_at,attempts FROM jobs WHERE session_id=?').get(id) as
      {request_id:string|null;reconnect_count:number;next_poll_at:number|null;attempts:number},
    onCreate:(fn:typeof create)=>{create=fn;},onPoll:(fn:typeof poll)=>{poll=fn;},output:(value:Buffer)=>{bytes=value;},
  };
}

test('worker retries only the uncertain create; restart and reconnect observe the persisted queueid',async t=>{
  const f=await workerFixture(t),id=f.start();
  f.onCreate(()=>{throw new TypeError('lost create reply');});
  await f.run();
  assert.equal(f.job(id).request_id,null);
  assert.equal(f.state(id).state,'submit_pending');
  await f.restart();
  f.onCreate(()=>Response.json({success:true,queueid:501}));
  await f.run();
  assert.equal(f.job(id).request_id,'501');
  assert.equal(f.job(id).attempts,2);
  assert.equal(f.job(id).next_poll_at,f.now()+2000);
  await f.restart();f.advance(1999);await f.run();
  assert.deepEqual(f.polled,[]);
  f.onPoll(()=>Response.json({success:false,action:'reconnect'}));
  f.advance(1);await f.run();
  assert.equal(f.job(id).reconnect_count,1);
  assert.equal(f.job(id).next_poll_at,f.now()+2000);
  f.onPoll(()=>Response.json({success:true,data:{uploaded_image:'image/output.webp'}}));
  await f.restart();f.advance(1999);await f.run();
  assert.deepEqual(f.polled,['501']);
  f.advance(1);await f.run();await f.run();
  assert.equal(f.state(id).state,'ready');
  assert.equal(f.state(id).result_mime,'image/webp');
  assert.deepEqual(await readFile(join(f.dataDir,f.state(id).result_path!)),f.result);
  assert.deepEqual(f.polled,['501','501']);
  assert.equal(f.creates(),2);assert.equal(f.downloads(),1);
});

test('20 reconnects survive restart and release the next queued photo',async t=>{
  const f=await workerFixture(t),first=f.start(),second=f.start();
  f.onPoll(()=>Response.json({success:false,action:'reconnect'}));
  await f.run();
  for(let i=0;i<19;i++) { f.advance(2000);await f.run(); }
  assert.equal(f.job(first).reconnect_count,19);
  assert.equal(f.state(second).state,'submit_pending');
  await f.restart();f.advance(2000);await f.run();
  assert.equal(f.state(first).state,'failed');
  assert.equal(f.state(first).error_code,'TURBOTEXT_POLL_LIMIT');
  assert.equal(f.state(first).result_path,null);
  assert.equal(f.creates(),1);
  f.onPoll(()=>Response.json({success:true,data:{uploaded_image:'image/output.webp'}}));
  await f.run();f.advance(2000);await f.run();await f.run();
  assert.equal(f.state(second).state,'ready');
  assert.equal(f.creates(),2);assert.equal(f.downloads(),1);
});

test('explicit rejection, missing output, unrelated origin and corrupt raster end without publication',async t=>{
  const f=await workerFixture(t);
  f.onCreate(()=>Response.json({success:false,error:'Refused admission'}));
  const denied=f.start();await f.run();
  assert.equal(f.state(denied).error_code,'PROVIDER_REJECTED');
  assert.equal(f.state(denied).result_path,null);
  f.onCreate(()=>Response.json({success:true,queueid:'queued'}));
  for (const [reply,code] of [
    [{success:false,error:'Rejected'},'PROVIDER_REJECTED'],
    [{success:true,data:{}},'INVALID_RESULT'],
    [{success:true,data:{uploaded_image:'https://other.test/file.webp'}},'INVALID_RESULT'],
    [{success:true,data:{uploaded_image:'image/output.webp'}},'INVALID_RESULT'],
  ] as const) {
    const id=f.start(),before=f.creates();
    f.output(Buffer.from('broken Image2Image output'));
    f.onPoll(()=>Response.json(reply));await f.run();f.advance(2000);await f.run();await f.run();
    assert.equal(f.state(id).state,'failed');assert.equal(f.state(id).error_code,code);
    assert.equal(f.creates(),before+1);assert.equal(f.state(id).result_path,null);
  }
  assert.equal(f.downloads(),1);
});
