/** A committed deleting flag closes all capabilities before I/O. The event and
 * its session/material ownership rows remain until local deletion completes. */
import { rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { isFalModel } from '../../shared/slots.js';
import type { PhotoContext } from '../context.js';
import { falOutputUrl } from '../providers/fal.js';
import { photoDate } from './store.js';

export interface PhotoCleanupOptions {
  intervalMs?: number;
  deleteOutput?: (url: string) => Promise<void>;
}

function editorIds(json: string) {
  const slot = JSON.parse(json);
  return [slot.coverId,slot.referenceId,slot.testPhotoId].filter((id): id is string => typeof id === 'string');
}

export function registerCleanup(ctx: PhotoContext, options: PhotoCleanupOptions = {}) {
  const {db, config, app} = ctx;
  const now = ctx.now ?? Date.now;
  const falKey = process.env.PHOTO_FAL_KEY;
  const remote = options.deleteOutput ?? (falKey ? async (url: string) => {
    const response = await fetch('https://rest.fal.ai/storage/files/delete', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(30_000),
      headers:{Authorization:'Key ' + falKey, 'Content-Type':'application/json'}, body:JSON.stringify({file_url:url}),
    });
    if (!response.ok && response.status !== 404) throw new Error('CDN не подтвердил удаление');
  } : undefined);
  async function discardOutput(model: string,url: string,eventKey: string) {
    if (!isFalModel(model)) return;
    if (db.prepare('SELECT 1 FROM jobs j JOIN sessions s ON s.id=j.session_id WHERE j.result_url=? AND s.event_key<>?').get(url,eventKey)) return;
    try {
      const knownUrl = falOutputUrl(url);
      if (!remote) throw new Error('Нет ключа fal Photo');
      await remote(knownUrl);
    } catch {
      app.log.warn({eventKey},'Удаление файла с CDN fal не подтверждено');
    }
  }

  function mediaFile(path: string) {
    const full = resolve(config.dataDir,path);
    if (!full.startsWith(resolve(config.dataDir,'media') + sep)) throw new Error('Файл мероприятия вне каталога media');
    return full;
  }
  const finish = db.transaction((key: string, candidates: Set<string>) => {
    db.prepare('DELETE FROM events WHERE key=? AND deleting=1').run(key);
    if (!candidates.size) return;
    // No asynchronous work between the last reference check and unlink. A concurrent
    // slot save cannot acquire an editor asset during its removal.
    for (const row of db.prepare<[],{config:string}>('SELECT config FROM slots').iterate()) {
      editorIds(row.config).forEach(id=>candidates.delete(id));
    }
    for (const row of db.prepare<[],{snapshot:string;input_id:string|null}>('SELECT snapshot,input_id FROM sessions').iterate()) {
      editorIds(row.snapshot).forEach(id=>candidates.delete(id));
      if (row.input_id) candidates.delete(row.input_id);
    }
    for (const id of candidates) {
      const media = db.prepare<[string],{path:string}>('SELECT path FROM slot_materials WHERE id=? AND owner_session_id IS NULL').get(id);
      if (!media) continue;
      rmSync(mediaFile(media.path),{force:true});
      db.prepare('DELETE FROM slot_materials WHERE id=?').run(id);
    }
  });
  async function clean(key: string) {
    const sessions = db.prepare<[string],{id:string;snapshot:string;result_url:string|null;result_path:string|null;input_id:string|null}>(`
      SELECT s.id,s.snapshot,s.result_path,j.result_url,s.input_id FROM sessions s LEFT JOIN jobs j ON j.session_id=s.id
      WHERE s.event_key=?`).all(key);
    const candidates = new Set<string>();
    const urls = new Set<string>();
    for (const session of sessions) {
      const ids = editorIds(session.snapshot);
      ids.forEach(id=>candidates.add(id));
      if (session.input_id) candidates.add(session.input_id);
      if (session.result_url && !urls.has(session.result_url)) {
        await discardOutput(JSON.parse(session.snapshot).model,session.result_url,key);
        urls.add(session.result_url);
      }
      if (!/^[A-Za-z0-9_-]+$/.test(session.id)) throw new Error('Некорректный идентификатор фотосессии');
      const owned = db.prepare<[string],{path:string}>('SELECT path FROM slot_materials WHERE owner_session_id=?').all(session.id);
      if (session.result_path) owned.push({path:session.result_path});
      for (const {path} of owned) await rm(mediaFile(path),{force:true});
      for (const group of ['captures','results']) {
        await rm(join(config.dataDir,'media',group,session.id),{force:true,recursive:true});
      }
    }
    finish.immediate(key,candidates);
  }

  const running = new Map<string,Promise<void>>();
  let tail: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  function remove(key: string) {
    const existing = running.get(key);
    if (existing) return existing;
    db.prepare('UPDATE events SET deleting=1 WHERE key=?').run(key);
    const action = tail.then(()=>clean(key)).finally(()=>running.delete(key));
    running.set(key,action);
    tail = action.catch(()=>app.log.error({eventKey:key},'Очистка фотомероприятия будет повторена'));
    return action;
  }
  function sweep() {
    if (stopped) return;
    const date = photoDate(now());
    const cutoff = new Date(Date.parse(date+'T00:00:00Z') - 14 * 86_400_000).toISOString().slice(0,10);
    const events = db.prepare<[string],{key:string}>('SELECT key FROM events WHERE deleting=1 OR date<? ORDER BY date,event_no').all(cutoff);
    for (const {key} of events) void remove(key).catch(()=>{});
    timer = setTimeout(sweep, options.intervalMs ?? 3_600_000);
    timer.unref();
  }
  app.addHook('onReady',async ()=>{sweep();});
  app.addHook('onClose',async ()=>{stopped=true;clearTimeout(timer);await tail;});
  return {remove,discardOutput};
}
