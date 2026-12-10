import { apiError } from './apiErrors';

/**
 * Примитивы отказоустойчивости (раздел 5 «План отказоустойчивости»):
 * сбои не должны превращаться в обход контроля доступа или бесконечную
 * ресурсоёмкую обработку. Здесь — circuit breaker для зависимостей,
 * ограничение параллельных задач с ограниченной очередью и тайм-ауты.
 */

export interface CircuitBreakerOptions {
  /** Сколько сбоев подряд размыкают цепь. */
  failureThreshold: number;
  /** Сколько цепь остаётся разомкнутой до первой пробной операции. */
  cooldownMs: number;
}

/**
 * Circuit breaker зависимости: closed → open (после порога сбоев подряд)
 * → half-open (одна пробная операция после паузы). Разомкнутая цепь
 * отключает зависимость мгновенно, без повторных дорогих обращений к
 * неработающему ресурсу; успешная проба замыкает цепь, неуспешная —
 * размыкает снова.
 */
export class CircuitBreaker {
  private failures = 0;
  private state: 'closed' | 'open' | 'half-open' = 'closed';
  private openedAt = 0;
  private readonly options: CircuitBreakerOptions;

  constructor(options: CircuitBreakerOptions) {
    this.options = options;
  }

  execute<T>(operation: () => T, openError: () => Error): T {
    if (this.state === 'open') {
      if (Date.now() - this.openedAt < this.options.cooldownMs) {
        throw openError();
      }
      this.state = 'half-open';
    }
    try {
      const result = operation();
      this.failures = 0;
      this.state = 'closed';
      return result;
    } catch (error) {
      this.failures++;
      if (this.state === 'half-open' || this.failures >= this.options.failureThreshold) {
        this.state = 'open';
        this.openedAt = Date.now();
      }
      throw error;
    }
  }
}

export interface ConcurrencyGateOptions {
  name: string;
  /** Задач, выполняющихся одновременно. */
  maxConcurrent: number;
  /** Очередь ожидающих задач; сверх неё — немедленный отказ. */
  maxQueue: number;
  reasonCode: string;
  message: string;
}

/**
 * Ограничение параллельных задач с ограниченной очередью: перегрузка
 * отсекается сразу (нет частичного ответа), вместо неограниченного
 * накопления работы, съедающей память и время ожидания.
 */
export class ConcurrencyGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly options: ConcurrencyGateOptions;

  constructor(options: ConcurrencyGateOptions) {
    this.options = options;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.options.maxConcurrent) {
      if (this.queue.length >= this.options.maxQueue) {
        throw apiError(this.options.message, {
          status: 429,
          auditAction: 'api.request_failed',
          auditReason: this.options.reasonCode,
        });
      }
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export interface RateLimiterOptions {
  /** Вместимость ведра: максимальный мгновенный всплеск запросов. */
  capacity: number;
  /** Скорость пополнения ведра, запросов в секунду. */
  refillPerSecond: number;
}

/**
 * Ограничитель частоты (token bucket): мгновенный всплеск запросов
 * отсекается сразу, без постановки в очередь и без частичного ответа —
 * защита от исчерпания ресурсов потоком новых запросов.
 */
export class RateLimiter {
  private tokens: number;
  private lastRefill = Date.now();
  private readonly options: RateLimiterOptions;

  constructor(options: RateLimiterOptions) {
    this.options = options;
    this.tokens = options.capacity;
  }

  tryAcquire(): boolean {
    const now = Date.now();
    const refill = ((now - this.lastRefill) / 1000) * this.options.refillPerSecond;
    this.tokens = Math.min(this.options.capacity, this.tokens + refill);
    this.lastRefill = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

/**
 * Тайм-аут операции: зависшая задача завершается ошибкой, а не
 * удерживает ресурсы бесконечно. Сама задача не прерывается — вызывающая
 * сторона обязана игнорировать её поздний результат.
 */
export const withTimeout = async <T>(
  operation: Promise<T>,
  ms: number,
  onTimeout: () => Error,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
