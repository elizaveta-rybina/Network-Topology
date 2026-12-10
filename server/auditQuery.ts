import type { Account, AuditEvent } from '../src/types/access';
import { pseudonymizeActorId } from './auditLog';

/**
 * Матрица видимости журнала аудита (только своя организация):
 * - аудитор безопасности — все события организации;
 * - аналитик — только собственные события топологии и отказы доступа;
 * - администратор организации — события аутентификации и управления правами.
 * Все прочие роли и чужие организации событий не видят.
 */
export const isAuditVisibleTo = (account: Account, event: AuditEvent): boolean => {
  if (event.orgId !== account.orgId) return false;
  if (account.role === 'security_auditor') return true;
  if (account.role === 'network_analyst') {
    return event.actorId === pseudonymizeActorId(account.id) &&
      (event.action.startsWith('topology.') || event.action === 'access.denied');
  }
  if (account.role === 'org_admin') {
    return event.action.startsWith('authentication.') ||
      event.action.startsWith('admin.') ||
      event.action === 'access.denied';
  }
  return false;
};

export const visibleAuditEventsFor = (
  account: Account,
  events: AuditEvent[],
): AuditEvent[] => events.filter((event) => isAuditVisibleTo(account, event));

/** Текст для поиска: поисковая строка пользователя в журнал не попадает. */
export const searchableAuditText = (event: AuditEvent): string =>
  [event.actorId, event.orgId, ...event.segmentIds, event.action, event.result, event.reasonCode]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
