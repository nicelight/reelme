import type { SlotConfig } from '../../shared/slots.js';

export interface ProviderMaterial {
  path: string;
  url: string;
  mime: string;
  width: number;
  height: number;
}
export interface ProviderInput {
  slot: SlotConfig;
  image: ProviderMaterial;
  reference: ProviderMaterial | null;
}

export interface QueueProvider {
  kind: 'queue';
  outputMime?: string;
  submit(input: ProviderInput): Promise<string>;
  poll(id: string): Promise<string | null>;
  download(url: string): Promise<Buffer>;
}
export interface DirectProvider {
  kind: 'direct';
  outputMime?: string;
  generate(input: ProviderInput): Promise<Buffer>;
}
export type PhotoProvider = QueueProvider | DirectProvider;

/** A terminal provider response. Network interruptions leave the current stage resumable. */
export class ProviderFailure extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

export function checkResponse(response: Response) {
  if (response.ok) return;
  if (response.status >= 500 || [408, 425, 429].includes(response.status)) {
    throw new Error('Провайдер временно недоступен');
  }
  throw new ProviderFailure('PROVIDER_REJECTED');
}

export async function readLimited(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new ProviderFailure('INVALID_RESULT');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    if (Number(response.headers.get('content-length')) > limit) throw new ProviderFailure('INVALID_RESULT');
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      count += item.value.byteLength;
      if (count > limit) throw new ProviderFailure('INVALID_RESULT');
      chunks.push(item.value);
    }
    return Buffer.concat(chunks, count);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
