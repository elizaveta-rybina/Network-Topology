import { createHash, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AuditAction } from '../src/types/access';
import type { TopologyResponse } from '../src/types/topology';
import { apiError } from './apiErrors';

/**
 * Staging импорта: проверенный файл короткое время хранится в памяти до
 * явного подтверждения. Целостность подготовленного объекта закрепляется
 * SHA-256 и перепроверяется при публикации, чтобы между проверкой и
 * записью данные не могли измениться незаметно.
 */
const MAX_ACTIVE_IMPORT_VALIDATORS = 2;
const MAX_STAGED_IMPORTS = 20;
const MAX_STAGED_IMPORTS_PER_SESSION = 3;
const VALIDATION_TIMEOUT_MS = 10_000;

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const STAGING_TTL_MS = 10 * 60 * 1000;

let activeImportValidators = 0;

export const sha256Hex = (value: string): string =>
  createHash('sha256').update(value, 'utf8').digest('hex');

interface StagedImportRecord {
  ownerSessionId: string;
  expiresAt: number;
  validatedSha256: string;
  topology: TopologyResponse;
}

const stagedImports = new Map<string, StagedImportRecord>();

export const pruneExpiredStagedImports = (): void => {
  for (const [id, staged] of stagedImports) {
    if (staged.expiresAt <= Date.now()) stagedImports.delete(id);
  }
};

export const getStagingLimitError = (
  sessionId: string,
): { message: string; reasonCode: string } | null => {
  if (stagedImports.size >= MAX_STAGED_IMPORTS) {
    return { message: 'Временная область импорта заполнена, повторите позже', reasonCode: 'STAGING_CAPACITY' };
  }
  const perSession = [...stagedImports.values()]
    .filter((item) => item.ownerSessionId === sessionId).length;
  if (perSession >= MAX_STAGED_IMPORTS_PER_SESSION) {
    return { message: 'Достигнут лимит одновременно подготовленных импортов', reasonCode: 'SESSION_STAGING_LIMIT' };
  }
  return null;
};

export const addStagedImport = (sessionId: string, topology: TopologyResponse): string => {
  const importId = randomUUID();
  stagedImports.set(importId, {
    ownerSessionId: sessionId,
    expiresAt: Date.now() + STAGING_TTL_MS,
    validatedSha256: sha256Hex(JSON.stringify(topology)),
    topology,
  });
  return importId;
};

export type StagedImportClaim =
  | { status: 200; topology: TopologyResponse }
  | { status: 403 | 404 | 409; message: string; reasonCode: string; action: AuditAction };

/**
 * Извлечение подготовленного импорта перед публикацией: срок действия,
 * владелец и целостность (пересчёт SHA-256) проверяются одной операцией,
 * запись удаляется из staging сразу после успешного извлечения.
 */
export const claimStagedImport = (importId: string, sessionId: string): StagedImportClaim => {
  const staged = stagedImports.get(importId);
  if (!staged) {
    return {
      status: 404,
      message: 'Подготовленный импорт не найден',
      reasonCode: 'STAGING_NOT_FOUND',
      action: 'import.validation_failed',
    };
  }
  if (staged.expiresAt <= Date.now()) {
    stagedImports.delete(importId);
    return {
      status: 404,
      message: 'Срок действия подготовленного импорта истёк',
      reasonCode: 'STAGING_EXPIRED',
      action: 'import.validation_failed',
    };
  }
  if (staged.ownerSessionId !== sessionId) {
    return {
      status: 403,
      message: 'Подготовленный импорт принадлежит другой сессии',
      reasonCode: 'STAGING_OWNER_MISMATCH',
      action: 'access.denied',
    };
  }
  if (sha256Hex(JSON.stringify(staged.topology)) !== staged.validatedSha256) {
    stagedImports.delete(importId);
    return {
      status: 409,
      message: 'Проверка целостности подготовленного импорта не пройдена',
      reasonCode: 'STAGING_INTEGRITY_MISMATCH',
      action: 'import.validation_failed',
    };
  }
  stagedImports.delete(importId);
  return { status: 200, topology: staged.topology };
};

/**
 * Проверка импорта в изолированном процессе: лимит памяти, стека и времени
 * защищают сервер от некорректных или злонамеренных файлов.
 */
export const validateImportInProcess = (content: string): Promise<TopologyResponse> => new Promise((resolveImport, reject) => {
  if (activeImportValidators >= MAX_ACTIVE_IMPORT_VALIDATORS) {
    reject(apiError('Все процессы проверки импорта заняты, повторите позже', { status: 429 }));
    return;
  }
  const validator = fork(fileURLToPath(new URL('./importValidator.mjs', import.meta.url)), [], {
    execArgv: ['--max-old-space-size=64', '--stack-size=2048'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  activeImportValidators++;
  let settled = false;
  const finish = (complete: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    activeImportValidators--;
    validator.kill();
    complete();
  };
  const timeout = setTimeout(() => {
    finish(() => reject(apiError('Превышено время проверки импорта', { status: 400 })));
  }, VALIDATION_TIMEOUT_MS);

  validator.once('message', (result: { topology?: TopologyResponse; error?: string }) => {
    if (result.topology) {
      const { topology } = result;
      finish(() => resolveImport(topology));
    } else {
      finish(() => reject(apiError(result.error ?? 'Проверка импорта не выполнена', { status: 400 })));
    }
  });
  validator.once('error', (error) => finish(() => reject(error)));
  validator.once('exit', (code) => {
    if (!settled) finish(() => reject(apiError(
      `Изолированный процесс проверки импорта завершился с кодом ${code}`,
      { status: 400 },
    )));
  });
  validator.send({ content }, (error) => {
    if (error) finish(() => reject(error));
  });
});
