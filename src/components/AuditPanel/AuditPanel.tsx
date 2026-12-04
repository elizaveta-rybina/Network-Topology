import { useCallback, useEffect, useState } from 'react';
import type { AuditEvent } from '../../types/access';
import { AUDIT_ACTION_LABELS } from '../../access/audit';
import { auditService } from '../../api/auditService';
import { downloadFile } from '../../ utils/downloadFile';
import { canRole } from '../../access/permissions';
import { useSession } from '../../hooks/useSession';
import { Modal } from '../Modal/Modal';
import styles from './AuditPanel.module.scss';

interface AuditPanelProps {
  onClose: () => void;
}

const formatTime = (timestamp: string): string => new Date(timestamp).toISOString();

/** Журнал событий: только чтение, поиск и выгрузка; без редактирования и удаления. */
export const AuditPanel = ({ onClose }: AuditPanelProps) => {
  const { account } = useSession();
  const canExport = account ? canRole(account.role, 'audit:export') : false;
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const search = useCallback(async (q: string) => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await auditService.searchEvents(q);
      setEvents(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось прочитать журнал аудита');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    auditService.searchEvents('').then((result) => {
      if (active) setEvents(result);
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : 'Не удалось прочитать журнал аудита');
    }).finally(() => {
      if (active) setIsLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  const exportLog = async () => {
    setError(null);
    setNotice(null);
    try {
      const { fileName, content } = await auditService.exportEvents();
      downloadFile(fileName, content);
      setNotice(`Журнал выгружен: ${fileName}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось выгрузить журнал аудита');
    }
  };

  return (
    <Modal title="Журнал событий безопасности" onClose={onClose} wide>
      {error && <div className={styles.error}>{error}</div>}
      {notice && <div className={styles.notice}>{notice}</div>}

      <div className={styles.toolbar}>
        <form
          className={styles.searchForm}
          onSubmit={(e) => {
            e.preventDefault();
            search(query);
          }}
        >
          <input
            className={styles.searchInput}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск: псевдоним, действие, код причины…"
          />
          <button type="submit" className={styles.searchButton} disabled={isLoading}>
            Найти
          </button>
        </form>
        {canExport && (
          <button className={styles.exportButton} onClick={exportLog}>
            Выгрузить журнал
          </button>
        )}
      </div>

      <div className={styles.hint}>
        Поиск и выгрузка фиксируются в самом журнале отдельными событиями
      </div>

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Время UTC</th>
              <th>Request ID</th>
              <th>Псевдоним субъекта</th>
              <th>Организация</th>
              <th>Сегменты</th>
              <th>Событие</th>
              <th>Результат / код причины</th>
              <th>Объём / нагрузка</th>
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.id} className={event.result !== 'allowed' ? styles.deniedRow : ''}>
                <td className={styles.timeCell}>{formatTime(event.timestamp)}</td>
                <td className={styles.monoCell}>{event.requestId}</td>
                <td className={styles.monoCell}>{event.actorId ?? '—'}</td>
                <td>{event.orgId ?? '—'}</td>
                <td>{event.segmentIds.join(', ') || '—'}</td>
                <td>{AUDIT_ACTION_LABELS[event.action]}</td>
                <td>
                  <span className={event.result !== 'allowed' ? styles.deniedBadge : styles.allowedBadge}>
                    {event.result === 'denied' ? 'отказ' : event.result === 'failed' ? 'ошибка' : 'успех'}
                  </span>
                  <div className={styles.monoCell}>{event.reasonCode}</div>
                </td>
                <td className={styles.detailsCell}>
                  {event.volume?.nodes !== undefined && <div>Узлы: {event.volume.nodes}</div>}
                  {event.volume?.connections !== undefined && <div>Связи: {event.volume.connections}</div>}
                  {event.volume?.events !== undefined && <div>События: {event.volume.events}</div>}
                  {event.volume?.requestBytes !== undefined && <div>Вход: {event.volume.requestBytes} Б</div>}
                  {event.volume?.responseBytes !== undefined && <div>Выход: {event.volume.responseBytes} Б</div>}
                  {event.durationMs !== undefined && <div>Время: {event.durationMs} мс</div>}
                </td>
              </tr>
            ))}
            {!isLoading && events.length === 0 && (
              <tr>
                <td colSpan={8} className={styles.emptyCell}>Событий не найдено</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Modal>
  );
};
