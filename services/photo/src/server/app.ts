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
import { registerCaptureSettings } from './capture-settings.js';

import { registerPhotoWorker, type PhotoWorkerOptions } from './worker.js';
import { registerEmail, type PhotoEmailSender } from './sessions/email.js';
import { registerGallery } from './sessions/gallery.js';
import { registerEvents } from './sessions/events.js';
import { registerCleanup, type PhotoCleanupOptions } from './sessions/cleanup.js';
import { registerDelivery } from './sessions/delivery.js';
import { registerGuestCapture } from './sessions/capture.js';
import { registerEditorTests } from './sessions/editor.js';

export async function createPhotoApp(config: PhotoConfig, options: {worker?: PhotoWorkerOptions; email?: PhotoEmailSender; cleanup?: PhotoCleanupOptions; now?: () => number} = {}) {
  const app = Fastify({ bodyLimit: 128 * 1024 });
  const db = openPhotoDatabase(config.dataDir);
  app.addHook('onClose',async ()=>db.close());
  app.setErrorHandler((err: Error & {statusCode?:number},_req,reply)=>{
    const status = err instanceof z.ZodError ? 400 : err.statusCode ?? 500;
    reply.code(status).send({code:status<500?(err as {code?:string}).code:undefined,message: status>=500 ? 'Ошибка фотосервиса' : err instanceof z.ZodError ? 'Проверьте поля запроса' : err.message});
  });
  app.addHook('onSend',async (req,reply)=>{
    reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');
    if (req.url.split('?')[0] === '/photobooth' || req.url.startsWith('/photo/cam-test-web-assets/')) {
      reply.header('Cross-Origin-Opener-Policy','same-origin').header('Cross-Origin-Embedder-Policy','require-corp');
    }
    if (!req.url.startsWith('/photo/assets/')) reply.header('Cache-Control','private, no-store');
  });
  try {
    await app.register(cookie);
    await app.register(rateLimit,{global:false});
    await app.register(multipart,{limits:{fileSize:20*1024*1024,files:1}});
    await app.register(async photo => {
      const access = await registerAuth(photo,db,config);
      const now = options.now ?? Date.now;
      const ctx = {app:photo,db,config,now,...access};
      const cleanup = registerCleanup(ctx,options.cleanup);
      registerEvents(ctx,cleanup);
      registerGallery(ctx);
      registerSlots(ctx);
      registerCaptureSettings(ctx);
      const email = registerEmail(ctx,options.email,now);
      registerDelivery(ctx,email,now);
      const worker = registerPhotoWorker(ctx,options.worker,cleanup.discardOutput);
      registerEditorTests(ctx,()=>worker.wake());
      registerGuestCapture(ctx,()=>worker.wake());
    }, {prefix:'/photo'});
    const clientDir = fileURLToPath(new URL('../../dist/client/',import.meta.url));
    await app.register(serveStatic,{root:clientDir, prefix:'/photo/', wildcard:false, index:false});
    for(const page of ['/photo','/photo/','/photo/admin','/photo/admin/settings','/photo/operator','/photo/results','/photobooth']) app.get(page,async (_req,reply)=>reply.sendFile('index.html'));
    return app;
  } catch (error) { await app.close(); throw error; }
}
