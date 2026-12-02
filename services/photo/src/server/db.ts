// Photo owns this SQLite file and its sibling media directory.
import Database from 'better-sqlite3';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { initSessions } from './sessions/store.js';
import { initGallery } from './sessions/gallery.js';
import { initDelivery } from './sessions/delivery.js';
import { initSlots } from './slots.js';

export function openPhotoDatabase(dir: string) {
  if (existsSync(join(dir, 'reelme.sqlite'))) throw new Error('Укажите отдельный каталог данных Photo');
  mkdirSync(join(dir, 'media'), { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, 'photo.sqlite'));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS accounts (
          role TEXT PRIMARY KEY CHECK(role IN ('admin','operator')), password_hash TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_sessions (
          digest TEXT PRIMARY KEY, role TEXT NOT NULL REFERENCES accounts(role), expires_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS installation_keys (id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS capture_settings (
          id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL CHECK(json_valid(settings))
        );
      `);
      initSlots(db);
      initSessions(db);
      initDelivery(db);
      initGallery(db);
    })();
  } catch (error) { db.close(); throw error; }
  return db;
}
