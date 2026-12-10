import type { AuditAction, AuditEvent } from '../src/types/access';

/**
 * Ошибки API несут HTTP-статус и метаданные аудита: обработчик маршрута
 * не знает деталей сбоя, но каждое попадание в catch всё равно записывается
 * в журнал осмысленным действием и кодом причины.
 */
export interface ApiErrorContext {
  status?: number;
  auditAction?: AuditAction;
  auditReason?: string;
  /** Запись в журнал сама невозможна — ответ нельзя аудировать. */
  auditWriteFailed?: boolean;
  cause?: unknown;
}

export type ApiError = Error & ApiErrorContext;

export const apiError = (message: string, context: ApiErrorContext = {}): ApiError =>
  Object.assign(new Error(message), context);

export interface ApiErrorResponse {
  status: number;
  action: AuditAction;
  result: AuditEvent['result'];
  reasonCode: string;
  message: string;
  /** Журнал аудита недоступен — ответ нужно отправить без попытки записи события. */
  auditWriteFailed: boolean;
}

/**
 * Сопоставляет произвольное исключение с ответом API: статус, аудит-действие
 * и код причины. Явные метаданные ошибки приоритетнее выводов по пути запроса.
 */
export const describeApiError = (error: unknown, pathname: string): ApiErrorResponse => {
  const details: ApiErrorContext = typeof error === 'object' && error !== null
    ? error as ApiErrorContext
    : {};

  const status = typeof details.status === 'number' ? details.status : 500;
  let action: AuditAction = 'api.request_failed';
  let result: AuditEvent['result'] = 'failed';
  let reasonCode = typeof details.auditReason === 'string' ? details.auditReason : 'INTERNAL_ERROR';

  if (typeof details.auditAction === 'string') {
    action = details.auditAction;
    reasonCode = typeof details.auditReason === 'string' ? details.auditReason : 'STORAGE_FAILURE';
  } else if (pathname === '/session' || pathname === '/session/reauth') {
    action = 'authentication.failed';
    result = 'denied';
    reasonCode = status === 401 ? 'INVALID_CREDENTIALS' : 'INVALID_LOGIN_REQUEST';
  } else if (pathname.startsWith('/topology/imports')) {
    action = status === 413 || status === 429 ? 'import.limit_exceeded' : 'import.validation_failed';
    result = 'denied';
    reasonCode = status === 413 ? 'IMPORT_SIZE_LIMIT'
      : status === 429 ? 'IMPORT_RESOURCE_LIMIT'
        : 'IMPORT_VALIDATION_FAILED';
  } else if (pathname.startsWith('/audit')) {
    action = 'audit.read_failed';
    reasonCode = 'AUDIT_READ_FAILED';
  }

  return {
    status,
    action,
    result,
    reasonCode,
    // Сообщения 503 — всегда наши контролируемые тексты (apiError),
    // поэтому их можно показывать; произвольные 500 не раскрываются.
    message: error instanceof Error && (status < 500 || status === 503)
      ? error.message
      : 'Внутренняя ошибка сервера',
    auditWriteFailed: details.auditWriteFailed === true,
  };
};
