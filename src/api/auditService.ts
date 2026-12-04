import type { AuditAction, AuditEvent, Operation } from '../types/access';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api';

async function request<T>(url: string, config?: RequestInit): Promise<T> {
  const response = await fetch(url, config);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(body?.message ?? `Запрос аудита завершился с HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
}

export const auditService = {
  getEvents: (): Promise<AuditEvent[]> =>
    request<AuditEvent[]>(`${API_BASE_URL}/audit`),

  searchEvents: (query: string): Promise<AuditEvent[]> => query.trim()
    ? request<AuditEvent[]>(`${API_BASE_URL}/audit/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    })
    : request<AuditEvent[]>(`${API_BASE_URL}/audit`),

  exportEvents: (): Promise<{ fileName: string; content: string }> =>
    request<{ fileName: string; content: string }>(`${API_BASE_URL}/audit/export`),

  recordClientEvent: (action: Extract<AuditAction,
    | 'admin.user_created'
    | 'admin.role_changed'
    | 'admin.rights_assigned'
    | 'admin.rights_revoked'
  >): Promise<void> =>
    request<void>(`${API_BASE_URL}/audit/client-event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    }),

  reauthenticate: (password: string): Promise<void> =>
    request<void>(`${API_BASE_URL}/session/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }),

  reportDenied: (operation: Operation): Promise<void> =>
    request<void>(`${API_BASE_URL}/audit/denied`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation }),
    }),
};
