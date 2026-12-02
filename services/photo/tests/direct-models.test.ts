/** Direct providers read session-owned local files. The HTTP transport is
 * controlled here; no credentials, user images or provider traffic are needed. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import sharp from 'sharp';
import { createDirectProvider } from '../src/server/providers/direct.js';
import type { ProviderInput } from '../src/server/providers/types.js';
import { getSession, startSession } from '../src/server/sessions/store.js';
import { openPhotoDatabase } from '../src/server/db.js';
import { registerPhotoWorker } from '../src/server/worker.js';
import { slotConfigSchema, type SlotConfig } from '../src/shared/slots.js';

const flash='gemini-2.5-flash-image', pro='gemini-3-pro-image-preview', gpt='gpt-image-1.5';
const prompt='  Сохрани освещение и контур.\nПлёночное зерно.  ';
function slot(model:string,parameters:SlotConfig['parameters']):SlotConfig {
  return {description:'Портрет с зерном',model,parameters,prompt,operation:'image_edit',mode:'PHOTO',visible:false,
    testPhotoId:null,referenceId:null,coverId:null};
}
async function files(t:test.TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'photo-direct-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'media'),{recursive:true});
  const image=sharp({create:{width:36,height:46,channels:3,background:'#832c88'}});
  const guest=await image.clone().jpeg().toBuffer(), reference=await image.clone().negate().png().toBuffer();
  const webp=await image.clone().negate().webp().toBuffer();
  const inputPath=join(dir,'media','portrait.jpg'), refPath=join(dir,'media','style.png');
  await writeFile(inputPath,guest);await writeFile(refPath,reference);
  const input:ProviderInput={slot:slot(flash,{aspect_ratio:'auto'}),
    image:{path:inputPath,url:'https://photo.test/unreachable-input',mime:'image/jpeg',width:36,height:46},
    reference:{path:refPath,url:'https://photo.test/unreachable-reference',mime:'image/png',width:36,height:46}};
  return {dir,guest,reference,webp,input};
}
function googleReply(bytes:Buffer,mime:string) {
  return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{inlineData:{mimeType:mime,data:bytes.toString('base64')}}]}}]});
}

test('Gemini 2.5 and 3 use local guest/reference bytes in order, exact prompt and supported imageConfig', async t => {
  const f=await files(t);
  for (const model of [flash,pro]) {
    for (const auto of [true,false]) {
      const hasRef=!auto;
      const parameters=auto ? {aspect_ratio:'auto'} : {aspect_ratio:'2:3',...(model===pro?{image_size:'2K' as const}:{})};
      const configured=slot(model,parameters);
      if(model===flash && hasRef) {configured.operation='style_transfer';configured.referenceId=randomUUID();}
      const input={...f.input,slot:configured,reference:hasRef?f.input.reference:null};
      let calls=0;
      const driver=createDirectProvider(model,'test-google',async(resource,init)=>{
        calls++;
        assert.equal(String(resource),'https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent');
        assert.equal(init?.method,'POST');
        assert.equal(new Headers(init?.headers).get('x-goog-api-key'),'test-google');
        const parts=[{inline_data:{mime_type:'image/jpeg',data:f.guest.toString('base64')}},
          ...(hasRef?[{inline_data:{mime_type:'image/png',data:f.reference.toString('base64')}}]:[]),
          {text:prompt}];
        assert.deepEqual(JSON.parse(String(init.body)),{model,contents:[{role:'user',parts}],
          generationConfig:{responseModalities:['IMAGE'],...(!auto?{imageConfig:{aspectRatio:'2:3',...(model===pro?{imageSize:'2K'}:{})}}:{})}});
        return googleReply(f.webp,'image/webp');
      });
      assert.deepEqual(await driver.generate(input),{mime:'image/webp',bytes:f.webp});
      assert.equal(calls,1);
    }
  }
});

test('GPT sends multipart edits with ordered image[], exact PNG format, supported sizes and no size for auto', async t => {
  const f=await files(t);
  for (const [ratio,size] of [['auto',null],['1:1','1024x1024'],['2:3','1024x1536'],['3:2','1536x1024']] as const) {
    const input={...f.input,slot:slot(gpt,{aspect_ratio:ratio}),reference:ratio==='auto'?null:f.input.reference};
    const driver=createDirectProvider(gpt,'test-openai',async(resource,init)=>{
      assert.equal(String(resource),'https://api.openai.com/v1/images/edits');
      assert.equal(init?.method,'POST');
      const request=new Request(resource,init);
      assert.equal(request.headers.get('Authorization'),'Bearer test-openai');
      assert.match(request.headers.get('Content-Type')!,/^multipart\/form-data; boundary=/);
      const form=await request.formData();
      assert.deepEqual([...new Set(form.keys())].sort(),['model','prompt','image[]','output_format',...(size?['size']:[])].sort());
      assert.equal(form.get('model'),gpt);
      // HTML multipart encodes text line endings as CRLF.
      assert.equal(String(form.get('prompt')).replaceAll('\r\n','\n'),prompt);
      assert.equal(form.get('output_format'),'png');
      assert.equal(form.get('size'),size);
      const images=form.getAll('image[]') as File[];
      assert.deepEqual(images.map(img=>img.type),input.reference?['image/jpeg','image/png']:['image/jpeg']);
      assert.deepEqual(await Promise.all(images.map(async img=>Buffer.from(await img.arrayBuffer()))),input.reference?[f.guest,f.reference]:[f.guest]);
      return Response.json({data:[{b64_json:f.reference.toString('base64')}]});
    });
    assert.deepEqual(await driver.generate(input),{mime:'image/png',bytes:f.reference});
  }
});

test('direct matrix requires the right material and size combinations; invalid successful responses are terminal', async t => {
  const f=await files(t);
  for(const operation of ['style_transfer','identity_transfer']) {
    const draft={...f.input.slot,operation};
    assert.equal(slotConfigSchema.safeParse(draft).success,false);
    assert.equal(slotConfigSchema.safeParse({...draft,referenceId:randomUUID()}).success,true);
  }
  assert.equal(slotConfigSchema.safeParse(slot(pro,{aspect_ratio:'2:3'})).success,false);
  assert.equal(slotConfigSchema.safeParse(slot(pro,{aspect_ratio:'auto',image_size:'2K'})).success,false);
  for (const [model,body,code] of [
    [flash,{candidates:[{finishReason:'NO_IMAGE',content:{parts:[{text:'No photo'}]}}]},'NO_IMAGE'],
    [pro,{candidates:[{content:{parts:[{inline_data:{mime_type:'image/png',data:'@@@@'}}]}}]},'INVALID_RESULT'],
    [gpt,{data:[{b64_json:'!!NO_BASE64!!'}]},'INVALID_RESULT'],
    [gpt,{data:[]},'INVALID_RESULT'],
  ] as const) {
    let calls=0;
    const driver=createDirectProvider(model,'fixture',async()=>{calls++;return Response.json(body);});
    await assert.rejects(driver.generate({...f.input,slot:slot(model,{aspect_ratio:'auto'})}),{code});
    assert.equal(calls,1);
  }
});

test('direct worker retries a lost response; restart reuses a durable image, rejects mismatched or corrupt output', async t => {
  const f=await files(t);
  const material=randomUUID(), slotId=randomUUID();
  let requests=0,lookups=0;
  let outcome:'lost'|'good'|'mime'|'corrupt'|'no_image'|'refused'='lost';
  const transport: typeof fetch = async() => {
    requests++;
    if(outcome==='lost') throw new TypeError('response unavailable');
    if(outcome==='mime') return googleReply(f.webp,'image/png');
    if(outcome==='corrupt') return googleReply(Buffer.from('incomplete raster'),'image/webp');
    if(outcome==='no_image') return Response.json({candidates:[{finishReason:'NO_IMAGE'}]});
    if(outcome==='refused') return Response.json({error:{message:'Rejected'}},{status:400});
    return googleReply(f.webp,'image/webp');
  };
  function open() {
    const app=Fastify(),db=openPhotoDatabase(f.dir);const auth=async()=>{};
    const ctx={app,db,admin:auth,staff:auth,installation:auth,config:{dataDir:f.dir,origin:'https://photo.test',port:3100,host:'127.0.0.1'}};
    const worker=registerPhotoWorker(ctx,{autoStart:false,providerFor:model=>{lookups++;return createDirectProvider(model,'fixture',transport);}});
    return {ctx,run:worker.runOnce,async stop(){await worker.stop();await app.close();db.close();}};
  }
  let r=open();
  try {
    r.ctx.db.prepare("INSERT INTO slot_materials(id,path,mime,width,height) VALUES(?,?,'image/jpeg',36,46)").run(material,join('media','portrait.jpg'));
    r.ctx.db.prepare('INSERT INTO slots VALUES(?,?)').run(slotId,JSON.stringify({...f.input.slot,testPhotoId:material}));
    const start=()=>startSession(r.ctx,slotId,randomUUID(),'manual_test').session.id;
    const state=(id:string)=>getSession(r.ctx.db,id)!;
    const first=start();
    await r.run();
    assert.equal(state(first).state,'submit_pending');
    assert.equal(r.ctx.db.prepare('SELECT outcome FROM job_attempts WHERE session_id=?').pluck().get(first),'unknown');
    await r.stop();r=open();outcome='good';
    await r.run();await r.run();
    assert.equal(state(first).state,'ready');
    assert.equal(state(first).result_mime,'image/webp');
    assert.deepEqual(await readFile(join(f.dir,state(first).result_path!)),f.webp);
    assert.equal(requests,2);
    const durable=start(),dest=join(f.dir,'media','results',durable);
    // Simulate power loss after rename(result) but before submit_pending -> preparing.
    r.ctx.db.prepare('UPDATE jobs SET attempts=1 WHERE session_id=?').run(durable);
    r.ctx.db.prepare("INSERT INTO job_attempts VALUES(?,1,'submitting',?)").run(durable,Date.now());
    await mkdir(dest,{recursive:true});await writeFile(join(dest,'result'),f.webp);
    await r.stop();r=open();
    const previousLookups=lookups;
    await r.run();await r.run();
    assert.equal(state(durable).state,'ready');assert.equal(state(durable).result_mime,'image/webp');
    assert.equal(lookups,previousLookups);assert.equal(requests,2);
    for (const [failure,code] of [['mime','INVALID_RESULT'],['corrupt','INVALID_RESULT'],['no_image','NO_IMAGE'],['refused','PROVIDER_REJECTED']] as const) {
      outcome=failure;
      const id=start(),before=requests;
      await r.run();await r.run();
      assert.equal(state(id).state,'failed');assert.equal(state(id).error_code,code);
      assert.equal(state(id).result_path,null);
      assert.equal(requests,before+1);
      assert.equal(r.ctx.db.prepare('SELECT count(*) FROM session_delivery WHERE session_id=?').pluck().get(id),0);
    }
  } finally {await r.stop();}
});
