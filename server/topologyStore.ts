import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TopologyResponse } from '../src/types/topology';
import { appendSystemAuditEvent } from './auditLog';
import { decryptString, encryptString, getCurrentKeyId, isEncryptedEnvelope } from './crypto';
import { apiError } from './apiErrors';
import { CircuitBreaker } from './resilience';
import { writeFileAtomic600 } from './secureFile';

/**
 * Шифрованное хранилище топологии: файл на диске содержит только конверт
 * AES-256-GCM (см. `server/crypto.ts`). При чтении хранилище приводится
 * к текущей схеме: открытый JSON шифруется (миграция), данные, зашифрованные
 * прежним ключом, перешифровываются (ротация) — оба перехода аудируются.
 *
 * Отказ хранилища (Таблица 6 «База данных недоступна»): выдача и изменение
 * топологии прекращаются — circuit breaker после нескольких сбоев подряд
 * отвечает мгновенно, без повторных обращений; после паузы одна пробная
 * операция восстанавливает цепь и проверяет целостность (миграции выше).
 */
const storagePath = resolve(process.cwd(), 'data/topology.json');
const TOPOLOGY_PURPOSE = 'topology';

const storageBreaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 30_000 });

const storageCircuitError = () => apiError('Хранилище топологии временно недоступно, повторите позже', {
  status: 503,
  auditAction: 'storage.read_failed' as const,
  auditReason: 'STORAGE_CIRCUIT_OPEN',
});

const writeEncryptedTopology = (topology: TopologyResponse): void =>
  writeFileAtomic600(
    storagePath,
    `${JSON.stringify(encryptString(JSON.stringify(topology, null, 2), TOPOLOGY_PURPOSE))}\n`,
  );

export const loadTopology = (seed: TopologyResponse): TopologyResponse =>
  storageBreaker.execute(() => loadTopologyUnsafe(seed), storageCircuitError);

export const saveTopology = (topology: TopologyResponse): void =>
  storageBreaker.execute(() => saveTopologyUnsafe(topology), storageCircuitError);

const loadTopologyUnsafe = (seed: TopologyResponse): TopologyResponse => {
  if (!existsSync(storagePath)) {
    try {
      writeEncryptedTopology(seed);
    } catch (cause) {
      throw apiError('Не удалось инициализировать хранилище топологии', {
        status: 503,
        auditAction: 'storage.write_failed',
        auditReason: 'TOPOLOGY_INITIALIZE_FAILED',
        cause,
      });
    }
    return structuredClone(seed);
  }
  try {
    const stored = JSON.parse(readFileSync(storagePath, 'utf8')) as unknown;
    if (isEncryptedEnvelope(stored)) {
      const { plaintext, keyId } = decryptString(stored, TOPOLOGY_PURPOSE);
      const topology = JSON.parse(plaintext) as TopologyResponse;
      if (keyId !== getCurrentKeyId()) {
        writeEncryptedTopology(topology);
        appendSystemAuditEvent('security.key_rotated', 'TOPOLOGY_REENCRYPTED');
      }
      return topology;
    }

    const topology = stored as TopologyResponse;
    writeEncryptedTopology(topology);
    appendSystemAuditEvent('security.storage_migrated', 'TOPOLOGY_ENCRYPTED');
    return topology;
  } catch (cause) {
    throw apiError('Не удалось прочитать хранилище топологии', {
      status: 503,
      auditAction: 'storage.read_failed',
      auditReason: 'TOPOLOGY_READ_FAILED',
      cause,
    });
  }
};

const saveTopologyUnsafe = (topology: TopologyResponse): void => {
  try {
    writeEncryptedTopology(topology);
  } catch (cause) {
    throw apiError('Не удалось сохранить хранилище топологии', {
      status: 503,
      auditAction: 'storage.write_failed',
      auditReason: 'TOPOLOGY_WRITE_FAILED',
      cause,
    });
  }
};