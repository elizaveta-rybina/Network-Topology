/**
 * Единая точка HTTP-обращений к API с отказоустойчивостью (раздел 5):
 * cookie сессии уходят с каждым запросом; сетевые сбои и перегрузка
 * обрабатываются ограниченным числом повторов (только идемпотентные GET —
 * повторная выдача мутации возможна лишь пользователем, сервер проверяет
 * идентификатор операции и её результат); circuit breaker размыкается после
 * серии сбоев и замыкается первой успешной пробой; 401 сбрасывает локальную
 * сессию — после восстановления требуется повторный вход.
 */
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api';

/** Сервер недоступен: цепь разомкнута или сеть оборвалась. */
export class ApiUnavailableError extends Error {}

/** Ограниченное число повторов — только идемпотентные GET-запросы. */
const GET_RETRIES = 2;
const RETRY_BACKOFF_MS = 500;
/** Сбоев подряд до разрыва цепи к API и пауза перед первой пробой. */
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_RECOVERY_MS = 15_000;

let consecutiveFailures = 0;
let breakerOpenUntil = 0;

let unauthorizedHandler: (() => void) | null = null;

/**
 * Реакция на 401 от сервера: локальная сессия недействительна.
 * Регистрирует authService — сброс состояния и возврат на экран входа.
 */
export const setUnauthorizedHandler = (handler: () => void): void => {
  unauthorizedHandler = handler;
};

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const registerFailure = (failurePrefix: string): ApiUnavailableError => {
  consecutiveFailures++;
  if (consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
    breakerOpenUntil = Date.now() + BREAKER_RECOVERY_MS;
  }
  return new ApiUnavailableError(`${failurePrefix}: сервер API временно недоступен`);
};

export async function request<T>(
  url: string,
  config: RequestInit,
  failurePrefix: string,
  options: { onUnauthorized?: 'reset' | 'ignore' } = {},
): Promise<T> {
  // Разомкнутая цепь: обращение к API не выполняется, ошибки понятны сразу.
  if (Date.now() < breakerOpenUntil) {
    throw new ApiUnavailableError(`${failurePrefix}: сервер API временно недоступен, повторите позже`);
  }

  const method = (config.method ?? 'GET').toUpperCase();
  const maxAttempts = 1 + (method === 'GET' ? GET_RETRIES : 0);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { credentials: 'same-origin', ...config });
    } catch {
      // Обрыв сети: для GET — ограниченный повтор, дальше — разрыв цепи.
      if (attempt < maxAttempts) {
        await delay(RETRY_BACKOFF_MS * attempt);
        continue;
      }
      throw registerFailure(failurePrefix);
    }

    if (response.ok) {
      consecutiveFailures = 0;
      return response.json() as Promise<T>;
    }

    const body = await response.json().catch(() => null) as { message?: string } | null;
    const message = body?.message ?? `${failurePrefix}: HTTP ${response.status}`;

    if (response.status === 401) {
      // Сессия отвергнута сервером: локальное состояние сбрасывается,
      // дальнейшая работа — только после повторного входа.
      if (options.onUnauthorized !== 'ignore') unauthorizedHandler?.();
      throw new Error(message);
    }

    // Перегрузка/сбой сервера: GET повторяется ограниченное число раз.
    const retriable = response.status === 429 || response.status >= 500;
    if (retriable && attempt < maxAttempts) {
      await delay(RETRY_BACKOFF_MS * attempt);
      continue;
    }
    if (retriable) {
      throw registerFailure(failurePrefix);
    }
    throw new Error(message);
  }
  // Недостижимо: каждая итерация завершается throw или return.
  throw new ApiUnavailableError(`${failurePrefix}: запрос не выполнен`);
}
