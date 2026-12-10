/**
 * Единая точка HTTP-обращений к API: cookie сессии уходят с каждым запросом,
 * ошибки читаются одинаково — сначала сообщение сервера, затем статус.
 */
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api';

export async function request<T>(
  url: string,
  config: RequestInit,
  failurePrefix: string,
): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin', ...config });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(body?.message ?? `${failurePrefix}: HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}
