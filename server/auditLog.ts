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
 * не раскрывал логины.
 *
 * Отказ журнала (Таблица 7 «SIEM или журнал недоступен»): события
 * буферизуются в памяти процесса, чтение разрешённых данных продолжается;
 * при исчерпании буфера блокируются опасные изменения и экспорты,
 * а при жёстком пределе — все операции (fail-closed). После восстановления
 * записи накопленный буфер досылается в журнал первой же операцией.
 */
const auditPath = resolve(process.env.AUDIT_LOG_PATH ?? 'data/audit.jsonl');
const AUDIT_PURPOSE = 'audit-log';
/** Дальше этого объёма буфера блокируются опасные изменения и экспорты. */
const AUDIT_BUFFER_SOFT_LIMIT = 128;
/** Жёсткий предел: буферизация невозможна — блокируются все операции. */
const AUDIT_BUFFER_HARD_LIMIT = 1024;

const auditBuffer: AuditEvent[] = [];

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

/**
 * Опасные события — изменения и выгрузки. При переполнении буфера такие
 * операции блокируются: неаудируемое изменение данных недопустимо.
 */
const isDangerousAuditAction = (action: AuditEvent['action']): boolean =>
  action === 'topology.write' ||
  action === 'topology.export' ||
  action === 'audit.export' ||
  action.startsWith('import.') ||
  action.startsWith('admin.');

const serializeAuditEvent = (event: AuditEvent): string =>
  JSON.stringify(encryptString(JSON.stringify(event), AUDIT_PURPOSE));

const appendAuditLines = (lines: string): void => {
  mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
  appendFileSync(auditPath, lines, { encoding: 'utf8', flag: 'a', mode: 0o600 });
  chmodSync(auditPath, 0o600);
};

/** Досылает накопленный буфер в журнал; вызывается каждой записью и чтением. */
const flushAuditBuffer = (): void => {
  if (auditBuffer.length === 0) return;
  const lines = auditBuffer.map(serializeAuditEvent).join('\n');
  appendAuditLines(`${lines}\n`);
  auditBuffer.length = 0;
};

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
    // Сначала — попытка дослать накопленное, затем новая запись.
    flushAuditBuffer();
    appendAuditLines(`${serializeAuditEvent(event)}\n`);
  } catch (cause) {
    // Журнал всё ещё недоступен: событие буферизуется, пока лимит не исчерпан.
    if (auditBuffer.length >= AUDIT_BUFFER_HARD_LIMIT ||
        (isDangerousAuditAction(event.action) && auditBuffer.length >= AUDIT_BUFFER_SOFT_LIMIT)) {
      throw apiError('Журнал аудита недоступен или переполнен, операция не завершена', {
        status: 503,
        auditWriteFailed: true,
        cause,
      });
    }
    auditBuffer.push(event);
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

/**
 * Чтение журнала с восстановлением: открытые записи мигрируются, записи
 * прежним ключом перешифровываются — оба перехода фиксируются системными
 * событиями. Оборванная (нечитаемая) строка пропускается с предупреждением:
 * чтение не должно падать из-за последнего сбоя записи. События, надёжно
 * зафиксированные только в буфере, также входят в выдачу.
 */
export const readAuditEvents = (): AuditEvent[] => {
  try {
    flushAuditBuffer();
  } catch {
    // Запись ещё недоступна — чтение продолжается по файлу и буферу.
  }

  const events: AuditEvent[] = [];
  let needsRewrite = false;
  let keyRotation = false;
  if (existsSync(auditPath)) {
    for (const line of readFileSync(auditPath, 'utf8').split('\n').filter((item) => item.length > 0)) {
      let parsed: ParsedAuditLine;
      try {
        parsed = parseAuditLine(line);
      } catch (cause) {
        console.error(JSON.stringify({ reasonCode: 'AUDIT_LINE_CORRUPT', cause: String(cause) }));
        continue;
      }
      events.push(parsed.event);
      needsRewrite ||= parsed.staleKey || parsed.unencrypted;
      keyRotation ||= parsed.staleKey;
    }
  }

  if (needsRewrite) {
    // Переписать журнал может не получиться (нет прав на запись):
    // миграция повторится при следующем чтении, но выдача не блокируется.
    try {
      rewriteEncryptedEvents(events);
      appendSystemAuditEvent(
        keyRotation ? 'security.key_rotated' : 'security.storage_migrated',
        keyRotation ? 'AUDIT_LOG_REENCRYPTED' : 'AUDIT_LOG_MIGRATED',
      );
    } catch (cause) {
      console.error(JSON.stringify({ reasonCode: 'AUDIT_REWRITE_FAILED', cause: String(cause) }));
    }
  }
  return [...events, ...auditBuffer];
};

const rewriteEncryptedEvents = (events: AuditEvent[]): void => {
  const serialized = events
    .map((event) => serializeAuditEvent(event))
    .join('\n');
  writeFileAtomic600(auditPath, serialized ? `${serialized}\n` : '');
};
