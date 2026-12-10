import { Component, type ErrorInfo, type ReactNode } from 'react';
import styles from './GraphErrorBoundary.module.scss';

interface GraphErrorBoundaryProps {
  /** Переводит дашборд в облегчённый табличный просмотр. */
  onFallback: () => void;
  children: ReactNode;
}

interface GraphErrorBoundaryState {
  failed: boolean;
}

/**
 * Граница ошибки отрисовки (Таблица 7: «WebGL или графический драйвер»):
 * сбой рендеринга не ломает интерфейс и не трогает данные — сервер и
 * топология целы, пользователю сразу предлагается облегчённый табличный
 * просмотр без canvas-графики.
 */
export class GraphErrorBoundary extends Component<GraphErrorBoundaryProps, GraphErrorBoundaryState> {
  state: GraphErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): GraphErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('Сбой отрисовки графа', error, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <section className={styles.fallback} aria-label="Отрисовка графа недоступна">
          <h2 className={styles.title}>Не удалось отрисовать граф</h2>
          <p className={styles.text}>
            Вероятная причина — сбой графического драйвера или браузера.
            Данные и сервер не затронуты: доступен облегчённый табличный просмотр топологии.
          </p>
          <button className={styles.fallbackButton} onClick={this.props.onFallback}>
            Открыть табличный просмотр
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}
