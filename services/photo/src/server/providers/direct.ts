/** Single paid HTTP call per durable attempt. Direct image APIs receive local
 * image bytes; successful JSON is bounded before base64 decoding. */
import {open} from 'node:fs/promises';
import {GEMINI_25_MODEL, GEMINI_3_MODEL, GPT_IMAGE_MODEL, GPT_SIZE_BY_ASPECT, referenceRequired} from '../../shared/models.js';
import {ProviderFailure, checkResponse, readLimited, type DirectProvider, type ProviderInput, type ProviderMaterial} from './types.js';

const imageLimit = 20 * 1024 * 1024;
const encodedLimit = 4 * Math.ceil(imageLimit / 3);
// The envelope also carries finish reasons, usage and text parts.
const envelopeLimit = encodedLimit + 1024 * 1024;
const invalid = () => new ProviderFailure('INVALID_RESULT');

function decoded(value: unknown) {
  if (typeof value !== 'string' || value.length > envelopeLimit) throw invalid();
  const data = value.replace(/[\r\n\t ]/g,'');
  if (!data || data.length > encodedLimit || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw invalid();
  const bytes = Buffer.from(data,'base64');
  if (!bytes.length || bytes.length > imageLimit) throw invalid();
  return bytes;
}

async function readImage(material: ProviderMaterial) {
  const file = await open(material.path,'r').catch(()=>{throw new ProviderFailure('INPUT_MISSING');});
  try {
    const {size} = await file.stat();
    if (!size || size > imageLimit) throw new ProviderFailure('INVALID_INPUT');
    return await file.readFile();
  } finally { await file.close(); }
}

function object(value: unknown): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string,unknown>;
}

async function imageResponse(response: Response) {
  checkResponse(response);
  // A transport error while reading the response may mean that a paid request succeeded.
  const body = await readLimited(response,envelopeLimit);
  let data: unknown;
  try { data = JSON.parse(body.toString('utf8')); }
  catch { throw invalid(); }
  const parsed = object(data);
  if (parsed.error) throw new ProviderFailure('PROVIDER_REJECTED');
  return parsed;
}

function geminiImage(data: Record<string,unknown>) {
  if (data.promptFeedback && object(data.promptFeedback).blockReason) throw new ProviderFailure('PROVIDER_REJECTED');
  if (!Array.isArray(data.candidates)) throw invalid();
  for (const candidate of data.candidates) {
    const entry = object(candidate);
    const finish = entry.finishReason ?? entry.finish_reason;
    if (finish === 'NO_IMAGE') throw new ProviderFailure('NO_IMAGE');
    if (typeof finish === 'string' && /SAFETY|PROHIBITED_CONTENT|BLOCKLIST|RECITATION|SPII/.test(finish)) {
      throw new ProviderFailure('PROVIDER_REJECTED');
    }
    if (!entry.content) continue;
    const parts = object(entry.content).parts;
    if (!Array.isArray(parts)) throw invalid();
    for (const raw of parts) {
      const part = object(raw), inline = part.inlineData ?? part.inline_data;
      if (!inline) continue;
      const image = object(inline);
      const mime = image.mimeType ?? image.mime_type;
      if (mime !== undefined && (typeof mime !== 'string' || !['image/png','image/jpeg','image/webp'].includes(mime))) throw invalid();
      return {bytes:decoded(image.data),mime};
    }
  }
  throw invalid();
}

async function geminiBody({slot,image,reference}: ProviderInput) {
  if (referenceRequired(slot.model, slot.operation) && !reference) {
    throw new ProviderFailure('INPUT_MISSING');
  }
  const parts: ({inline_data:{mime_type:string;data:string}} | {text:string})[] = [];
  for (const item of reference ? [image,reference] : [image]) {
    parts.push({inline_data:{mime_type:item.mime,data:(await readImage(item)).toString('base64')}});
  }
  parts.push({text:slot.prompt});
  const {aspect_ratio='auto',image_size} = slot.parameters;
  const imageConfig = aspect_ratio === 'auto' ? undefined : {aspectRatio:aspect_ratio,
    ...(slot.model === GEMINI_3_MODEL ? {imageSize:image_size} : {})};
  return {model:slot.model,contents:[{role:'user',parts}],generationConfig:{responseModalities:['IMAGE'],imageConfig}};
}

async function gptForm({slot,image,reference}: ProviderInput) {
  const form = new FormData();
  form.set('model',slot.model);
  form.set('prompt',slot.prompt);
  form.set('output_format','png');
  const aspect = slot.parameters.aspect_ratio ?? 'auto';
  if (aspect !== 'auto') {
    const size = GPT_SIZE_BY_ASPECT[aspect];
    if (!size) throw new ProviderFailure('INVALID_INPUT');
    form.set('size',size);
  }
  for (const item of reference ? [image,reference] : [image]) {
    const bytes = await readImage(item);
    const label = item === image ? 'guest' : 'reference';
    form.append('image[]',new Blob([new Uint8Array(bytes)],{type:item.mime}),label+'.'+item.mime.split('/')[1]);
  }
  return form;
}

export function createDirectProvider(model: string,key: string | undefined,transport: typeof fetch = fetch): DirectProvider {
  const gpt = model === GPT_IMAGE_MODEL;
  if (!gpt && model !== GEMINI_25_MODEL && model !== GEMINI_3_MODEL) throw new ProviderFailure('UNSUPPORTED_MODEL');
  return {
    kind:'direct', outputMime:gpt ? 'image/png' : undefined,
    async generate(input) {
      if (!key) throw new ProviderFailure('PROVIDER_KEY_REQUIRED');
      if (input.slot.model !== model) throw new ProviderFailure('UNSUPPORTED_MODEL');
      const options = {method:'POST',redirect:'error' as const,signal:AbortSignal.timeout(300_000)};
      if (gpt) {
        const body = await gptForm(input);
        const result = await imageResponse(await transport('https://api.openai.com/v1/images/edits',{
          ...options,headers:{Authorization:'Bearer '+key},body,
        }));
        if (!Array.isArray(result.data) || !result.data.length) throw invalid();
        return {bytes:decoded(object(result.data[0]).b64_json),mime:'image/png'};
      }
      const body = await geminiBody(input);
      return geminiImage(await imageResponse(await transport('https://generativelanguage.googleapis.com/v1beta/models/'+model+':generateContent',{
        ...options,headers:{'x-goog-api-key':key,'Content-Type':'application/json'},body:JSON.stringify(body),
      })));
    },
  };
}
