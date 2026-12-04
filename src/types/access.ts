/**
 * Доменная модель контроля доступа (раздел 2 «Матрица контроля доступа»):
 * RBAC задаёт допустимые операции по роли, ABAC уточняет их атрибутами
 * (организация, проект, сетевой сегмент, срок сессии, лимит экспорта).
 */

export type Role = 'org_admin' | 'network_analyst' | 'observer' | 'security_auditor';

/** Операции из таблиц 2 и 3, доступные пользовательским ролям. */
export type Operation =
  | 'topology:read'
  | 'topology:filter'
  | 'topology:export'
  | 'topology:write'
  | 'users:read'
  | 'users:create'
  | 'users:assign_rights'
  | 'users:revoke'
  | 'projects:read'
  | 'projects:create'
  | 'audit:read'
  | 'audit:search'
  | 'audit:export';

export interface ExportPolicy {
  allowed: boolean;
  /** Лимит количества узлов в одной выгрузке (ABAC-контекст «лимит экспорта»). */
  maxNodesPerExport: number;
}

export interface Organization {
  id: string;
  name: string;
  exportPolicy: ExportPolicy;
}

export interface Project {
  id: string;
  name: string;
  orgId: string;
  /** Сетевые сегменты, входящие в проект. */
  segmentIds: string[];
}

export interface Account {
  id: string;
  login: string;
  displayName: string;
  role: Role;
  orgId: string;
  /** Проекты, назначенные учётной записи: определяют видимую область топологии. */
  assignedProjectIds: string[];
}

/** Учётная запись без секрета — то, что разрешено видеть интерфейсу. */
export type PublicAccount = Account;

export interface Session {
  id: string;
  accountId: string;
  issuedAt: number;
  expiresAt: number;
  /** Момент последней повторной аутентификации (для чувствительных операций). */
  lastReAuthAt: number;
}

/** ABAC-контекст решения: атрибуты ресурса и субъекта. */
export interface AccessContext {
  /** Организация ресурса (целевая учётная запись, проект, топология). */
  resourceOrgId?: string;
  /** Число узлов, попадающих в выгрузку. */
  exportNodeCount?: number;
}

export interface AccessDecision {
  allowed: boolean;
  /** Причина отказа — показывается пользователю и пишется в аудит. */
  reason?: string;
  /** Отказ из-за отсутствия свежей повторной аутентификации. */
  needsReAuth?: boolean;
}

export type AuditAction =
  | 'authentication.login'
  | 'authentication.logout'
  | 'authentication.failed'
  | 'authentication.reauthenticated'
  | 'access.denied'
  | 'admin.user_created'
  | 'admin.role_changed'
  | 'admin.rights_assigned'
  | 'admin.rights_revoked'
  | 'topology.read'
  | 'topology.search'
  | 'topology.export'
  | 'topology.write'
  | 'import.staged'
  | 'import.validation_failed'
  | 'import.limit_exceeded'
  | 'import.published'
  | 'security.xss_suspected'
  | 'audit.read'
  | 'audit.read_failed'
  | 'audit.search'
  | 'audit.export'
  | 'api.request_failed'
  | 'storage.read_failed'
  | 'storage.write_failed'
  | 'security.key_accessed'
  | 'security.key_rotated'
  | 'security.storage_migrated';

export interface AuditEvent {
  id: string;
  timestamp: string;
  requestId: string;
  actorId: string | null;
  orgId: string | null;
  segmentIds: string[];
  action: AuditAction;
  result: 'allowed' | 'denied' | 'failed';
  reasonCode: string;
  volume?: {
    requestBytes?: number;
    responseBytes?: number;
    nodes?: number;
    connections?: number;
    events?: number;
  };
  durationMs?: number;
}
