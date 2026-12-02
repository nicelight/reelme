// Re-running setup preserves accounts, sessions and the key already paired with the booth.
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openPhotoDatabase } from './db.js';
import { passwordHash, secret, digest } from './credentials.js';
import type { PhotoConfig } from './config.js';

export async function setupPhoto(config: PhotoConfig, initial: {adminPassword?: string; operatorPassword?: string}) {
  const db = openPhotoDatabase(config.dataDir);
  try {
    const accounts = new Map<string,string>();
    for (const role of ['admin','operator'] as const) {
      if (db.prepare('SELECT 1 FROM accounts WHERE role=?').get(role)) continue;
      const value = initial[role === 'admin' ? 'adminPassword' : 'operatorPassword'];
      if (!value || value.length < 12 || value.length > 256) throw new Error('Начальный пароль ' + role + ' должен содержать от 12 до 256 символов');
      accounts.set(role, await passwordHash(value));
    }
    db.transaction(() => {
      const keyFile = join(config.dataDir, 'installation-key.txt');
      const existing = db.prepare('SELECT digest FROM installation_keys WHERE id=1').get() as {digest:string} | undefined;
      let key: string;
      try { key = readFileSync(keyFile, 'utf8').trim(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || existing) throw error;
        key = secret();
        const fd = openSync(keyFile, 'wx', 0o600);
        try { writeFileSync(fd, key + '\n'); } finally { closeSync(fd); }
      }
      if (!/^[\w-]{43}$/.test(key) || (existing && existing.digest !== digest(key))) throw new Error('Ключ установки не соответствует каталогу Photo');
      db.prepare('INSERT OR IGNORE INTO installation_keys VALUES(1,?)').run(digest(key));
      for (const [role, hash] of accounts) db.prepare('INSERT OR IGNORE INTO accounts VALUES(?,?)').run(role, hash);
    }).immediate();
  } finally { db.close(); }
}
