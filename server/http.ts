import type { IncomingMessage } from 'node:http';
import { apiError } from './apiErrors';

/** Размер прочитанного тела запроса — попадает в аудит как объём входа. */
const requestBodySizes = new WeakMap<IncomingMessage, number>();

export const getRequestSize = (request: IncomingMessage): number =>
  requestBodySizes.get(request) ?? 0;

/**
 * Чтение JSON-тела запроса с защитой от неограниченной нагрузки: превышение
 * лимита байтов обрывает чтение до фактической обработки содержимого.
 */
export const readBody = async (
  request: IncomingMessage,
  maxBytes = 64 * 1024,
): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.byteLength;
    requestBodySizes.set(request, size);
    if (size > maxBytes) throw apiError('Размер запроса превышает лимит', { status: 413 });
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw apiError('Некорректный JSON', { status: 400 });
  }
};

/**
 * Фильтр подозрительных последовательностей: входные данные не должны
 * содержать векторов XSS — они отклоняются до любой обработки и не
 * сохраняются в журнал.
 */
export const isSuspiciousText = (value: string): boolean =>
  /<\s*(script|iframe)\b|javascript\s*:|\bon[a-z]{2,}\s*=/i.test(value);
