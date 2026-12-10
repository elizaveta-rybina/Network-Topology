import type { AuditAction, AuditEvent } from '../types/access';

/** Метки результатов событий аудита для интерфейса. */
export const AUDIT_RESULT_LABELS: Record<AuditEvent['result'], string> = {
  allowed: 'успех',
  denied: 'отказ',
  failed: 'ошибка',
};

export const AUDIT_ACTION_LABELS: Record<AuditAction, string> = {
  'authentication.login': 'Вход в систему',
  'authentication.logout': 'Выход',
  'authentication.failed': 'Ошибка аутентификации',
  'authentication.reauthenticated': 'Повторная аутентификация',
  'access.denied': 'Отказ в доступе',
  'admin.user_created': 'Создание пользователя',
  'admin.role_changed': 'Изменение роли',
  'admin.rights_assigned': 'Назначение прав',
  'admin.rights_revoked': 'Отзыв прав',
  'topology.read': 'Просмотр топологии',
  'topology.search': 'Поиск по топологии',
  'topology.export': 'Экспорт топологии',
  'topology.write': 'Изменение топологии',
  'import.staged': 'Импорт подготовлен',
  'import.validation_failed': 'Импорт не прошёл проверку',
  'import.limit_exceeded': 'Превышен лимит импорта',
  'import.published': 'Импорт опубликован',
  'security.xss_suspected': 'Подозрение на XSS',
  'audit.read': 'Просмотр журнала аудита',
  'audit.read_failed': 'Ошибка чтения журнала аудита',
  'audit.search': 'Поиск в журнале аудита',
  'audit.export': 'Экспорт журнала аудита',
  'api.request_failed': 'Ошибка API',
  'storage.read_failed': 'Ошибка чтения хранилища',
  'storage.write_failed': 'Ошибка записи хранилища',
  'security.key_accessed': 'Обращение к ключу шифрования',
  'security.key_rotated': 'Ротация ключа шифрования',
  'security.storage_migrated': 'Миграция зашифрованного хранилища',
};
