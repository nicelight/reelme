// Photo reads only its own installation settings, even when run from the shared checkout.
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
export interface PhotoConfig {
  dataDir: string;
  origin: string;
  port: number;
  host: string;
}
export function readPhotoConfig(): PhotoConfig {
  const env = process.env;
  if (!env.PHOTO_DATA_DIR || !env.PHOTO_ORIGIN) throw new Error('Задайте PHOTO_DATA_DIR и PHOTO_ORIGIN');
  const url = new URL(env.PHOTO_ORIGIN);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.origin !== env.PHOTO_ORIGIN.replace(/\/$/, '') || !(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))) {
    throw new Error('PHOTO_ORIGIN должен быть HTTPS origin или HTTP localhost');
  }
  const port = Number(env.PHOTO_PORT || 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Недопустимый PHOTO_PORT');
  const dataDir = resolve(env.PHOTO_DATA_DIR);
  const dist = fileURLToPath(new URL('../../dist',import.meta.url));
  if (dataDir === dist || dataDir.startsWith(dist+sep) || dist.startsWith(dataDir+sep)) {
    throw new Error('PHOTO_DATA_DIR должен находиться отдельно от сборки');
  }
  return { dataDir, origin: url.origin, port, host: env.PHOTO_HOST || '127.0.0.1' };
}
