import type { Role } from '../src/types/access';

/**
 * Лимиты объёма данных по уровню доступа и типу операции (раздел 5):
 * даже разрешённая роль не может одним запросом нагрузить API бесконечной
 * выдачей, импортом или выгрузкой. Лимит 0 означает, что операция роли
 * недоступна — RBAC запрещает её отдельно, здесь 0 только документирует
 * запрет и страхует от рассинхронизации матрицы ролей.
 */
export interface OperationLimits {
  /** Максимум узлов в выдаче топологии за один запрос. */
  readMaxNodes: number;
  /** Максимум узлов в файле импорта. */
  importMaxNodes: number;
  /** Максимум связей в файле импорта. */
  importMaxConnections: number;
  /** Максимум узлов в одной выгрузке (дополнительно к политике организации). */
  exportMaxNodes: number;
}

const ROLE_OPERATION_LIMITS: Record<Role, OperationLimits> = {
  org_admin: {
    readMaxNodes: 2_000,
    importMaxNodes: 0,
    importMaxConnections: 0,
    exportMaxNodes: 0,
  },
  network_analyst: {
    readMaxNodes: 5_000,
    // Аналитик пишет топологию: импорт ограничен скромнее абсолютного
    // предела валидатора, чтобы тяжёлый файл не дошёл до публикации.
    importMaxNodes: 200,
    importMaxConnections: 400,
    exportMaxNodes: 100,
  },
  observer: {
    readMaxNodes: 1_000,
    importMaxNodes: 0,
    importMaxConnections: 0,
    exportMaxNodes: 0,
  },
  security_auditor: {
    readMaxNodes: 0,
    importMaxNodes: 0,
    importMaxConnections: 0,
    exportMaxNodes: 0,
  },
};

export const getOperationLimits = (role: Role): OperationLimits =>
  ROLE_OPERATION_LIMITS[role];
