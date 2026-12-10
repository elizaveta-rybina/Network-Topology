import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { SESSION_TTL_MS } from '../src/access/accessControl';
import { getAccountById } from '../src/access/directory';
import type { Account, Session } from '../src/types/access';

/**
 * Серверные сессии. Токен существует только в HttpOnly cookie; в памяти
 * сервера хранится его SHA-256-дайджест — обратимое шифрование токена не
 * нужно, серверу достаточно сравнения дайджестов.
 */
const sessions = new Map<string, Session>();
const SESSION_COOKIE = 'topology_session';

const sessionDigest = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

export const getSessionToken = (request: IncomingMessage): string | undefined => {
  const cookie = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  return cookie?.slice(`${SESSION_COOKIE}=`.length);
};

export interface Identity {
  session: Session;
  account: Account;
}

/** Идентификация по cookie; истёкшая сессия удаляется и отвергается. */
export const getIdentity = (request: IncomingMessage): Identity | null => {
  const token = getSessionToken(request);
  const digest = token ? sessionDigest(token) : undefined;
  const session = digest ? sessions.get(digest) : undefined;
  if (!session || session.expiresAt <= Date.now()) {
    if (digest) sessions.delete(digest);
    return null;
  }
  const account = getAccountById(session.accountId);
  if (!account) return null;
  return { session, account };
};

export const createSession = (account: Account): { token: string; session: Session } => {
  const token = randomBytes(32).toString('hex');
  const now = Date.now();
  const session: Session = {
    id: randomUUID(),
    accountId: account.id,
    issuedAt: now,
    expiresAt: now + SESSION_TTL_MS,
    lastReAuthAt: now,
  };
  sessions.set(sessionDigest(token), session);
  return { token, session };
};

export const dropSession = (request: IncomingMessage): void => {
  const token = getSessionToken(request);
  if (token) sessions.delete(sessionDigest(token));
};

/** Обновляет момент повторной аутентификации открытого окна чувствительных операций. */
export const refreshReAuth = (request: IncomingMessage, session: Session): void => {
  const token = getSessionToken(request);
  if (!token) return;
  sessions.set(sessionDigest(token), { ...session, lastReAuthAt: Date.now() });
};

const secureCookieAttribute = process.env.NODE_ENV === 'production' ? '; Secure' : '';

export const sessionCookieHeader = (token: string): string =>
  `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${SESSION_TTL_MS / 1000}${secureCookieAttribute}`;

export const clearedSessionCookieHeader = (): string =>
  `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0${secureCookieAttribute}`;
