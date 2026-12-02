/** Staff archive across active and closed events, always keyed by the full event
 * identity. Each session contributes its one prepared result to the byte count. */
import { dirname, join } from 'node:path';
import { httpError, type PhotoContext } from '../context.js';
import { photoDate, type PhotoSession } from './store.js';
import { sendPhotoFile } from './delivery.js';
import type { registerCleanup } from './cleanup.js';

export interface PhotoEvent {
  key: string; date: string; eventNo: number; name: string; location: string;
  participantRange: string | null; closedAt: number | null;
}
export function readEvent(ctx: PhotoContext,key: string) {
  const event = ctx.db.prepare<[string],PhotoEvent>(`SELECT key,date,event_no AS eventNo,name,location,participant_range AS participantRange,closed_at AS closedAt
    FROM events WHERE key=? AND deleting=0`).get(key);
  if (!event) throw httpError(404,'Мероприятие недоступно');
  return event;
}

export function registerEvents(ctx: PhotoContext, cleanup: ReturnType<typeof registerCleanup>) {
  const {app,db,config,staff,admin} = ctx;
  const now = ctx.now ?? Date.now;
  const auth = {preHandler:staff};
  type CountedEvent = PhotoEvent & {photoBytes: number; sessionCount: number};
  const totals = `SELECT e.key,e.date,e.event_no AS eventNo,e.name,e.location,e.participant_range AS participantRange,
    e.closed_at AS closedAt,COUNT(s.id) AS sessionCount,
    COALESCE(SUM(CASE WHEN s.state='ready' AND s.result_path IS NOT NULL THEN s.result_size ELSE 0 END),0) AS photoBytes
    FROM events e LEFT JOIN sessions s ON s.event_key=e.key WHERE e.deleting=0`;
  function summary(row: CountedEvent,today: string) {
    const {closedAt,...details} = row;
    return {...details,active:row.date===today && closedAt===null};
  }
  const current = db.prepare<[string],CountedEvent>(totals + ' AND e.date=? AND e.closed_at IS NULL GROUP BY e.key ORDER BY e.event_no DESC LIMIT 1');
  const archive = db.prepare<[string,string],CountedEvent>(totals +
    ' AND (e.date<? OR (e.date=? AND e.closed_at IS NOT NULL)) GROUP BY e.key ORDER BY e.date DESC,e.event_no DESC');
  const selected = db.prepare<[string],CountedEvent>(totals + ' AND e.key=? GROUP BY e.key');
  app.get('/api/events/current',auth,async () => {
    const date = photoDate(now());
    const row = current.get(date);
    return {event:row ? summary(row,date) : null};
  });
  app.get('/api/events',auth,async () => {
    const date = photoDate(now());
    return {events:archive.all(date,date).map(row=>summary(row,date))};
  });
  app.get<{Params:{key:string}}>('/api/events/:key',auth,async req => {
    const event = selected.get(req.params.key);
    if (!event) throw httpError(404,'Мероприятие недоступно');
    const sessions = db.prepare<[string],PhotoSession>('SELECT * FROM sessions WHERE event_key=? ORDER BY number DESC').all(event.key);
    return {...summary(event,photoDate(now())),sessions:sessions.map(s=>{
      const ready = s.state==='ready' && s.result_path && s.result_size && s.result_mime;
      const base = '/photo/api/events/'+event.key+'/'+s.id;
      return {id:s.id,number:s.number,slotId:s.slot_id,description:JSON.parse(s.snapshot).description,
        test:s.kind==='manual_test',state:s.state,thumbnailUrl:ready ? base+'/thumbnail' : null,
        result:ready ? {mime:s.result_mime,url:base+'/image'} : null,resultBytes:ready ? s.result_size : 0};
    })};
  });
  for (const kind of ['image','thumbnail'] as const) {
    app.get<{Params:{key:string;id:string}}>(`/api/events/:key/:id/${kind}`,auth,async(req,reply)=>{
      const {key,id} = req.params;
      const row = db.prepare<[string,string],PhotoSession>(`SELECT s.* FROM sessions s JOIN events e ON e.key=s.event_key
        WHERE s.event_key=? AND s.id=? AND e.deleting=0 AND s.state='ready'`).get(key,id);
      if (!row?.result_path || !row.result_mime) throw httpError(404,'Фотография недоступна');
      const path = join(config.dataDir,row.result_path);
      return kind==='image' ? sendPhotoFile(reply,path,row.result_mime,'inline',row.result_size)
        : sendPhotoFile(reply,join(dirname(path),'thumb.jpg'),'image/jpeg');
    });
  }
  app.post<{Params:{key:string}}>('/api/events/:key/finish',auth,async(req,reply)=>{
    const event = readEvent(ctx,req.params.key);
    const time = now();
    if (event.date!==photoDate(time)) throw httpError(409,'День мероприятия уже завершён');
    db.prepare('UPDATE events SET closed_at=COALESCE(closed_at,?) WHERE key=?').run(time,event.key);
    return reply.code(204).send();
  });
  app.delete<{Params:{key:string}}>('/api/events/:key',{preHandler:admin},async(req,reply)=>{
    const event = readEvent(ctx,req.params.key);
    if (event.closedAt===null && event.date>=photoDate(now())) throw httpError(409,'Сначала завершите мероприятие');
    await cleanup.remove(event.key);
    return reply.code(204).send();
  });
}
