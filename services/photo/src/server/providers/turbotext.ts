/** One TurboText create or observation per call. The worker owns the durable
 * reconnect budget and intervals. Bearer credentials never leave this origin. */
import {TURBOTEXT_MODEL, TURBOTEXT_REFERENCE_FIELD} from '../../shared/models.js';
import {ProviderFailure, checkResponse, readLimited, type ProviderInput, type QueueProvider} from './types.js';

const origin = 'https://www.turbotext.ru';
const endpoint = origin+'/api_ai/generate_image2image';
const invalid = () => new ProviderFailure('INVALID_RESULT');

function resultUrl(raw: unknown, base = origin+'/') {
  if (typeof raw !== 'string' || !raw.trim() || !URL.canParse(raw,base)) throw invalid();
  const url = new URL(raw,base);
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password || url.hash) throw invalid();
  return url.href;
}

function createForm({slot,image,reference}: ProviderInput) {
  if (slot.model !== TURBOTEXT_MODEL || slot.operation !== 'image2image') throw new ProviderFailure('UNSUPPORTED_MODEL');
  const form = new URLSearchParams({do:'create_queue',url:image.url,content:slot.prompt});
  for (const field of ['strength','scale','negative_prompt','user_id','seed','original_language'] as const) {
    const value = slot.parameters[field];
    if (value !== undefined) form.set(field,String(value));
  }
  if (reference) {
    if (slot.parameters.form_field !== TURBOTEXT_REFERENCE_FIELD) throw new ProviderFailure('INVALID_INPUT');
    form.set(TURBOTEXT_REFERENCE_FIELD,reference.url);
  }
  return form;
}

export function createTurboTextProvider(key: string | undefined,transport: typeof fetch = fetch): QueueProvider {
  function authorization() {
    if (!key) throw new ProviderFailure('PROVIDER_KEY_REQUIRED');
    return {Authorization:'Bearer '+key};
  }
  const signal = (stop?: AbortSignal) => {
    const deadline = AbortSignal.timeout(15_000);
    return stop ? AbortSignal.any([deadline,stop]) : deadline;
  };
  async function post(form: URLSearchParams,creating: boolean,stop?: AbortSignal): Promise<Record<string,unknown>> {
    const response = await transport(endpoint,{method:'POST',redirect:'manual',signal:signal(stop),
      headers:{...authorization(),'Content-Type':'application/x-www-form-urlencoded'},body:form});
    checkResponse(response);
    const bytes = await readLimited(response,256*1024);
    try {
      const data: unknown = JSON.parse(bytes.toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
      return data as Record<string,unknown>;
    } catch {
      // A successful create without a readable receipt may already have been charged.
      if (creating) throw new Error('Неизвестный исход создания задания');
      throw invalid();
    }
  }
  return {
    kind:'queue',
    async submit(input,stop) {
      const response = await post(createForm(input),true,stop);
      if (response.success === false || response.error) throw new ProviderFailure('PROVIDER_REJECTED');
      const id = response.queueid;
      if (typeof id === 'string' && id.trim()) return id;
      if (typeof id === 'number' && Number.isSafeInteger(id) && id>0) return String(id);
      throw new Error('Нет подтверждённого идентификатора очереди');
    },
    async poll(id,_links,stop) {
      const result = await post(new URLSearchParams({do:'get_result',queueid:id}),false,stop);
      if (result.success === false && result.action==='reconnect') return null;
      if (result.success !== true || result.error) throw new ProviderFailure('PROVIDER_REJECTED');
      const data = result.data as {uploaded_image?:unknown} | null | undefined;
      return resultUrl(data?.uploaded_image);
    },
    async download(raw,stop) {
      let url = resultUrl(raw);
      for (let redirects=0; ; redirects++) {
        const response = await transport(url,{method:'GET',headers:authorization(),redirect:'manual',signal:signal(stop)});
        if ([301,302,303,307,308].includes(response.status)) {
          await response.body?.cancel();
          if (redirects >= 3) throw invalid();
          url = resultUrl(response.headers.get('location'),url);
          continue;
        }
        checkResponse(response);
        const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        const mime = contentType === 'application/octet-stream' ? undefined : contentType;
        if (mime && !['image/png','image/jpeg','image/webp'].includes(mime)) throw invalid();
        return {bytes:await readLimited(response,20*1024*1024),mime};
      }
    },
  };
}
