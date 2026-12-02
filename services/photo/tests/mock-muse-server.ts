/** Loopback fixture for integration tests: stores the submitted snapshot and serves
 * a recognizable synthetic PNG. The production entry point never loads this module. */
import { appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import sharp from 'sharp';
import { createPhotoApp } from '../src/server/app.js';
import { readPhotoConfig } from '../src/server/config.js';
import type { PhotoProvider } from '../src/server/providers/types.js';

const config = readPhotoConfig();
const png = await sharp({ create: { width: 41, height: 53, channels: 3, background: 'tomato' } }).png().toBuffer();
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function readScopedInput(url: string) {
  if (new URL(url).origin !== config.origin) throw new Error('Ожидалась ссылка тестового Photo');
  const response = await fetch(url);
  if (!response.ok) throw new Error('Исходник недоступен провайдеру');
  return hash(Buffer.from(await response.arrayBuffer()));
}
const provider: PhotoProvider = {
  kind: 'queue', outputMime: 'image/png',
  async submit(input) {
    const calls = {
      model: input.slot.model, prompt: input.slot.prompt, image: await readScopedInput(input.image.url),
      reference: input.reference && await readScopedInput(input.reference.url),
      inputUrl: input.image.url, referenceUrl: input.reference?.url,
    };
    await appendFile(join(config.dataDir, 'mock-muse.ndjson'), JSON.stringify(calls) + '\n');
    return 'test-muse-request';
  },
  async poll() { return existsSync(join(config.dataDir, 'hold-poll')) ? null : 'https://fal.media/mock.png'; },
  async download() { return png; },
};
const app = await createPhotoApp(config, { worker: { providerFor: () => provider, intervalMs: 25 } });
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void app.close(); });
await app.listen({ host: config.host, port: config.port });
