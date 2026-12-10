import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Атомарная запись секретного файла: контент сначала пишется во временный
 * файл с правами 0600, затем атомарно переименовывается на целевой путь.
 * Читатель никогда не видит частично записанный файл, а права доступа
 * не раскрывают содержимое другим пользователям ОС.
 */
export const writeFileAtomic600 = (path: string, contents: string): void => {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporaryPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporaryPath, path);
    chmodSync(path, 0o600);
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
