import { useState } from 'react';
import { topologyService, type TopologyImportPreview } from '../../api/topologyService';
import styles from './TopologyImportPanel.module.scss';

interface TopologyImportPanelProps {
  onImported: () => Promise<void>;
}

export const TopologyImportPanel = ({ onImported }: TopologyImportPanelProps) => {
  const [preview, setPreview] = useState<TopologyImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const stageFile = async (file?: File) => {
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError('Размер файла превышает 2 MiB');
      setMessage(null);
      setPreview(null);
      return;
    }
    setBusy(true);
    setMessage(null);
    setError(null);
    setPreview(null);
    try {
      const staged = await topologyService.stageImport(await file.text());
      setPreview(staged);
      setMessage('Файл проверен изолированным процессом и сохранён во временной области. Текущая топология не изменена.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось подготовить импорт');
    } finally {
      setBusy(false);
    }
  };

  const confirmImport = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      await topologyService.confirmImport(preview.importId);
      await onImported();
      setPreview(null);
      setMessage('Импорт подтверждён и опубликован.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Не удалось опубликовать импорт');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.panel} aria-labelledby="topology-import-title">
      <h3 id="topology-import-title">Импорт топологии</h3>
      <p>Проверка выполняется отдельно, с лимитом ресурсов. Публикация требует подтверждения.</p>
      <label className={styles.fileLabel}>
        Выбрать JSON
        <input
          type="file"
          accept=".json,application/json"
          disabled={busy}
          onChange={(event) => {
            void stageFile(event.currentTarget.files?.[0]);
            event.currentTarget.value = '';
          }}
        />
      </label>
      {preview && (
        <div className={styles.preview}>
          <strong>Проверка пройдена</strong>
          <span>Узлов: {preview.nodeCount}; связей: {preview.connectionCount}</span>
          <span>SHA-256: {preview.sha256}</span>
          <span>Временная область действует {Math.round(preview.expiresInSeconds / 60)} мин.</span>
          <button type="button" disabled={busy} onClick={() => void confirmImport()}>
            {busy ? 'Обработка…' : 'Подтвердить и опубликовать'}
          </button>
        </div>
      )}
      {busy && !preview && <span className={styles.status}>Проверка файла…</span>}
      {message && <span className={styles.status}>{message}</span>}
      {error && <span className={styles.error} role="alert">{error}</span>}
    </section>
  );
};
