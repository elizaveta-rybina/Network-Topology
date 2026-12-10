import type { ApiConnection, ApiNode } from '../../types/topology';
import styles from './TopologyTableView.module.scss';

interface TopologyTableViewProps {
  nodes: ApiNode[];
  connections: ApiConnection[];
  onBackToGraph: () => void;
  /** Причина включения облегчённого режима (сбой отрисовки). */
  reason?: string | null;
}

const STATE_LABELS: Record<ApiNode['state'], string> = {
  ok: 'норма',
  warning: 'предупреждение',
  error: 'ошибка',
};

/**
 * Облегчённое табличное представление топологии (Таблица 7): не зависит от
 * canvas-графики и драйвера, работает при сбое отрисовки графа; только
 * просмотр — данные не изменяются и не выгружаются отсюда.
 */
export const TopologyTableView = ({ nodes, connections, onBackToGraph, reason }: TopologyTableViewProps) => (
  <main className={styles.tableView} aria-label="Облегчённый табличный просмотр топологии">
    <header className={styles.header}>
      <div>
        <h2 className={styles.title}>Табличный просмотр топологии</h2>
        <p className={styles.subtitle}>
          {reason ?? 'Облегчённый режим: без графической отрисовки.'}
          {' '}Узлов: {nodes.length} · связей: {connections.length}
        </p>
      </div>
      <button className={styles.backButton} onClick={onBackToGraph}>
        Вернуться к графу
      </button>
    </header>

    <section className={styles.tableWrap} aria-label="Узлы топологии">
      <h3 className={styles.sectionTitle}>Узлы</h3>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>ID</th>
            <th>Название</th>
            <th>Тип</th>
            <th>Состояние</th>
            <th>Сегмент</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => (
            <tr key={node.id}>
              <td className={styles.mono}>{node.id}</td>
              <td>{node.label}</td>
              <td>{node.type}</td>
              <td><span className={styles[`state-${node.state}`]}>{STATE_LABELS[node.state]}</span></td>
              <td>{node.segmentId ?? '—'}</td>
            </tr>
          ))}
          {nodes.length === 0 && (
            <tr><td colSpan={5} className={styles.empty}>Узлов нет</td></tr>
          )}
        </tbody>
      </table>
    </section>

    <section className={styles.tableWrap} aria-label="Связи топологии">
      <h3 className={styles.sectionTitle}>Связи</h3>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>ID</th>
            <th>Откуда</th>
            <th>Куда</th>
            <th>Тип</th>
          </tr>
        </thead>
        <tbody>
          {connections.map((connection) => (
            <tr key={connection.id}>
              <td className={styles.mono}>{connection.id}</td>
              <td className={styles.mono}>{connection.source}</td>
              <td className={styles.mono}>{connection.target}</td>
              <td>{connection.type}</td>
            </tr>
          ))}
          {connections.length === 0 && (
            <tr><td colSpan={4} className={styles.empty}>Связей нет</td></tr>
          )}
        </tbody>
      </table>
    </section>
  </main>
);
