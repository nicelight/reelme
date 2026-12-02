export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** All Photo browser requests use the page origin and its host-only session. */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, body?.message ?? body?.error?.message ?? `Ошибка запроса (${response.status})`);
  }
  return response.status === 204 ? undefined as T : response.json() as Promise<T>;
}

export function jsonRequest(method: string, body: unknown): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : 'Не удалось выполнить запрос.';
}

export function mediaUrl(id: string) {
  return '/photo/api/admin/slot-media/' + encodeURIComponent(id);
}
