import type { Account, Session } from '../types/access';
import { SESSION_TTL_MS, isSessionExpired } from '../access/accessControl';
import {
  getAccountById,
  subscribeDirectory,
} from '../access/directory';
import { auditService } from './auditService';

/**
 * Мок аутентификации: играет роль сервера. Сессия создаётся только после
 * проверки пароля; все остальные сервисы извлекают область доступа
 * исключительно из этой сессии.
 */

interface AuthState {
  session: Session | null;
}

let state: AuthState = { session: null };
let snapshotVersion = 0;

const listeners = new Set<() => void>();
const emit = () => {
  snapshotVersion++;
  listeners.forEach((l) => l());
};

const newSessionId = () =>
  `sess-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '/api';

const startServerSession = async (login: string, password: string): Promise<string> => {
  const response = await fetch(`${API_BASE_URL}/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ login, password }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { message?: string } | null;
    throw new Error(body?.message ?? `Не удалось войти: HTTP ${response.status}`);
  }
  const body = await response.json() as { accountId?: unknown };
  if (typeof body.accountId !== 'string') throw new Error('Сервер вернул некорректную сессию');
  return body.accountId;
};

export const authService = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  /** Версия состояния для useSyncExternalStore. */
  getVersion: () => snapshotVersion,

  getSession(): Session | null {
    return state.session;
  },

  /** Сессия с проверкой срока; протухшая сессия сбрасывается. */
  getValidSession(): Session | null {
    if (state.session && isSessionExpired(state.session)) {
      state = { session: null };
      emit();
      return null;
    }
    return state.session;
  },

  getAccount(): Account | null {
    const session = this.getValidSession();
    if (!session) return null;
    return getAccountById(session.accountId) ?? null;
  },

  async login(login: string, password: string): Promise<void> {
    await new Promise((r) => setTimeout(r, 350));
    const accountId = await startServerSession(login.trim(), password);
    const account = getAccountById(accountId);
    if (!account) throw new Error('Учётная запись сервера отсутствует в локальном демо-каталоге');

    const now = Date.now();
    state = {
      session: {
        id: newSessionId(),
        accountId: account.id,
        issuedAt: now,
        expiresAt: now + SESSION_TTL_MS,
        lastReAuthAt: now, // вход сам по себе подтверждает личность
      },
    };
    emit();
  },

  async logout(): Promise<void> {
    try {
      const response = await fetch(`${API_BASE_URL}/session/logout`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error(`Не удалось закрыть серверную сессию: HTTP ${response.status}`);
    } finally {
      state = { session: null };
      emit();
    }
  },

  /** Повторная аутентификация: открывает окно чувствительных операций. */
  async reauthenticate(password: string): Promise<void> {
    await new Promise((r) => setTimeout(r, 250));
    const session = this.getValidSession();
    const account = this.getAccount();
    if (!session || !account) throw new Error('Сессия не активна');
    await auditService.reauthenticate(password);
    state = { session: { ...session, lastReAuthAt: Date.now() } };
    emit();
  },
};

// Каталог может меняться админскими операциями — интерфейс должен перерисоваться
subscribeDirectory(() => emit());
