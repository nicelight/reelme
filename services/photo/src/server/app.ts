import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import serveStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { openPhotoDatabase } from './db.js';
import type { PhotoConfig } from './config.js';
import { registerAuth } from './auth.js';
import { registerSlots } from './slots.js';

import { registerPhotoWorker, type PhotoWorkerOptions } from './worker.js';
import { registerEditorTests } from './sessions/editor.js';

export async function createPhotoApp(config: PhotoConfig, options: {worker?: PhotoWorkerOptions} = {}) {
  const app = Fastify({ bodyLimit: 128 * 1024 });
  const db = openPhotoDatabase(config.dataDir);
  app.addHook('onClose',async ()=>db.close());
  app.setErrorHandler((err: Error & {statusCode?:number},_req,reply)=>{
    const status = err instanceof z.ZodError ? 400 : err.statusCode ?? 500;
    reply.code(status).send({code:status<500?(err as {code?:string}).code:undefined,message: status>=500 ? 'Ошибка фотосервиса' : err instanceof z.ZodError ? 'Проверьте поля запроса' : err.message});
  });
  app.addHook('onSend',async (req,reply)=>{
    reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');
    if (!req.url.startsWith('/assets/')) reply.header('Cache-Control','private, no-store');
  });
  try {
    await app.register(cookie);
    await app.register(rateLimit,{global:false});
    await app.register(multipart,{limits:{fileSize:20*1024*1024,files:1}});
    const access = await registerAuth(app,db,config);
    const ctx = {app,db,config,...access};
    registerSlots(ctx);
    const worker = registerPhotoWorker(ctx,options.worker);
    registerEditorTests(ctx,()=>worker.wake());
    const clientDir = fileURLToPath(new URL('../../dist/client/',import.meta.url));
    await app.register(serveStatic,{root:clientDir, wildcard:false, index:false});
    for(const page of ['/','/admin']) app.get(page,async (_req,reply)=>reply.sendFile('index.html'));
    return app;
  } catch (error) { await app.close(); throw error; }
}
