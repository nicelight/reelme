/** Independent expectations from the local PhotoChanger FAL_MODELS and request builder. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFalProvider } from '../src/server/providers/fal.js';
import type { ProviderInput } from '../src/server/providers/types.js';
import { photoModels, slotConfigSchema } from '../src/shared/slots.js';

const grok='xai/grok-imagine-image/v2.0/edit', flux='blackforestlabs/flux-3/edit-image';
const grokRatios=['auto','2:1','20:9','19.5:9','16:9','4:3','3:2','1:1','2:3','3:4','9:16','9:19.5','9:20','1:2','21:9','5:2'];
const fluxRatios=['auto','21:9','2:1','16:9','3:2','7:5','4:3','5:4','1:1','4:5','3:4','5:7','2:3','9:16','1:2'];
function input(model:string): ProviderInput {
  return {slot:{model, description:'Портрет', mode:'PHOTO',visible:false, operation:'image_edit',prompt:'  Свет  ',
    parameters:{aspect_ratio:'auto'},coverId:null,testPhotoId:null,referenceId:null},
    image:{path:'guest.jpg',url:'https://photo.test/photo/provider-media/guest',width:256,height:256,mime:'image/jpeg'},
    reference:{path:'ref.png',url:'https://photo.test/photo/provider-media/ref',width:256,height:256,mime:'image/png'}};
}

test('Grok and FLUX expose the accepted aspect ratios and allow only their model settings', () => {
  for (const [id,ratios] of [[grok,grokRatios],[flux,fluxRatios]] as const) {
    const model=photoModels.find(m=>m.id===id);
    assert.equal(model?.operation,'image_edit');
    assert.deepEqual(model.aspectRatios,ratios);
    const {slot}=input(id);
    for (const aspect_ratio of ratios) assert.ok(slotConfigSchema.safeParse({...slot,parameters:{aspect_ratio}}).success);
    for (const parameters of [{aspect_ratio:'17:4'},{aspect_ratio:'auto',quality:'ultra'}]) {
      assert.equal(slotConfigSchema.safeParse({...slot,parameters}).success,false);
    }
  }
  const {slot}=input(grok);
  const prompt='🎞'.repeat(8000);
  assert.equal(slotConfigSchema.safeParse({...slot,prompt}).success,true);
  assert.equal(slotConfigSchema.safeParse({...slot,prompt:prompt+'я'}).success,false);
});

test('FLUX accepts 256×256 and refuses 255 on either side of either image before any HTTP submit', async () => {
  let submits=0;
  const driver=createFalProvider(flux,'fixture',async()=>{submits++;return Response.json({request_id:'ok'});});
  for (const role of ['image','reference'] as const) {
    for (const side of ['width','height'] as const) {
      const item=input(flux);
      item[role]![side]=255;
      await assert.rejects(driver.submit(item),{code:'FLUX_INPUT_TOO_SMALL'});
    }
  }
  assert.equal(submits,0);
  await driver.submit(input(flux));
  assert.equal(submits,1);
});

test('a valid ID survives unusable receipt links and observation uses the legacy fal queue address', async () => {
  const calls:string[]=[];
  const driver=createFalProvider(grok,'fixture',async(url,init)=>{
    calls.push(String(url));
    if(init?.method==='POST') return Response.json({request_id:'known',status_url:'https://other.test/status',response_url:'https://other.test/result'});
    if(String(url).endsWith('/status')) return Response.json({status:'COMPLETED'});
    return Response.json({images:[{url:'https://v3.fal.media/photo.png',content_type:'image/png'}]});
  });
  assert.equal(await driver.submit(input(grok)),'known');
  const result=await driver.poll('known',{statusUrl:'https://other.test/status',responseUrl:'https://other.test/result'});
  assert.equal(result,'https://v3.fal.media/photo.png');
  assert.deepEqual(calls,['https://queue.fal.run/'+grok,
    'https://queue.fal.run/xai/grok-imagine-image/requests/known/status',
    'https://queue.fal.run/xai/grok-imagine-image/requests/known']);
});
