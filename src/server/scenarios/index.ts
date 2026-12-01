/** Module contract: Scenarios owns slot configuration, prompt history and immutable media links.
 * Server validates every save against the finite model rules and stored media;
 * updates retain the previous prompt with its model and commit history with config.
 * only Access-verified admin can read/write editor data. Catalog exposes a
 * separate installation-only projection; no provider submission.
 * Source: docs/slot-setup/matrix.md. Editor defaults never rewrite raw legacy slots.
 */
import { materialIds, preparedIds, removeUnusedMaterials } from './cleanup.js';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { compositionKey, recoverPreparedStorage, registerPreparedFiles, stageComposition } from './prepared-storage.js';
import { z } from 'zod';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db.js';
import type { Access } from '../access/index.js';
import { models, slotSchema, videoProblem, wanEditId, wanImageProblem, type ConfiguredSlotInput, type SlotInput, type Slot, type SlotPromptVersion } from '../../shared/scenarios.js';
import { editorSlot, readPreparedComposition, readSlot } from './store.js';
import { registerCatalog } from './catalog.js';
import { registerTemplateVideos } from './templates.js';
import { registerCaptureGuides } from './guides.js';
import { HttpError } from '../errors.js';
import { inspectMedia, readMedia, readTestPhoto, registerMedia } from './media.js';

function recentPrompts(history: SlotPromptVersion[], ...configs: Pick<SlotInput, 'model' | 'prompt'>[]) {
  const versions = configs.flatMap(({ model, prompt }) => {
    const text = prompt?.trim();
    return text ? [{ model, prompt: text }] : [];
  });
  const unique = new Map<string, SlotPromptVersion>();
  for (const version of [...versions, ...history]) {
    const key = JSON.stringify([version.model, version.prompt]);
    if (!unique.has(key)) unique.set(key, version);
  }
  return [...unique.values()].slice(0, 10);
}

export function registerScenarios(app: FastifyInstance, db: DB, dataDir: string, access: Access, templateVideosDir: string | undefined, testVideoDir: string, warm?: (slot: SlotInput) => void, discard?: (url: string) => Promise<boolean>) {
  recoverPreparedStorage(db, dataDir);
  registerMedia(app, db, dataDir, access);
  registerCatalog(app, db, dataDir, access);
  registerTemplateVideos(app, db, dataDir, access, templateVideosDir);
  registerCaptureGuides(app, db, dataDir, access);
  const selectPromptHistory = db.prepare<[string], string>('SELECT prompt_history FROM slots WHERE id=?').pluck();
  const readPromptHistory = db.transaction((id: string) => {
    const slot = readSlot(db, id);
    return recentPrompts(JSON.parse(selectPromptHistory.get(id)!), slot);
  });
  function ensureNewSlot(id: string) {
    if (db.prepare('SELECT 1 FROM slots WHERE id=?').get(id)) throw new HttpError(409, 'SLOT_EXISTS', 'Сюжет с этим ID уже существует');
  }
  async function saveSlot(id: string, slot: ConfiguredSlotInput, create: boolean) {
    if (create) ensureNewSlot(id);
    const previous = create ? undefined : readSlot(db, id);
    const reusable = previous && slot.composition && compositionKey(previous) === compositionKey(slot)
      ? readPreparedComposition(db, id) : undefined;
    const fps = reusable ? undefined : await checkSourceVideos(slot);
    validateMaterials(slot, id, fps, previous);
    const { prepared, files } = reusable ? { prepared: reusable, files: [] } : await stageComposition(db, dataDir, testVideoDir, slot);
    let replaced: string[];
    try {
      replaced = db.transaction(() => {
        // Preparation runs outside the write lock. The current slot or an unpinned input may have been deleted.
        const latest = create ? undefined : readSlot(db, id);
        if (create) ensureNewSlot(id);
        validateMaterials(slot, id, fps, latest);
        const before = latest && readPreparedComposition(db, id);
        registerPreparedFiles(db, files);
        const manifest = prepared ? JSON.stringify(prepared) : null;
        if (latest) {
          const history = recentPrompts(JSON.parse(selectPromptHistory.get(id)!), slot, latest);
          db.prepare('UPDATE slots SET config=?,prompt_history=?,prepared=? WHERE id=?').run(JSON.stringify(slot), JSON.stringify(history), manifest, id);
        } else {
          db.prepare('INSERT INTO slots(id,config,prepared) VALUES (?,?,?)').run(id, JSON.stringify(slot), manifest);
        }
        return reusable ? [] : preparedIds(before);
      }).immediate();
    } catch (error) {
      await Promise.all(files.map(file => rm(join(dataDir, 'media', file.path), { force: true })));
      throw error;
    }
    if (replaced.length) {
      try { removeUnusedMaterials(db, dataDir, replaced); }
      catch { app.log.warn({ slotId: id }, 'Очистка прежних материалов монтажа продолжится при запуске'); }
    }
    if (!slot.simulateGeneration) warm?.(slot);
    return { ...slot, id };
  }
  // Read geometry and FPS from the immutable files, including media imported by older releases.
  async function checkSourceVideos(slot: ConfiguredSlotInput) {
    if (slot.composition) {
      const ids = [slot.videoId, slot.composition.introId, slot.composition.outroId];
      const clips = await Promise.all(ids.map(async id => {
        if (!id) return;
        const media = readMedia(db, id);
        if (media.kind !== 'video' || media.mime !== 'video/mp4') throw new HttpError(400, 'INVALID_MEDIA', 'Все части для монтажа должны быть видео MP4');
        const clip = await inspectMedia(join(dataDir, 'media', media.path), media.mime, false, true);
        const ratio = clip.displayRatio!;
        if (!(slot.orientation === 'portrait' ? ratio < 1 : ratio > 1)) throw new HttpError(400, 'VIDEO_ORIENTATION', 'Ориентация фрагмента не соответствует настройкам слота');
        return clip;
      }));
      const [w, h] = (slot.aspectRatio ?? '').split(':').map(Number);
      const ratio = w && h ? w / h : clips.find(clip => clip)?.displayRatio;
      if (ratio && clips.some(clip => clip && Math.abs(clip.displayRatio! / ratio - 1) > 1e-8)) throw new HttpError(400, 'VIDEO_RATIO', 'Для монтажа нужны фрагменты с одинаковым соотношением сторон, соответствующим настройкам слота');
      return clips[0]?.fps;
    }
    if (slot.model !== wanEditId || !slot.videoId) return;
    const media = readMedia(db, slot.videoId);
    if (media.kind === 'video') return (await inspectMedia(join(dataDir, 'media', media.path), media.mime)).fps;
  }
  function validateMaterials(slot: ConfiguredSlotInput, slotId: string, fps?: number, previous?: Slot) {
    const image = (id: string) => { if (readMedia(db, id).kind !== 'image') throw new HttpError(400, 'INVALID_MEDIA', 'Выберите изображение'); };
    image(slot.thumbnailId);
    slot.referenceIds.forEach(image);
    if (slot.composition) {
      const { introId, outroId, watermarkId, musicId } = slot.composition;
      // Recheck membership inside the write transaction after asynchronous probing.
      for (const id of [introId, outroId]) if (id) readMedia(db, id);
      if (watermarkId) image(watermarkId);
      if (musicId && readMedia(db, musicId).kind !== 'audio') throw new HttpError(400, 'INVALID_MEDIA', 'Для фоновой музыки выберите MP3 или WAV');
    }
    if (slot.model === wanEditId) {
      for (const id of [...slot.referenceIds, ...(slot.testPhotoIds ?? []), ...(slot.testPhotoId ? [slot.testPhotoId] : [])]) {
        const problem = wanImageProblem(readMedia(db, id));
        if (problem) throw new HttpError(400, 'MODEL_LIMIT', problem);
      }
    }
    if (slot.testPhotoId) readTestPhoto(db, slot.testPhotoId);
    slot.testPhotoIds?.forEach(id => readTestPhoto(db, id));
    if (slot.demoId && readMedia(db, slot.demoId).kind !== 'video') throw new HttpError(400, 'INVALID_MEDIA', 'Демоматериал должен быть видео');
    if (slot.videoId) {
      const media = readMedia(db, slot.videoId);
      const grandfathered = !media.template_slot_id && previous?.videoId === slot.videoId;
      if (!grandfathered && (media.template_slot_id !== slotId || media.template_orientation !== slot.orientation)) throw new HttpError(400, 'TEMPLATE_VIDEO_MISMATCH', 'Используйте шаблонный ролик этого сюжета и выбранной ориентации');
      const problem = videoProblem(models.find(m => m.id === slot.model)!, { ...media, fps });
      if (problem) throw new HttpError(400, 'MODEL_LIMIT', problem);
      if (!(slot.orientation === 'portrait' ? media.height > media.width : media.width > media.height)) throw new HttpError(400, 'VIDEO_ORIENTATION', 'Ориентация определяется исходным видео; выберите соответствующий исходник');
    }
  }
  app.get('/api/admin/models', { preHandler: access.requireAdmin }, () => models);
  app.get('/api/admin/slots', { preHandler: access.requireAdmin }, () => {
    const rows = db.prepare('SELECT id,config FROM slots WHERE deleted=0 ORDER BY rowid').all() as { id: string; config: string }[];
    return rows.map(row => editorSlot(db, { simulateGeneration: false, ...JSON.parse(row.config), id: row.id }));
  });
  app.get<{ Params: { id: string } }>('/api/admin/slots/:id', { preHandler: access.requireAdmin }, request => editorSlot(db, readSlot(db, request.params.id)));
  app.get<{ Params: { id: string } }>('/api/admin/slots/:id/prompt-history', { preHandler: access.requireAdmin }, request => readPromptHistory(request.params.id));
  app.delete<{ Params: { id: string } }>('/api/admin/slots/:id', { preHandler: [access.requireAdmin, access.requireOrigin] }, async (request, reply) => {
    const row = db.prepare('SELECT config,prepared FROM slots WHERE id=?').get(request.params.id) as {config:string; prepared:string | null} | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', 'Сюжет не найден');
    // Keep the parent ID of historical sessions. Their snapshots own their media.
    db.prepare('UPDATE slots SET deleted=1 WHERE id=?').run(request.params.id);
    const urls = removeUnusedMaterials(db, dataDir, [...materialIds(JSON.parse(row.config)), ...preparedIds(row.prepared ? JSON.parse(row.prepared) : undefined)]);
    for (const url of urls) await discard?.(url);
    return reply.code(204).send();
  });
  app.patch<{ Params: { id: string } }>('/api/admin/slots/:id/visibility', { preHandler: [access.requireAdmin, access.requireOrigin] }, (request, reply) => {
    const { visible } = z.object({ visible: z.boolean() }).strict().parse(request.body);
    const updated = db.prepare("UPDATE slots SET config=json_set(config, '$.visible', json(?)) WHERE deleted=0 AND id=?")
      .run(JSON.stringify(visible), request.params.id);
    if (!updated.changes) throw new HttpError(404, 'NOT_FOUND', 'Сюжет не найден');
    return reply.code(204).send();
  });
  app.post('/api/admin/slots', { preHandler: [access.requireAdmin, access.requireOrigin] }, async (request, reply) => {
    const { id = randomUUID(), ...body } = z.object({ id: z.string().uuid().optional() }).passthrough().parse(request.body);
    return reply.code(201).send(await saveSlot(id, slotSchema.parse(body), true));
  });
  app.put<{ Params: { id: string } }>('/api/admin/slots/:id', { preHandler: [access.requireAdmin, access.requireOrigin] }, request =>
    saveSlot(request.params.id, slotSchema.parse(request.body), false));
}
