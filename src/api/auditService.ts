import type { AuditAction, AuditEvent, Operation } from '../types/access';
import { API_BASE_URL, request } from './http';

/**
 * Журнал аудита: только чтение, поиск и выгрузка. Сами запросы к журналу
 * сервер записывает в журнал отдельными событиями.
 */
export const auditService = {
  getEvents: (): Promise<AuditEvent[]> =>
    request<AuditEvent[]>(`${API_BASE_URL}/audit`, {}, 'Запрос аудита'),

  searchEvents: (query: string): Promise<AuditEvent[]> => query.trim()
    ? request<AuditEvent[]>(`${API_BASE_URL}/audit/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    }, 'Запрос аудита')
    : request<AuditEvent[]>(`${API_BASE_URL}/audit`, {}, 'Запрос аудита'),

  exportEvents: (): Promise<{ fileName: string; content: string }> =>
    request<{ fileName: string; content: string }>(`${API_BASE_URL}/audit/export`, {}, 'Экспорт журнала аудита'),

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
    }, 'Запись события аудита'),

  reauthenticate: (password: string): Promise<void> =>
    request<void>(`${API_BASE_URL}/session/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    }, 'Повторная аутентификация', { onUnauthorized: 'ignore' }),

  reportDenied: (operation: Operation): Promise<void> =>
    request<void>(`${API_BASE_URL}/audit/denied`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation }),
    }, 'Отчёт об отказе доступа'),
};
