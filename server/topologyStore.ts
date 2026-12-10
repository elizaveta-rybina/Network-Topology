import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TopologyResponse } from '../src/types/topology';
import { appendSystemAuditEvent } from './auditLog';
import { decryptString, encryptString, getCurrentKeyId, isEncryptedEnvelope } from './crypto';
import { apiError } from './apiErrors';
import { writeFileAtomic600 } from './secureFile';

/**
 * Шифрованное хранилище топологии: файл на диске содержит только конверт
 * AES-256-GCM (см. `server/crypto.ts`). При чтении хранилище приводится
 * к текущей схеме: открытый JSON шифруется (миграция), данные, зашифрованные
 * прежним ключом, перешифровываются (ротация) — оба перехода аудируются.
 */
const storagePath = resolve(process.cwd(), 'data/topology.json');
const TOPOLOGY_PURPOSE = 'topology';

const writeEncryptedTopology = (topology: TopologyResponse): void =>
  writeFileAtomic600(
    storagePath,
    `${JSON.stringify(encryptString(JSON.stringify(topology, null, 2), TOPOLOGY_PURPOSE))}\n`,
  );

export const loadTopology = (seed: TopologyResponse): TopologyResponse => {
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

export const saveTopology = (topology: TopologyResponse): void => {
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
