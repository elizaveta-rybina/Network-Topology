import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AuditAction, AuditEvent } from '../src/types/access';
import {
  decryptString,
  deriveCurrentKey,
  encryptString,
  getCurrentKeyId,
  isEncryptedEnvelope,
} from './crypto';
import { apiError } from './apiErrors';
import { writeFileAtomic600 } from './secureFile';

/**
 * Журнал аудита: append-only JSONL, где каждая строка — отдельный конверт
 * AES-256-GCM (см. `server/crypto.ts`). Файл никогда не содержит открытых
 * событий; субъект записывается необратимым HMAC-псевдонимом, чтобы журнал
 * не раскрывал логины. Запись невозможна — операция, породившая событие,
 * тоже считается невыполненной (fail-closed).
 */
const auditPath = resolve(process.env.AUDIT_LOG_PATH ?? 'data/audit.jsonl');
const AUDIT_PURPOSE = 'audit-log';

/** Ключ псевдонимизации: внешний секрет либо производный от мастер-ключа через HKDF. */
const pseudonymKey = (): Buffer => {
  const configured = process.env.AUDIT_PSEUDONYM_KEY;
  if (configured) {
    const key = Buffer.from(configured, 'utf8');
    if (key.byteLength < 32) throw new Error('AUDIT_PSEUDONYM_KEY must contain at least 32 bytes');
    return key;
  }
  return deriveCurrentKey('audit-pseudonym');
};

export interface AuditWrite {
  requestId: string;
  actorId: string | null;
  orgId: string | null;
  segmentIds: string[];
  action: AuditEvent['action'];
  result: AuditEvent['result'];
  reasonCode: string;
  volume?: AuditEvent['volume'];
  durationMs?: number;
}

/** Необратимый псевдоним субъекта: по журналу нельзя восстановить логин. */
export const pseudonymizeActorId = (actorId: string): string =>
  createHmac('sha256', pseudonymKey()).update(actorId).digest('hex').slice(0, 24);

export const appendAuditEvent = (input: AuditWrite): AuditEvent => {
  const event: AuditEvent = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    requestId: input.requestId,
    actorId: input.actorId ? pseudonymizeActorId(input.actorId) : null,
    orgId: input.orgId,
    segmentIds: [...input.segmentIds],
    action: input.action,
    result: input.result,
    reasonCode: input.reasonCode,
    ...(input.volume ? { volume: input.volume } : {}),
    ...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
  };
  try {
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
    const encryptedLine = JSON.stringify(encryptString(JSON.stringify(event), AUDIT_PURPOSE));
    appendFileSync(auditPath, `${encryptedLine}\n`, {
      encoding: 'utf8',
      flag: 'a',
      mode: 0o600,
    });
    chmodSync(auditPath, 0o600);
  } catch (cause) {
    throw apiError('Журнал аудита недоступен для записи', { auditWriteFailed: true, cause });
  }
  return event;
};

/** Системное событие без субъекта: запуск API, миграция и ротация ключей. */
export const appendSystemAuditEvent = (action: AuditAction, reasonCode: string): AuditEvent =>
  appendAuditEvent({
    requestId: randomUUID(),
    actorId: null,
    orgId: null,
    segmentIds: [],
    action,
    result: 'allowed',
    reasonCode,
  });

interface ParsedAuditLine {
  event: AuditEvent;
  /** Запись сделана прежним ключом — журнал нужно перешифровать. */
  staleKey: boolean;
  /** Незашифрованная запись — журнал нужно мигрировать. */
  unencrypted: boolean;
}

const parseAuditLine = (line: string): ParsedAuditLine => {
  const parsed = JSON.parse(line) as unknown;
  if (isEncryptedEnvelope(parsed)) {
    const { plaintext, keyId } = decryptString(parsed, AUDIT_PURPOSE);
    return {
      event: JSON.parse(plaintext) as AuditEvent,
      staleKey: keyId !== getCurrentKeyId(),
      unencrypted: false,
    };
  }
  return { event: parsed as AuditEvent, staleKey: false, unencrypted: true };
};

const rewriteEncryptedEvents = (events: AuditEvent[]): void => {
  const serialized = events
    .map((event) => JSON.stringify(encryptString(JSON.stringify(event), AUDIT_PURPOSE)))
    .join('\n');
  writeFileAtomic600(auditPath, serialized ? `${serialized}\n` : '');
};

/**
 * Чтение журнала. Заодно журнал приводится к текущей схеме хранения:
 * открытые записи мигрируются, записи прежним ключом перешифровываются —
 * оба перехода фиксируются системными событиями аудита.
 */
export const readAuditEvents = (): AuditEvent[] => {
  if (!existsSync(auditPath)) return [];
  const lines = readFileSync(auditPath, 'utf8').split('\n').filter((item) => item.length > 0);
  if (lines.length === 0) return [];

  const events: AuditEvent[] = [];
  let needsRewrite = false;
  let keyRotation = false;
  for (const line of lines) {
    const parsed = parseAuditLine(line);
    events.push(parsed.event);
    needsRewrite ||= parsed.staleKey || parsed.unencrypted;
    keyRotation ||= parsed.staleKey;
  }

  if (needsRewrite) {
    rewriteEncryptedEvents(events);
    appendSystemAuditEvent(
      keyRotation ? 'security.key_rotated' : 'security.storage_migrated',
      keyRotation ? 'AUDIT_LOG_REENCRYPTED' : 'AUDIT_LOG_MIGRATED',
    );
  }
  return events;
};
