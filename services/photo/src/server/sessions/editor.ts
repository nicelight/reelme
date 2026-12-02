// Test status and result links always name a particular session and are authorized afresh.
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { httpError, type PhotoContext } from '../context.js';
import { getSession, startSession, type PhotoSession } from './store.js';
import { readMaterial } from '../slots.js';

function status(s:PhotoSession) {
  const result = s.state==='ready' ? {mime:s.result_mime,url:`/photo/api/admin/slots/${s.slot_id}/results/${s.id}/image`} : null;
  return {sessionId:s.id,state:s.state,result,errorCode:s.error_code};
}
export function registerEditorTests(ctx:PhotoContext,wake:()=>void) {
  const {app,db,config,admin}=ctx;
  const auth={preHandler:admin};
  app.post<{Params:{id:string}}>('/api/admin/slots/:id/test-generations',auth,async(req,reply)=>{
    // Resolve an existing key before validating a newly supplied draft.
    const {startRequestId,draft}=z.strictObject({startRequestId:z.uuid(),draft:z.unknown().optional()}).parse(req.body);
    const {session,created}=startSession(ctx,req.params.id,startRequestId,'manual_test',undefined,draft);
    if(created) wake();
    return reply.code(created?201:200).send(status(session));
  });
  app.get<{Params:{id:string;sessionId:string}}>('/api/admin/slots/:id/sessions/:sessionId',auth,async req=>{
    const row=getSession(db,req.params.sessionId);
    if(!row || row.slot_id!==req.params.id || row.kind!=='manual_test') throw httpError(404,'Тест не найден');
    return status(row);
  });
  app.get<{Params:{id:string;sessionId:string}}>('/api/admin/slots/:id/results/:sessionId/image',auth,async(req,reply)=>{
    const row=getSession(db,req.params.sessionId);
    if(!row || row.slot_id!==req.params.id || row.state!=='ready' || !row.result_path || !existsSync(join(config.dataDir,row.result_path))) throw httpError(404,'Фото недоступно');
    return reply.type(row.result_mime!).header('Content-Disposition','inline').send(createReadStream(join(config.dataDir,row.result_path)));
  });
  app.get<{Params:{id:string}}>('/api/admin/slots/:id/latest-result',auth,async req=>{
    const row=db.prepare<[string], PhotoSession>(`SELECT s.* FROM sessions s JOIN events e ON e.key=s.event_key WHERE slot_id=? AND state='ready' AND e.deleting=0 ORDER BY ready_at DESC,s.rowid DESC LIMIT 1`).get(req.params.id);
    if(!row) return {result:null};
    return {result:status(row).result,sessionId:row.id,submittedAt:row.created_at,readyAt:row.ready_at,elapsedMs:row.ready_at!-row.created_at};
  });
  app.get<{Params:{token:string}}>('/provider-media/:token',async(req,reply)=>{
    const {token}=req.params;
    const row=db.prepare(`SELECT j.input_token,s.input_id,s.snapshot FROM jobs j JOIN sessions s ON s.id=j.session_id JOIN events e ON e.key=s.event_key
      WHERE (j.input_token=? OR j.reference_token=?) AND e.deleting=0 AND s.state IN ('submit_pending','observing','preparing')`).get(token,token) as {input_token:string;input_id:string;snapshot:string}|undefined;
    if(!row) throw httpError(404,'Файл недоступен');
    const id=token===row.input_token?row.input_id:JSON.parse(row.snapshot).referenceId;
    const material=id && readMaterial(db,id);
    if(!material || !existsSync(join(config.dataDir,material.path))) throw httpError(404,'Файл недоступен');
    return reply.type(material.mime).send(createReadStream(join(config.dataDir,material.path)));
  });
}
