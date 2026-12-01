/** Save-time composition assets. Only server-assigned UUIDs become session inputs.
 * Files and their slot manifest are published together in the caller's SQL transaction. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isTestVideo, type ConfiguredSlotInput, type Media, type SlotInput } from '../../shared/scenarios.js';
import type { DB } from '../db.js';
import { HttpError } from '../errors.js';
import { inspectMedia, readMedia } from './media.js';
import { removeUnusedMaterials } from './cleanup.js';
import { prepareComposition } from './prepare-composition.js';

type PreparedFile = Media & { path: string };
const types = {
  introId: 'video/quicktime', outroId: 'video/quicktime', watermarkId: 'image/png', musicId: 'audio/wav', sourceAudioId: 'audio/wav',
} as const;

export function compositionKey(slot: SlotInput) {
  return JSON.stringify([slot.videoId, slot.orientation, slot.model, slot.resolution, slot.duration, slot.aspectRatio,
    isTestVideo(slot), slot.composition]);
}

// The single ReelMe server can exit between creating a file and committing the slot.
export function recoverPreparedStorage(db: DB, dataDir: string) {
  const root = join(dataDir, 'media', 'prepared');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const rows = db.prepare("SELECT id,path FROM slot_media WHERE owner='prepared'").all() as { id: string; path: string }[];
  // Also finish cleanup if the server stopped just after committing a replacement.
  if (rows.length) removeUnusedMaterials(db, dataDir, rows.map(row => row.id));
  const registered = new Set(rows.map(row => row.path));
  for (const name of readdirSync(root)) {
    if (/^[\da-f-]{36}$/.test(name) && !registered.has(join('prepared', name))) rmSync(join(root, name), { force: true });
  }
}

export async function stageComposition(db: DB, dataDir: string, testVideoDir: string, slot: ConfiguredSlotInput) {
  const files: PreparedFile[] = [];
  if (!slot.composition || !slot.videoId) return { prepared: undefined, files };
  const mediaDir = join(dataDir, 'media');
  const path = (id: string) => join(mediaDir, readMedia(db, id).path);
  const { introId, outroId, watermarkId, musicId } = slot.composition;
  const paths = {
    source: path(slot.videoId), intro: introId && path(introId), outro: outroId && path(outroId),
    watermark: watermarkId && path(watermarkId), music: musicId && path(musicId),
    testVideoPath: isTestVideo(slot) ? join(testVideoDir, slot.orientation + '.mp4') : undefined,
  };
  const outputs: { id: string; path: string; mime: string }[] = [];
  try {
    const prepared = await prepareComposition(slot, paths, key => {
      const id = randomUUID();
      const relative = join('prepared', id);
      outputs.push({ id, path: relative, mime: types[key] });
      return { id, path: join(mediaDir, relative) };
    });
    for (const output of outputs) {
      const absolute = join(mediaDir, output.path);
      const media = await inspectMedia(absolute, output.mime);
      files.push({ ...media, ...output, size: (await stat(absolute)).size });
    }
    return { prepared, files };
  } catch (error) {
    await Promise.all(outputs.map(output => rm(join(mediaDir, output.path), { force: true })));
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, 'COMPOSITION_PREPARE_FAILED', 'Не удалось подготовить фрагменты, знак или звук для монтажа. Проверьте материалы и повторите сохранение.');
  }
}

export function registerPreparedFiles(db: DB, files: PreparedFile[]) {
  if (!files.length) return;
  const insert = db.prepare("INSERT INTO slot_media (id,path,kind,mime,size,duration,width,height,owner) VALUES (?,?,?,?,?,?,?,?,'prepared')");
  for (const file of files) insert.run(file.id, file.path, file.kind, file.mime, file.size, file.duration ?? null, file.width, file.height);
}
