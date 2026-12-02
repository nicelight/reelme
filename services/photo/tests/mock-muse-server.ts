/** Loopback fixture for integration tests: stores the submitted snapshot and serves
 * a recognizable synthetic PNG. The production entry point never loads this module. */
import { appendFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import nodemailer from 'nodemailer';
import { createPhotoApp } from '../src/server/app.js';
import { readPhotoConfig } from '../src/server/config.js';
import { createPhotoProvider } from '../src/server/providers/index.js';

const config = readPhotoConfig();
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function readScopedInput(url: string) {
  if (new URL(url).origin !== config.origin) throw new Error('Ожидалась ссылка тестового Photo');
  const response = await fetch(url);
  if (!response.ok) throw new Error('Исходник недоступен провайдеру');
  return hash(Buffer.from(await response.arrayBuffer()));
}
// Exercise the real HTTP adapter. Only scoped inputs resolve on loopback; queue
// and CDN responses are synthesized in-process and cannot reach an external host.
const falTransport: typeof fetch = async (resource,init) => {
  const url = new URL(String(resource));
  if (url.origin === 'https://queue.fal.run') {
    if (new Headers(init?.headers).get('Authorization') !== 'Key local-fal-fixture') return new Response(null,{status:401});
    if (init?.method === 'POST') {
      const model = url.pathname.slice(1), payload = JSON.parse(String(init.body));
      const [inputUrl, referenceUrl] = payload.image_urls as string[];
      const image = await readScopedInput(inputUrl);
      const reference = referenceUrl && await readScopedInput(referenceUrl);
      await appendFile(join(config.dataDir, 'mock-muse.ndjson'), JSON.stringify({model,prompt:payload.prompt,image,reference,inputUrl,referenceUrl,payload}) + '\n');
      if (model === 'meta/muse-image/edit') return Response.json({request_id:image}); // Existing ID-only receipt.
      const root = url.href + '/requests/' + image;
      return Response.json({request_id:image,status_url:root+'/status',response_url:root});
    }
    const receipt = /\/requests\/([a-f0-9]{64})(\/status)?$/.exec(url.pathname);
    if (!receipt) return new Response(null,{status:404});
    await appendFile(join(config.dataDir,'mock-fal-polls.ndjson'),JSON.stringify(url.href)+'\n');
    if (receipt[2]) return Response.json({status:existsSync(join(config.dataDir,'hold-poll'))?'IN_PROGRESS':'COMPLETED'});
    if (existsSync(join(config.dataDir,'empty-images'))) return Response.json({images:[]});
    return Response.json({images:[{content_type:'image/png',url:'https://fal.media/'+receipt[1]+'.png'}]});
  }
  if (url.origin !== 'https://fal.media' || !/^\/[a-f0-9]{64}\.png$/.test(url.pathname)) throw new Error('Unexpected fixture URL');
  if (existsSync(join(config.dataDir,'corrupt-image'))) return new Response('truncated PNG');
  const color = url.pathname.slice(1,7);
  const png = await sharp({create:{width:41,height:53,channels:3,background:'#'+color}}).png().toBuffer();
  return new Response(new Uint8Array(png),{headers:{'content-type':'image/png'}});
};
async function photoTransport(resource: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(resource));
  if (url.origin === 'https://www.turbotext.ru') {
    if (new Headers(init?.headers).get('Authorization') !== 'Bearer fixture-turbotext') return new Response(null,{status:401});
    if (url.pathname === '/api_ai/generate_image2image') {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('do') === 'create_queue') {
        const frame = await readScopedInput(form.get('url')!);
        const reference = form.get('url_image_target');
        await appendFile(join(config.dataDir,'mock-turbotext.ndjson'), JSON.stringify({
          fields:Object.fromEntries(form), frame, reference:reference ? await readScopedInput(reference) : null
        })+'\n');
        return Response.json({success:true,queueid:'fixture-123'});
      }
      if (form.get('do') === 'get_result' && form.get('queueid') === 'fixture-123') {
        return Response.json({success:true,data:{uploaded_image:'/results/fixture.webp'}});
      }
    }
    if (url.pathname === '/results/fixture.webp') {
      const bytes = await sharp({create:{width:43,height:31,channels:3,background:'coral'}}).webp().toBuffer();
      return new Response(new Uint8Array(bytes),{headers:{'content-type':'image/webp'}});
    }
    return new Response(null,{status:404});
  }
  const gemini = url.origin === 'https://generativelanguage.googleapis.com' && url.pathname.endsWith(':generateContent');
  const gpt = url.href === 'https://api.openai.com/v1/images/edits';
  if (!gemini && !gpt) return falTransport(resource,init);
  const headers = new Headers(init?.headers);
  if (init?.method !== 'POST' || (gemini ? headers.get('x-goog-api-key') !== 'fixture-google' :
      headers.get('Authorization') !== 'Bearer fixture-openai')) return new Response(null,{status:401});
  const image = sharp({create:{width:44,height:58,channels:3,background:'#3b5871'}});
  if (gpt) return Response.json({data:[{b64_json:(await image.png().toBuffer()).toString('base64')}]});
  return Response.json({candidates:[{content:{parts:[{inlineData:{
    mimeType:'image/jpeg',data:(await image.jpeg().toBuffer()).toString('base64')
  }}]}}]});
}
const smtpPort = Number(process.env.PHOTO_TEST_SMTP_PORT);
const email = smtpPort ? {
  from: 'fixture@example.test',
  transport: nodemailer.createTransport({host:'127.0.0.1', port:smtpPort, secure:false, ignoreTLS:true, socketTimeout:15_000}),
} : undefined;
// Browser tests can advance the server to a gallery's exact expiry without waiting fifteen minutes.
const clockFile = join(config.dataDir, 'test-now');
const now = existsSync(clockFile) ? () => Number(readFileSync(clockFile,'utf8')) : Date.now;
const app = await createPhotoApp(config, { now, email, worker: { providerFor: model => createPhotoProvider(model,photoTransport), intervalMs: 25 } });
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void app.close(); });
await app.listen({ host: config.host, port: config.port });
