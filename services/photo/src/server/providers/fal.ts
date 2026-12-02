/** Photo controls paid retries and records each attempt before dispatch. The SDK
 * retries queue.submit internally, so the queue HTTP call is made once here. */
import { MUSE_MODEL } from '../../shared/slots.js';
import { ProviderFailure, checkResponse, readLimited, type ProviderInput, type QueueProvider } from './types.js';

export function falPayload(input: ProviderInput) {
  const { slot, image, reference } = input;
  return {
    prompt: slot.prompt,
    image_urls: [image.url, ...(reference ? [reference.url] : [])],
    output_format: 'png',
    num_images: 1,
    ...(slot.parameters.aspect_ratio === 'auto' ? {} : { aspect_ratio: slot.parameters.aspect_ratio }),
  };
}

function outputUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw new ProviderFailure('INVALID_RESULT');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media'))) throw new ProviderFailure('INVALID_RESULT');
  return url.href;
}

export function createFalProvider(model: string, key: string | undefined, transport: typeof fetch = fetch): QueueProvider {
  if (model !== MUSE_MODEL) throw new ProviderFailure('UNSUPPORTED_MODEL');
  async function queue(path: string, data?: unknown): Promise<Record<string, unknown>> {
    if (!key) throw new ProviderFailure('PROVIDER_KEY_REQUIRED');
    const response = await transport('https://queue.fal.run/' + path, {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Key ' + key, 'Content-Type': 'application/json', 'X-Fal-Store-IO': '0',
        'X-Fal-Object-Lifecycle-Preference': '{"expiration_duration_seconds":86400}', 'x-app-fal-disable-fallback': 'true' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    checkResponse(response);
    return await response.json() as Record<string, unknown>;
  }
  return {
    kind: 'queue', outputMime: 'image/png',
    async submit(input) {
      const data = await queue(model, falPayload(input));
      if (typeof data.request_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.request_id)) {
        throw new Error('Неизвестный исход отправки');
      }
      return data.request_id;
    },
    async poll(id) {
      const path = model.split('/').slice(0, 2).join('/') + '/requests/' + encodeURIComponent(id);
      const status = await queue(path + '/status');
      if (status.error) throw new ProviderFailure('PROVIDER_REJECTED');
      if (status.status === 'IN_QUEUE' || status.status === 'IN_PROGRESS') return null;
      if (status.status !== 'COMPLETED') throw new ProviderFailure('PROVIDER_REJECTED');
      const { images } = await queue(path);
      if (!Array.isArray(images) || images.length !== 1 || !images[0] ||
          (images[0].content_type != null && images[0].content_type !== 'image/png')) throw new ProviderFailure('INVALID_RESULT');
      return outputUrl(images[0].url);
    },
    async download(url) {
      const response = await transport(outputUrl(url), { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      checkResponse(response);
      return await readLimited(response, 20 * 1024 * 1024);
    },
  };
}
