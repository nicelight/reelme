/** Module contract: server-only environment configuration. Data never lives in
 * build/static directories; public and transition origins are explicit, never
 * taken from request headers.
 * Template imports read the configured preparation folder. Source: docs/slot-setup/matrix.md. */
import { resolve, sep } from 'node:path';
import { z } from 'zod';
export interface SmtpConfig { host: string; port: number; user: string; password: string; from: string }
export interface Config { origin: string; legacyOrigin?: string; host: string; port: number; dataDir: string; clientDir: string; templateVideosDir?: string; falKey?: string; falBillingKey?: string; smtp?: SmtpConfig }
function validateOrigin(origin: string, name: string): URL {
  const url = new URL(origin);
  if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) throw new Error(`${name} должен быть origin без пути`);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error(`Для внешнего ${name} требуется HTTPS`);
  return url;
}
export function readConfig(): Config {
  const appOrigin = process.env.APP_ORIGIN || undefined;
  const canonicalOrigin = process.env.APP_CANONICAL_ORIGIN || undefined;
  const origin = canonicalOrigin ?? appOrigin ?? 'http://localhost:3000';
  const url = validateOrigin(origin, canonicalOrigin ? 'APP_CANONICAL_ORIGIN' : 'APP_ORIGIN');
  const legacyOrigin = appOrigin !== origin ? appOrigin : undefined;
  if (legacyOrigin && (validateOrigin(legacyOrigin, 'APP_ORIGIN').protocol !== 'https:' || url.protocol !== 'https:')) {
    throw new Error('Для двух origin требуется HTTPS на обоих адресах');
  }
  const falKey = process.env.FAL_KEY?.trim() || undefined;
  if (falKey && url.protocol !== 'https:') throw new Error('Для fal требуется доступный извне канонический HTTPS origin');
  const smtpValues = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'];
  let smtp: SmtpConfig | undefined;
  if (smtpValues.some(key => process.env[key]?.trim())) {
    const host = process.env.SMTP_HOST?.trim();
    const user = process.env.SMTP_USER?.trim();
    const password = process.env.SMTP_PASSWORD;
    const from = process.env.SMTP_FROM?.trim();
    const smtpPort = Number(process.env.SMTP_PORT || 465);
    if (!host || !user || !password || !from || !z.email().safeParse(from).success || /[\s/:]/.test(host) || !Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
      throw new Error('Задайте SMTP_HOST, SMTP_USER, SMTP_PASSWORD, SMTP_FROM и допустимый SMTP_PORT');
    }
    smtp = { host, port: smtpPort, user, password, from };
  }
  const dataDir = resolve(process.env.DATA_DIR || 'var');
  const buildDir = resolve('dist');
  if (dataDir === buildDir || dataDir.startsWith(buildDir + sep) || buildDir.startsWith(dataDir + sep)) throw new Error('DATA_DIR должен находиться отдельно от dist');
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Недопустимый PORT');
  return { falKey, falBillingKey: process.env.FAL_BILLING_KEY?.trim() || falKey, smtp, origin, legacyOrigin, host: process.env.HOST || '127.0.0.1', port, dataDir, clientDir: resolve('dist/client'), templateVideosDir: resolve(process.env.TEMPLATE_VIDEOS_DIR || 'media/template-videos') };
}
