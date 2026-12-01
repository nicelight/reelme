/** Module contract: Scenarios' read boundary for editor, catalog and session
 * snapshots. Snapshot is a new value containing concrete immutable media IDs;
 * no pin/version registry and no writes to Sessions. Only an explicit manual
 * test may snapshot a hidden slot and retain its private test-photo source.
 * Raw legacy records stay distinct from editor defaults. Source: docs/slot-setup/matrix.md. */
import type { DB } from '../db.js';
import { isVideoMode, hasSlotSetup, normalizeSlotForEditor, recastId, retiredKlingEditIds, slotSchema, type Slot } from '../../shared/scenarios.js';
import type { CatalogItem, PreparedComposition, SlotSnapshot } from '../../shared/capture.js';
import { buildPosePlan } from '../../shared/slot-setup.js';
import { HttpError } from '../errors.js';
import { readMedia, readTestPhoto } from './media.js';
import { readCaptureGuides } from './guides.js';

export function readSlot(db: DB, id: string): Slot {
  const row = db.prepare('SELECT config FROM slots WHERE deleted=0 AND id=?').get(id) as { config: string } | undefined;
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Сюжет не найден');
  return { simulateGeneration: false, ...JSON.parse(row.config), id };
}
export function readPreparedComposition(db: DB, id: string): PreparedComposition | undefined {
  const json = db.prepare<[string], string | null>('SELECT prepared FROM slots WHERE id=? AND deleted=0').pluck().get(id);
  return json ? JSON.parse(json) : undefined;
}
export function visibleSlot(db: DB, id: string): Slot {
  const slot = readSlot(db, id);
  if (!slot.visible || !slotReady(slot)) throw new HttpError(404, 'NOT_FOUND', 'Сюжет не найден');
  return slot;
}
export function slotReady(slot: Slot): boolean { return !retiredKlingEditIds.includes(slot.model) && (!isVideoMode(slot.mode) || !!slot.videoId); }
/** Projection only: never save inferred setup back into a legacy row here. */
export function editorSlot(db: DB, slot: Slot): Slot {
  if (hasSlotSetup(slot)) return slot;
  const video = slot.videoId ? readMedia(db, slot.videoId) : undefined;
  const orientation = video && video.height > video.width ? 'portrait' : 'landscape';
  if (retiredKlingEditIds.includes(slot.model)) return { ...slot, participants: 1, photosPerParticipant: 4, orientation };
  return normalizeSlotForEditor(slot, orientation);
}
export function catalogItem(db: DB, slot: Slot): CatalogItem {
  const previewId = isVideoMode(slot.mode) ? slot.videoId : slot.demoId;
  const preview = previewId ? readMedia(db, previewId) : undefined;
  const previewOrientation = preview && preview.width > 0 && preview.height > 0
    ? (preview.height > preview.width ? 'portrait' : 'landscape') : (slot.orientation ?? 'landscape');
  return { id: slot.id, description: slot.description, thumbnailId: slot.thumbnailId, mode: slot.mode, ...(previewId ? { previewId, previewOrientation } : {}) };
}
export function snapshotSlot(db: DB, id: string, manualTest = false): SlotSnapshot {
  const slot = readSlot(db, id);
  if (!manualTest && !slot.visible) throw new HttpError(404, 'NOT_FOUND', 'Сюжет не найден');
  if (retiredKlingEditIds.includes(slot.model)) throw new HttpError(400, 'MODEL_RETIRED', 'Модель снята с выбора. Выберите другую модель в редакторе сюжета.');
  if (!slotReady(slot)) throw new HttpError(400, 'TEMPLATE_VIDEO_REQUIRED', 'Для запуска нужен шаблонный ролик слота');
  const configured = hasSlotSetup(slot);
  if (configured) { const { id: _id, ...input } = slot; slotSchema.parse(input); }
  const posePlan = configured ? buildPosePlan(slot, readCaptureGuides(db)) : undefined;
  const { id: slotId, description, comment, thumbnailId, demoId, testPhotoId, testPhotoIds, visible: _visible, ...generation } = slot;
  if (manualTest) {
    if (posePlan) {
      if (!testPhotoIds || testPhotoIds.length !== posePlan.length) throw new HttpError(400, 'TEST_PHOTOS_REQUIRED', 'Добавьте отдельное тестовое фото для каждого кадра');
      testPhotoIds.forEach(id => readTestPhoto(db, id));
    } else {
      if (!testPhotoId) throw new HttpError(400, 'TEST_PHOTO_REQUIRED', 'Сохраните тестовую фотографию JPEG');
      readTestPhoto(db, testPhotoId);
    }
  }
  const preparedComposition = generation.mode === 'multiV2V' ? readPreparedComposition(db, id) : undefined;
  return {
    ...(preparedComposition ? { preparedComposition } : {}),
    ...(comment ? { comment } : {}),
    slotId, description, thumbnailId, ...(demoId ? { demoId } : {}), ...(manualTest ? posePlan ? { testPhotoIds: [...testPhotoIds!] } : { testPhotoId } : {}),
    expectedPhotos: posePlan?.length ?? (generation.model === recastId ? 1 : 4),
    ...(posePlan ? { posePlan } : {}),
    generation,
  };
}
