/** A single expiring grant per event. All gallery URLs resolve their token and
 * event afresh; neither staff display visibility nor a guest's private tokens
 * participate in gallery authorization. */
import type Database from 'better-sqlite3';
import { dirname, join } from 'node:path';
import { httpError, type PhotoContext } from '../context.js';
import { secret } from '../credentials.js';
import { checkPhotoFile, resultFilename, sendPhotoFile } from './delivery.js';
import { readEvent } from './events.js';

export function initGallery(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS event_gallery (
    event_key TEXT PRIMARY KEY REFERENCES events(key) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
  )`);
}

interface Share {token:string; expires_at:number}
interface Grant {event_key:string; expires_at:number; name:string}
interface Item {
  id:string; number:number; slot_id:string; slot_name:string; result_path:string; result_mime:string; result_size:number;
}

export function registerGallery(ctx: PhotoContext) {
  const {app,db,admin,config} = ctx;
  const now = ctx.now ?? Date.now;
  const auth = {preHandler:admin};
  const shareUrl = '/api/admin/events/:key/gallery-share';
  const active = db.prepare<[string,number],Share>('SELECT token,expires_at FROM event_gallery WHERE event_key=? AND expires_at>?');
  const project = (row:Share) => ({url:config.origin+'/photo/gallery/'+row.token,expiresAt:row.expires_at});
  app.get<{Params:{key:string}}>(shareUrl,auth,async req => {
    const event = readEvent(ctx,req.params.key);
    const current = active.get(event.key,now());
    return {share:current ? project(current) : null};
  });
  const open = db.transaction((key: string) => {
    readEvent(ctx,key);
    const time = now();
    const previous = active.get(key,time);
    if (previous) return project(previous);
    const share = {token:secret(),expires_at:time+15*60_000};
    db.prepare(`INSERT INTO event_gallery VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET token=excluded.token,
      expires_at=excluded.expires_at`).run(key,share.token,share.expires_at);
    return project(share);
  });
  app.post<{Params:{key:string}}>(shareUrl,auth,async req => open.immediate(req.params.key));
  app.delete<{Params:{key:string}}>(shareUrl,auth,async(req,reply) => {
    readEvent(ctx,req.params.key);
    db.prepare('DELETE FROM event_gallery WHERE event_key=?').run(req.params.key);
    return reply.code(204).send();
  });

  const grant = db.prepare<[string,number],Grant>(`SELECT g.event_key,g.expires_at,e.name FROM event_gallery g
    JOIN events e ON e.key=g.event_key WHERE g.token=? AND g.expires_at>? AND e.deleting=0`);
  const missing = () => httpError(404,'Срок ссылки истёк или галерея недоступна.');
  function resolveGrant(token: string) {
    const event = grant.get(token,now());
    if (!event) throw missing();
    return event;
  }
  const selection = `SELECT s.id,s.number,s.slot_id,json_extract(s.snapshot,'$.description') AS slot_name,
    s.result_path,s.result_mime,s.result_size FROM sessions s JOIN session_delivery d ON d.session_id=s.id
    WHERE s.event_key=? AND s.kind='guest' AND s.state='ready' AND s.result_size>0 AND s.result_path IS NOT NULL`;
  const items = db.prepare<[string],Item>(selection+' ORDER BY s.ready_at DESC,s.number DESC');
  const image = db.prepare<[string,string],Item>(selection+' AND s.id=?');
  app.get<{Params:{token:string}}>('/gallery/:token',async(req,reply)=>{
    if (!grant.get(req.params.token,now())) reply.code(404);
    return reply.sendFile('index.html');
  });
  app.get<{Params:{token:string}}>('/api/gallery/:token',async req=>{
    const {token} = req.params;
    const event = resolveGrant(token);
    return {eventName:event.name, expiresAt:event.expires_at, items:items.all(event.event_key).map(row=>{
      const base = '/photo/api/gallery/'+token+'/'+row.id;
      return {id:row.id,number:row.number,slotId:row.slot_id,slotName:row.slot_name,thumbnailUrl:base+'/thumbnail',
        result:{mime:row.result_mime,url:base+'/image'},downloadUrl:base+'/image?download=1'};
    })};
  });
  for (const kind of ['thumbnail','image'] as const) {
    app.get<{Params:{token:string;id:string};Querystring:{download?:string}}>(`/api/gallery/:token/:id/${kind}`,async(req,reply)=>{
      const event = resolveGrant(req.params.token);
      const row = image.get(event.event_key,req.params.id);
      if (!row) throw missing();
      const path = join(config.dataDir,row.result_path);
      if (kind==='thumbnail') {
        await checkPhotoFile(path,row.result_size);
        return sendPhotoFile(reply,join(dirname(path),'thumb.jpg'),'image/jpeg');
      }
      const mode = req.query.download==='1' ? 'attachment' : 'inline';
      return sendPhotoFile(reply,path,row.result_mime,mode+'; filename="'+resultFilename(row.number,row.result_mime)+'"',row.result_size);
    });
  }
}
