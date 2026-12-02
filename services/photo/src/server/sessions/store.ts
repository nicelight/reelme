// Event selection, daily numbering and the immutable slot snapshot commit together.
// A repeated start is resolved before rereading the mutable slot.
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { httpError, type PhotoContext } from '../context.js';
import { readSlot, validateSlot } from '../slots.js';
import { defaultCaptureSettings } from '../config.js';
import { secret } from '../credentials.js';

export function initSessions(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      key TEXT PRIMARY KEY, date TEXT NOT NULL, event_no INTEGER NOT NULL, name TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT 'Новосибирск', participant_range TEXT, setup_complete INTEGER NOT NULL DEFAULT 0,
      closed_at INTEGER, deleting INTEGER NOT NULL DEFAULT 0, UNIQUE(date,event_no)
    );
    CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, start_request_id TEXT UNIQUE NOT NULL, event_key TEXT NOT NULL REFERENCES events(key) ON DELETE CASCADE,
      date TEXT NOT NULL, number INTEGER NOT NULL, slot_id TEXT NOT NULL REFERENCES slots(id), kind TEXT NOT NULL,
      snapshot TEXT NOT NULL, input_id TEXT REFERENCES slot_materials(id), state TEXT NOT NULL, created_at INTEGER NOT NULL,
      ready_at INTEGER, error_code TEXT, result_path TEXT, result_mime TEXT, result_size INTEGER, width INTEGER, height INTEGER,
      UNIQUE(date,number)
    );
    CREATE INDEX IF NOT EXISTS sessions_event ON sessions(event_key);
    CREATE TABLE IF NOT EXISTS jobs (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, request_id TEXT, result_url TEXT,
      created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, input_token TEXT UNIQUE NOT NULL, reference_token TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS job_attempts (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, attempt_no INTEGER NOT NULL,
      outcome TEXT NOT NULL, started_at INTEGER NOT NULL, PRIMARY KEY(session_id,attempt_no)
    );
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='reconnect_count'").get()) {
    db.exec('ALTER TABLE jobs ADD COLUMN reconnect_count INTEGER NOT NULL DEFAULT 0; ALTER TABLE jobs ADD COLUMN next_poll_at INTEGER');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='status_url'").get()) {
    db.exec('ALTER TABLE jobs ADD COLUMN status_url TEXT; ALTER TABLE jobs ADD COLUMN response_url TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='input_sha256'").get()) {
    db.exec('ALTER TABLE sessions ADD COLUMN input_sha256 TEXT');
  }
  // Existing Photo installations contain editor materials only. Guest inputs belong to their session.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('slot_materials') WHERE name='owner_session_id'").get()) {
    db.exec('ALTER TABLE slot_materials ADD COLUMN owner_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE');
  }
}
export interface PhotoSession {
  id:string; event_key:string; date:string; number:number; slot_id:string; kind:'manual_test'|'guest';
  snapshot:string; input_id:string|null; input_sha256:string|null; state:string; created_at:number; ready_at:number|null;
  error_code:string|null; result_path:string|null; result_mime:string|null; result_size:number|null; width:number|null; height:number|null;
}
export const eventSetupSchema = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('check')}),z.strictObject({action:z.literal('skip')}),
  z.strictObject({action:z.literal('save'),name:z.string().trim().min(1).max(120),
    location:z.string().trim().min(1).max(160),participantRange:z.enum(['0–50','50–100','100–300','300–1000'])})
]);
export function photoDate(time = Date.now()) {
  return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Novosibirsk',year:'numeric',month:'2-digit',day:'2-digit'}).format(time);
}
export function getSession(db:Database.Database,id:string) {
  return db.prepare<[string],PhotoSession>('SELECT s.* FROM sessions s JOIN events e ON e.key=s.event_key WHERE s.id=? AND e.deleting=0').get(id);
}
function nextNumber(db:Database.Database,key:string) {
  return (db.prepare('INSERT INTO counters(key,value) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=value+1 RETURNING value').get(key) as {value:number}).value;
}
export function enqueuePhoto(db:Database.Database,id:string,time=Date.now()) {
  db.prepare('INSERT INTO jobs(session_id,created_at,input_token,reference_token) VALUES(?,?,?,?)').run(id,time,secret(),secret());
  db.prepare("UPDATE sessions SET state='submit_pending' WHERE id=?").run(id);
}
export function startSession(ctx:PhotoContext,slotId:string,requestId:string,kind:PhotoSession['kind'],setup?:z.infer<typeof eventSetupSchema>,draft?:unknown) {
  const {db}=ctx;
  return db.transaction(()=>{
    const old = db.prepare<[string],PhotoSession>('SELECT * FROM sessions WHERE start_request_id=?').get(requestId);
    if(old) {
      if (slotId!==old.slot_id || kind!==old.kind) throw httpError(409,'Ключ запуска принадлежит другой сессии');
      if(!getSession(db,old.id)) throw httpError(404,'Мероприятие недоступно');
      return {created:false,session:old};
    }
    const savedSlot=readSlot(db,slotId);
    if(!savedSlot || (kind==='guest' && !savedSlot.visible)) throw httpError(404,'Сюжет недоступен');
    const {id:ignoredSlotId,...savedConfig}=savedSlot;
    const slot=validateSlot(ctx,kind==='manual_test' && draft!==undefined ? draft : savedConfig);
    if(kind==='manual_test' && !slot.testPhotoId) throw httpError(409,'Сохраните тестовый JPEG');
    const now=(ctx.now ?? Date.now)(),date=photoDate(now);
    let event=db.prepare('SELECT key,setup_complete FROM events WHERE date=? AND closed_at IS NULL AND deleting=0 ORDER BY event_no DESC LIMIT 1').get(date) as {key:string;setup_complete:number}|undefined;
    if(!event?.setup_complete && setup?.action==='check') throw Object.assign(httpError(409,'Создайте мероприятие или пропустите настройку'),{code:'EVENT_SETUP_REQUIRED'});
    if(!event) {
      const eventNo=nextNumber(db,'event:'+date);
      const key=eventNo===1?date:date+'~'+eventNo;
      db.prepare('INSERT INTO events(key,date,event_no,name) VALUES(?,?,?,?)').run(key,date,eventNo,'Session_'+nextNumber(db,'name'));
      event={key,setup_complete:0};
    }
    if(kind==='guest' && !event.setup_complete) {
      if(setup?.action==='save') db.prepare('UPDATE events SET name=?,location=?,participant_range=? WHERE key=?').run(setup.name,setup.location,setup.participantRange,event.key);
      db.prepare('UPDATE events SET setup_complete=1 WHERE key=?').run(event.key);
    }
    const id=randomUUID();
    db.prepare(`INSERT INTO sessions(id,start_request_id,event_key,date,number,slot_id,kind,snapshot,input_id,state,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,'capturing',?)`).run(id,requestId,event.key,date,nextNumber(db,'guest:'+date),slotId,kind,JSON.stringify({...slot,captureSettings:ctx.config.captureSettings ?? defaultCaptureSettings}),kind==='manual_test'?slot.testPhotoId:null,now);
    if(kind==='manual_test') enqueuePhoto(db,id,now);
    return {created:true,session:getSession(db,id)!};
  }).immediate();
}
