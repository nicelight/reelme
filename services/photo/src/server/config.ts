// Photo reads only its own installation settings, even when run from the shared checkout.
import { z } from 'zod';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
export const defaultCaptureSettings = { photoMaxEdge: 0 as 0 | 1024 | 2048, rotateWebUsb180: false, countdownSeconds: 5, startMode: 'manual' as 'manual' | 'automatic' };
export interface PhotoSmtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
}

function readPhotoSmtp(env: NodeJS.ProcessEnv): PhotoSmtpConfig | undefined {
  if (!['HOST','PORT','USER','PASSWORD','FROM'].some(key => env['PHOTO_SMTP_' + key]?.trim())) return;
  const host = env.PHOTO_SMTP_HOST?.trim();
  const port = Number(env.PHOTO_SMTP_PORT || 465);
  const user = env.PHOTO_SMTP_USER?.trim();
  const password = env.PHOTO_SMTP_PASSWORD;
  const from = env.PHOTO_SMTP_FROM?.trim();
  if (!host || /[\s/:]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !user || !password || !from || !z.email().safeParse(from).success) {
    process.emitWarning('Почта Photo отключена. Проверьте PHOTO_SMTP_HOST, PORT, USER, PASSWORD и FROM.');
    return;
  }
  return {host,port,user,password,from};
}

export interface PhotoConfig {
  dataDir: string;
  origin: string;
  port: number;
  host: string;
  smtp?: PhotoSmtpConfig;
  captureSettings?: typeof defaultCaptureSettings;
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
  const edge = Number(env.PHOTO_MAX_EDGE ?? 0);
  if (edge !== 0 && edge !== 1024 && edge !== 2048) throw new Error('PHOTO_MAX_EDGE должен быть 0, 1024 или 2048');
  const rotate = env.PHOTO_ROTATE_180 ?? 'false';
  if (rotate !== 'true' && rotate !== 'false') throw new Error('PHOTO_ROTATE_180 должен быть true или false');
  const countdownSeconds = Number(env.PHOTO_COUNTDOWN_SECONDS ?? defaultCaptureSettings.countdownSeconds);
  if (!Number.isInteger(countdownSeconds) || countdownSeconds < 1 || countdownSeconds > 60) throw new Error('PHOTO_COUNTDOWN_SECONDS должен быть от 1 до 60');
  const startMode = env.PHOTO_START_MODE ?? defaultCaptureSettings.startMode;
  if (startMode !== 'manual' && startMode !== 'automatic') throw new Error('PHOTO_START_MODE должен быть manual или automatic');
  return { dataDir, smtp: readPhotoSmtp(env), captureSettings: { photoMaxEdge: edge, rotateWebUsb180: rotate === 'true', countdownSeconds, startMode }, origin: url.origin, port, host: env.PHOTO_HOST || '127.0.0.1' };
}
