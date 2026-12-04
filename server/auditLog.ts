import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AuditEvent } from '../src/types/access';
import {
  decryptString,
  deriveCurrentKey,
  encryptString,
  getCurrentKeyId,
  isEncryptedEnvelope,
} from './crypto.ts';

const auditPath = resolve(process.env.AUDIT_LOG_PATH ?? 'data/audit.jsonl');
const pseudonymKey = (): Buffer => {
  const configured = process.env.AUDIT_PSEUDONYM_KEY;
  if (configured) {
    const key = Buffer.from(configured, 'utf8');
    if (key.byteLength < 32) throw new Error('AUDIT_PSEUDONYM_KEY must contain at least 32 bytes');
    return key;
  }
  return deriveCurrentKey('audit-pseudonym');
};

const writeEncryptedEvents = (events: AuditEvent[]): void => {
  const temporaryPath = `${auditPath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(auditPath), { recursive: true, mode: 0o700 });
    const serialized = events
      .map((event) => JSON.stringify(encryptString(JSON.stringify(event), 'audit-log')))
      .join('\n');
    writeFileSync(temporaryPath, serialized ? `${serialized}\n` : '', {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporaryPath, auditPath);
    chmodSync(auditPath, 0o600);
  } catch (cause) {
    try {
      unlinkSync(temporaryPath);
    } catch (cleanupError) {
      if (typeof cleanupError !== 'object' || cleanupError === null ||
          !('code' in cleanupError) || cleanupError.code !== 'ENOENT') {
        throw cleanupError;
      }
    }
    throw cause;
  }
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
    const encryptedLine = JSON.stringify(encryptString(JSON.stringify(event), 'audit-log'));
    appendFileSync(auditPath, `${encryptedLine}\n`, {
      encoding: 'utf8',
      flag: 'a',
      mode: 0o600,
    });
    chmodSync(auditPath, 0o600);
  } catch (cause) {
    throw Object.assign(new Error('Журнал аудита недоступен для записи'), {
      auditWriteFailed: true,
      cause,
    });
  }
  return event;
};

export const readAuditEvents = (): AuditEvent[] => {
  if (!existsSync(auditPath)) return [];
  const events: AuditEvent[] = [];
  let needsRewrite = false;
  let keyRotation = false;
  for (const line of readFileSync(auditPath, 'utf8').split('\n').filter((item) => item.length > 0)) {
    const parsed = JSON.parse(line) as unknown;
    if (isEncryptedEnvelope(parsed)) {
      const { plaintext, keyId } = decryptString(parsed, 'audit-log');
      events.push(JSON.parse(plaintext) as AuditEvent);
      if (keyId !== getCurrentKeyId()) {
        needsRewrite = true;
        keyRotation = true;
      }
    } else {
      events.push(parsed as AuditEvent);
      needsRewrite = true;
    }
  }
  if (needsRewrite) {
    writeEncryptedEvents(events);
    appendAuditEvent({
      requestId: randomUUID(),
      actorId: null,
      orgId: null,
      segmentIds: [],
      action: keyRotation ? 'security.key_rotated' : 'security.storage_migrated',
      result: 'allowed',
      reasonCode: keyRotation ? 'AUDIT_LOG_REENCRYPTED' : 'AUDIT_LOG_MIGRATED',
    });
  }
  return events;
};
