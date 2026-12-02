/** Installation-only guest catalog and one-position capture.
 * A candidate JPEG is immutable on disk. The transaction rechecks the event and
 * capture state after the upload, so a late retake cannot change a queued job. */
import { createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { defaultCaptureSettings } from '../../shared/capture-settings.js';
import { httpError, type PhotoContext } from '../context.js';
import { insertMaterial, readMaterial, readSlot, storeUpload, validateSlot, type Material } from '../slots.js';
import { enqueuePhoto, eventSetupSchema, getSession, startSession, type PhotoSession } from './store.js';

function catalogEntry(ctx: PhotoContext, id: string) {
  const slot = readSlot(ctx.db, id);
  if (!slot?.visible || !slot.coverId) return;
  const { id: slotId, ...config } = slot;
  try {
    validateSlot(ctx, config);
  } catch (error) {
    if ((error as {statusCode?:number}).statusCode === 400) return;
    throw error;
  }
  return { card: { id: slotId, description: slot.description, coverUrl: '/photo/api/catalog/' + slotId + '/cover?v=' + slot.coverId }, coverId: slot.coverId };
}

function status(session: PhotoSession) {
  const snapshot = JSON.parse(session.snapshot);
  const captureSettings = {...defaultCaptureSettings, ...snapshot.captureSettings};
  return {
    sessionId: session.id, date: session.date, number: session.number, state: session.state,
    story: {description: snapshot.description, coverUrl: `/photo/api/capture/sessions/${session.id}/cover`},
    expectedPhotos: 1, posePlan: [{index: 0}], captureSettings,
    acceptedPoseIndices: session.input_id ? [0] : [], acceptedPhotoId: session.input_id, acceptedPhotoSha256: session.input_sha256,
    finalized: session.state !== 'capturing' && session.state !== 'cancelled',
  };
}

export function registerGuestCapture(ctx: PhotoContext, wake: () => void) {
  const {app, db, config, installation} = ctx;
  const auth = {preHandler: installation};
  function entry(id: string) {
    const item = catalogEntry(ctx, id);
    if (!item) throw httpError(404, 'Сюжет недоступен');
    return item;
  }
  function guest(id: string) {
    const session = getSession(db, id);
    if (session?.kind !== 'guest') throw httpError(404, 'Фотосессия недоступна');
    return session;
  }
  function capturing(id: string) {
    const session = guest(id);
    if (session.state !== 'capturing') throw httpError(409, 'Кадр уже подтверждён');
    return session;
  }
  app.get('/api/catalog', auth, async () => {
    const slots = db.prepare<[], {id: string}>('SELECT id FROM slots ORDER BY rowid').all()
      .flatMap(({id}) => catalogEntry(ctx,id)?.card ?? []);
    return {slots};
  });
  app.get<{Params: {id: string}}>('/api/catalog/:id', auth, async req => entry(req.params.id).card);
  app.get<{Params: {id: string}}>('/api/catalog/:id/cover', auth, async (req, reply) => {
    const media = readMaterial(db, entry(req.params.id).coverId)!;
    return reply.type(media.mime).send(createReadStream(join(config.dataDir, media.path)));
  });
  app.post('/api/capture/sessions', auth, async (req, reply) => {
    const {startRequestId, slotId, eventSetup} = z.strictObject({
      startRequestId: z.uuid(), slotId: z.uuid(), eventSetup: eventSetupSchema.optional(),
    }).parse(req.body);
    const {created, session} = startSession(ctx, slotId, startRequestId, 'guest', eventSetup);
    return reply.code(created ? 201 : 200).send(status(session));
  });
  app.get<{Params: {id: string}}>('/api/capture/sessions/:id', auth, async req => status(guest(req.params.id)));

  app.get<{Params: {id: string}}>('/api/capture/sessions/:id/cover', auth, async (req, reply) => {
    const {coverId} = JSON.parse(guest(req.params.id).snapshot);
    const media = coverId && readMaterial(db, coverId);
    if (!media) throw httpError(404, 'Обложка недоступна');
    return reply.type(media.mime).send(createReadStream(join(config.dataDir, media.path)));
  });

  app.post<{Params: {id: string}}>('/api/capture/sessions/:id/cancel', auth, async (req, reply) => {
    db.transaction(() => {
      const session = guest(req.params.id);
      if (session.state === 'cancelled') return;
      if (session.state !== 'capturing') throw httpError(409, 'Кадр уже передан на обработку');
      db.prepare("UPDATE sessions SET state='cancelled' WHERE id=?").run(session.id);
    }).immediate();
    return reply.code(204).send();
  });

  const accept = db.transaction((sessionId: string, media: Material & {sha256: string | null}) => {
    const session = capturing(sessionId);
    const old = session.input_id ? readMaterial(db, session.input_id) : undefined;
    insertMaterial(db, media, sessionId);
    db.prepare('UPDATE sessions SET input_id=?, input_sha256=? WHERE id=?').run(media.id, media.sha256, sessionId);
    if (old) db.prepare('DELETE FROM slot_materials WHERE id=? AND owner_session_id=?').run(old.id, sessionId);
    return { previousPath: old?.path, receipt: status(guest(sessionId)) };
  });
  app.put<{Params: {id: string; position: string}}>('/api/capture/sessions/:id/photos/:position', auth, async req => {
    const {id, position} = req.params;
    if (position !== '0') throw httpError(400, 'В плане съёмки только позиция 0');
    capturing(id);
    const media = await storeUpload(config.dataDir, req, id);
    let result;
    try {
      result = accept.immediate(id, media);
    } catch (error) {
      await rm(join(config.dataDir, media.path), {force: true});
      if (!getSession(db,id)) await rm(join(config.dataDir,'media','captures',id),{recursive:true,force:true});
      throw error;
    }
    if (result.previousPath) await rm(join(config.dataDir, result.previousPath), {force: true});
    return result.receipt;
  });
  app.post<{Params: {id: string}}>('/api/capture/sessions/:id/finalize', auth, async req => {
    const {id} = req.params;
    const {acceptedPhotoSha256} = z.strictObject({acceptedPhotoSha256: z.string().regex(/^[a-f0-9]{64}$/).optional()}).parse(req.body ?? {});
    const result = db.transaction(() => {
      const session = guest(id);
      if (session.state === 'cancelled') throw httpError(409, 'Фотосессия отменена');
      if (!session.input_id) throw httpError(409, 'Сначала передайте кадр');
      if (acceptedPhotoSha256 && acceptedPhotoSha256 !== session.input_sha256) throw httpError(409, 'Принят другой кадр');
      if (session.state !== 'capturing') return {created: false, receipt: status(session)};
      enqueuePhoto(db, id, (ctx.now ?? Date.now)());
      return {created: true, receipt: status(guest(id))};
    }).immediate();
    if (result.created) wake();
    return result.receipt;
  });
}
