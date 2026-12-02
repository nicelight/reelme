/** Owns the editor's SQLite rows and immutable input media. A slot update
 * replaces only its configuration; earlier sessions may still hold old IDs. */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import sharp from 'sharp';
import { photoModels, slotConfigSchema, type PhotoSlot, type SlotConfig } from '../shared/slots.js';
import { httpError, type PhotoContext } from './context.js';

const maxBytes = 20 * 1024 * 1024;
const maxPixels = 40_000_000;
const imageFormats = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
} as const;

export interface Material {
  id: string;
  path: string;
  mime: string;
  width: number;
  height: number;
}

export function initSlots(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS slot_materials (
      id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, mime TEXT NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS slots (
      id TEXT PRIMARY KEY, config TEXT NOT NULL
    );
  `);
}


export function readMaterial(db: Database.Database, id: string) {
  return db.prepare<[string], Material>('SELECT * FROM slot_materials WHERE id=?').get(id);
}

function parseSlot(row: { id: string; config: string }): PhotoSlot {
  return { ...JSON.parse(row.config) as SlotConfig, id: row.id };
}

export function readSlot(db: Database.Database, id: string): PhotoSlot | undefined {
  const row = db.prepare<[string], {id: string; config: string}>('SELECT id, config FROM slots WHERE id=?').get(id);
  return row && parseSlot(row);
}

function readEditorMaterial(db: Database.Database, id: string) {
  return db.prepare<[string], Material>('SELECT * FROM slot_materials WHERE id=? AND owner_session_id IS NULL').get(id);
}

export function validateSlot(ctx: PhotoContext, input: unknown): SlotConfig {
  const result = slotConfigSchema.safeParse(input);
  if (!result.success) throw httpError(400, 'Проверьте описание, промпт, материалы и параметры модели');
  const slot = result.data;
  for (const key of ['coverId', 'referenceId', 'testPhotoId'] as const) {
    const id = slot[key];
    if (id === null) continue;
    const material = readEditorMaterial(ctx.db, id);
    if (!material || !existsSync(join(ctx.config.dataDir, material.path))) {
      throw httpError(400, 'Материал слота недоступен');
    }
    if (key === 'testPhotoId' && material.mime !== 'image/jpeg') {
      throw httpError(400, 'Для тестовой съёмки нужен JPEG');
    }
  }
  return slot;
}

async function readUpload(request: FastifyRequest) {
  if (!request.isMultipart()) throw httpError(400, 'Передайте изображение в поле file');
  let bytes: Buffer | undefined;
  const limits = { files: 1, fields: 0, parts: 2, fileSize: maxBytes + 1 };
  for await (const part of request.parts({ limits })) {
    if (part.type !== 'file' || part.fieldname !== 'file' || bytes) {
      throw httpError(400, 'Передайте одно изображение в поле file');
    }
    bytes = await part.toBuffer();
    if (part.file.truncated || bytes.length > maxBytes) throw httpError(413, 'Изображение больше 20 MiB');
  }
  if (!bytes?.length) throw httpError(400, 'Выберите изображение');
  return bytes;
}

async function inspect(bytes: Buffer) {
  try {
    const image = sharp(bytes, { limitInputPixels: maxPixels, failOn: 'warning' });
    const { format, width, height, pages } = await image.metadata();
    if (format !== 'jpeg' && format !== 'png' && format !== 'webp') throw new Error();
    if (!width || !height || width * height > maxPixels || (pages ?? 1) > 1) throw new Error();
    await image.stats();
    return { mime: imageFormats[format], width, height, extension: format };
  } catch {
    throw httpError(400, 'Нужен корректный JPEG, PNG или WebP до 40 мегапикселей');
  }
}

/** Write a fresh immutable file before publishing its metadata in the caller's transaction. */
export async function storeUpload(dataDir: string, request: FastifyRequest, sessionId?: string): Promise<Material & {sha256: string | null}> {
  const bytes = await readUpload(request);
  const { extension, ...info } = await inspect(bytes);
  if (sessionId && info.mime !== 'image/jpeg') throw httpError(400, 'Для съёмки нужен JPEG');
  const id = randomUUID();
  const path = sessionId ? join('media', 'captures', sessionId, id + '.jpeg') : join('media', id + '.' + extension);
  const absolute = join(dataDir, path);
  if (sessionId) await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  const output = await open(absolute, 'wx', 0o600);
  try {
    try { await output.writeFile(bytes); } finally { await output.close(); }
  } catch (err) {
    await rm(absolute, { force: true });
    throw err;
  }
  return { id, path, ...info, sha256: sessionId ? createHash('sha256').update(bytes).digest('hex') : null };
}

export function insertMaterial(db: Database.Database, media: Material, owner: string | null) {
  db.prepare('INSERT INTO slot_materials(id,path,mime,width,height,owner_session_id) VALUES(?,?,?,?,?,?)')
    .run(media.id, media.path, media.mime, media.width, media.height, owner);
}

export function registerSlots(ctx: PhotoContext) {
  const { app, db, admin, config } = ctx;
  const options = { preHandler: admin };
  app.get('/api/admin/models', options, async () => ({ models: photoModels }));

  app.post('/api/admin/slot-media', options, async (request, reply) => {
    const material = await storeUpload(config.dataDir, request);
    try {
      insertMaterial(db, material, null);
    } catch (err) {
      await rm(join(config.dataDir, material.path), { force: true });
      throw err;
    }
    const { id, mime, width, height } = material;
    return reply.code(201).send({ id, mime, width, height });
  });

  app.get<{ Params: {id: string} }>('/api/admin/slot-media/:id', options, async (request, reply) => {
    const media = readEditorMaterial(db, request.params.id);
    if (!media || !existsSync(join(config.dataDir, media.path))) throw httpError(404, 'Материал не найден');
    return reply.type(media.mime).header('Content-Disposition', 'inline').header('Cache-Control', 'private, no-store')
      .send(createReadStream(join(config.dataDir, media.path)));
  });

  app.get('/api/admin/slots', options, async () => {
    const rows = db.prepare<[], {id: string; config: string}>('SELECT id, config FROM slots ORDER BY rowid').all();
    return { slots: rows.map(parseSlot) };
  });
  app.get<{ Params: {id: string} }>('/api/admin/slots/:id', options, async request => {
    const data = readSlot(db, request.params.id);
    if (!data) throw httpError(404, 'Фотослот не найден');
    return data;
  });
  app.post('/api/admin/slots', options, async (request, reply) => {
    const data = validateSlot(ctx, request.body);
    const id = randomUUID();
    db.prepare('INSERT INTO slots(id,config) VALUES(?,?)').run(id, JSON.stringify(data));
    return reply.code(201).send({ id, ...data });
  });
  app.put<{ Params: {id: string} }>('/api/admin/slots/:id', options, async request => {
    const id = request.params.id;
    if (!readSlot(db, id)) throw httpError(404, 'Фотослот не найден');
    const data = validateSlot(ctx, request.body);
    db.prepare('UPDATE slots SET config=? WHERE id=?').run(JSON.stringify(data), id);
    return { id, ...data };
  });
}
