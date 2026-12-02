/** Photo controls paid retries and records each attempt before dispatch. The SDK
 * retries queue.submit internally, so the queue HTTP call is made once here. */
import { FLUX_MODEL, GROK_MODEL, MUSE_MODEL, FLUX_MIN_INPUT_SIDE, isFalModel } from '../../shared/slots.js';
import { ProviderFailure, checkResponse, readLimited, type ProviderInput, type QueueProvider } from './types.js';

export function checkFalInputs({slot,image,reference}: ProviderInput) {
  if (slot.model === FLUX_MODEL &&
      [image, ...(reference ? [reference] : [])].some(file=>Math.min(file.width,file.height)<FLUX_MIN_INPUT_SIDE)) {
    throw new ProviderFailure('FLUX_INPUT_TOO_SMALL');
  }
}

export function falPayload(input: ProviderInput) {
  const {slot,image,reference} = input;
  checkFalInputs(input);
  const common = {prompt:slot.prompt, image_urls:[image.url,...(reference ? [reference.url] : [])], output_format:'png'};
  const aspect_ratio = slot.parameters.aspect_ratio ?? 'auto';
  if (slot.model === FLUX_MODEL) return {...common, aspect_ratio, resolution:'1k', enable_prompt_expansion:false};
  if (slot.model === GROK_MODEL) return {...common, aspect_ratio, num_images:1, quality:'medium', resolution:'1k'};
  if (slot.model !== MUSE_MODEL) throw new ProviderFailure('UNSUPPORTED_MODEL');
  return {...common, num_images:1, ...(aspect_ratio==='auto' ? {} : {aspect_ratio})};
}

const queueOrigin = 'https://queue.fal.run';
function trustedQueueUrl(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === 'https:' && url.origin === queueOrigin && !url.username && !url.password && !url.hash) return url.href;
}

export function falOutputUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !URL.canParse(raw)) throw new ProviderFailure('INVALID_RESULT');
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(url.hostname === 'fal.media' || url.hostname.endsWith('.fal.media'))) throw new ProviderFailure('INVALID_RESULT');
  return url.href;
}

export function createFalProvider(model: string, key: string | undefined, transport: typeof fetch = fetch): QueueProvider {
  if (!isFalModel(model)) throw new ProviderFailure('UNSUPPORTED_MODEL');
  async function queue(url: string, data?: unknown): Promise<Record<string, unknown>> {
    if (!key) throw new ProviderFailure('PROVIDER_KEY_REQUIRED');
    const response = await transport(url, {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: 'Key ' + key, 'Content-Type': 'application/json', 'X-Fal-Store-IO': '0',
        'X-Fal-Object-Lifecycle-Preference': '{"expiration_duration_seconds":86400}', 'x-app-fal-disable-fallback': 'true' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    checkResponse(response);
    let parsed: unknown;
    try { parsed = await response.json(); }
    catch (error) {
      if (!data && error instanceof SyntaxError) throw new ProviderFailure('INVALID_RESULT');
      throw error;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (data) throw new Error('Неизвестный исход отправки');
      throw new ProviderFailure('INVALID_RESULT');
    }
    const record = parsed as Record<string,unknown>;
    if (record.error) throw new ProviderFailure('PROVIDER_REJECTED');
    return record;
  }
  return {
    kind: 'queue', outputMime: 'image/png',
    async submit(input) {
      if (input.slot.model !== model) throw new ProviderFailure('UNSUPPORTED_MODEL');
      const data = await queue(queueOrigin + '/' + model, falPayload(input));
      if (typeof data.request_id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.request_id)) {
        throw new Error('Неизвестный исход отправки');
      }
      // Never repeat a paid submit just because an optional link is missing or untrusted.
      const statusUrl = trustedQueueUrl(data.status_url), responseUrl = trustedQueueUrl(data.response_url);
      return statusUrl || responseUrl ? {requestId:data.request_id, statusUrl, responseUrl} : data.request_id;
    },
    async poll(id, links = {}) {
      const path = queueOrigin + '/' + model.split('/').slice(0, 2).join('/') + '/requests/' + encodeURIComponent(id);
      const status = await queue(trustedQueueUrl(links.statusUrl) ?? path + '/status');
      if (status.status === 'IN_QUEUE' || status.status === 'IN_PROGRESS') return null;
      if (status.status !== 'COMPLETED') throw new ProviderFailure('PROVIDER_REJECTED');
      const { images } = await queue(trustedQueueUrl(links.responseUrl) ?? path);
      if (!Array.isArray(images) || images.length !== 1 || !images[0] ||
          (images[0].content_type != null && images[0].content_type !== 'image/png')) throw new ProviderFailure('INVALID_RESULT');
      return falOutputUrl(images[0].url);
    },
    async download(url) {
      const response = await transport(falOutputUrl(url), { redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      checkResponse(response);
      return await readLimited(response, 20 * 1024 * 1024);
    },
  };
}
