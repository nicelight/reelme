/** Booth requests use the Photo installation key, including cover images. */
export interface Story { id: string; description: string; coverUrl: string }
export interface CaptureSession {
  sessionId: string;
  state: string;
  date: string;
  number: number;
  story: {description: string; coverUrl: string};
  captureSettings: { photoMaxEdge: number; rotateWebUsb180: boolean; countdownSeconds: number; startMode: 'manual' | 'automatic' };
  acceptedPhotoSha256: string | null;
  finalized: boolean;
}
export type EventSetup = { action: 'check' | 'skip' }
  | { action: 'save'; name: string; location: string; participantRange: string };

export class BoothError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}
export async function boothRequest(key: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', 'Bearer ' + key);
  const response = await fetch(path, { ...init, headers, credentials: 'omit' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new BoothError(response.status, body.message || 'Ошибка фотоустановки', body.code);
  }
  return response;
}
export const captureBase = '/photo/api/capture/sessions';
export async function readSession(key: string, path: string, options?: RequestInit): Promise<CaptureSession> {
  return (await boothRequest(key, path, options)).json();
}
