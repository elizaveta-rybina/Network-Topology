import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin, ViteDevServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { authorize, getAccessibleSegmentIds } from '../src/access/accessControl';
import { getAccountById, getAccountByLogin } from '../src/access/directory';
import { accounts, getSegmentOfNode } from '../src/mocks/accessData';
import type { Account, AuditAction, AuditEvent, Operation, Session } from '../src/types/access';
import type { ApiConnection, ApiNode, TopologyResponse } from '../src/types/topology';
import { appendAuditEvent, pseudonymizeActorId, readAuditEvents, type AuditWrite } from './auditLog';
import { decryptString, encryptString, getCurrentKeyId, isEncryptedEnvelope } from './crypto';
import { verifyAccountPassword } from './credentials';

const storagePath = resolve(process.cwd(), 'data/topology.json');
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVE_IMPORT_VALIDATORS = 2;
const MAX_STAGED_IMPORTS = 20;
const STAGING_TTL_MS = 10 * 60 * 1000;

const sessions = new Map<string, Session>();
const sessionDigest = (token: string): string => createHash('sha256').update(token).digest('hex');
const secureCookieAttribute = process.env.NODE_ENV === 'production' ? '; Secure' : '';
let activeImportValidators = 0;
const requestBodySizes = new WeakMap<IncomingMessage, number>();
const stagedImports = new Map<string, {
  ownerSessionId: string;
  expiresAt: number;
  validatedSha256: string;
  topology: TopologyResponse;
}>();

const send = (response: ServerResponse, status: number, body: unknown, audit?: AuditWrite) => {
  const serialized = JSON.stringify(body);
  if (audit) {
    appendAuditEvent({
      ...audit,
      volume: { ...audit.volume, responseBytes: Buffer.byteLength(serialized) },
    });
  }
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.end(serialized);
};

const readBody = async (request: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.byteLength;
    requestBodySizes.set(request, size);
    if (size > maxBytes) throw Object.assign(new Error('Размер запроса превышает лимит'), { status: 413 });
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw Object.assign(new Error('Некорректный JSON'), { status: 400 });
  }
};

const writeEncryptedTopology = (topology: TopologyResponse): void => {
  const directory = dirname(storagePath);
  const temporaryPath = `${storagePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const encrypted = encryptString(JSON.stringify(topology, null, 2), 'topology');
    writeFileSync(temporaryPath, `${JSON.stringify(encrypted)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(temporaryPath, storagePath);
    chmodSync(storagePath, 0o600);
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

const load = (seed: TopologyResponse): TopologyResponse => {
  if (!existsSync(storagePath)) {
    try {
      writeEncryptedTopology(seed);
    } catch (cause) {
      throw Object.assign(new Error('Не удалось инициализировать хранилище топологии'), {
        status: 503,
        auditAction: 'storage.write_failed' as const,
        auditReason: 'TOPOLOGY_INITIALIZE_FAILED',
        cause,
      });
    }
    return structuredClone(seed);
  }
  try {
    const stored = JSON.parse(readFileSync(storagePath, 'utf8')) as unknown;
    if (isEncryptedEnvelope(stored)) {
      const { plaintext, keyId } = decryptString(stored, 'topology');
      const topology = JSON.parse(plaintext) as TopologyResponse;
      if (keyId !== getCurrentKeyId()) {
        writeEncryptedTopology(topology);
        appendAuditEvent({
          requestId: randomUUID(),
          actorId: null,
          orgId: null,
          segmentIds: [],
          action: 'security.key_rotated',
          result: 'allowed',
          reasonCode: 'TOPOLOGY_REENCRYPTED',
        });
      }
      return topology;
    }

    const topology = stored as TopologyResponse;
    writeEncryptedTopology(topology);
    appendAuditEvent({
      requestId: randomUUID(),
      actorId: null,
      orgId: null,
      segmentIds: [],
      action: 'security.storage_migrated',
      result: 'allowed',
      reasonCode: 'TOPOLOGY_ENCRYPTED',
    });
    return topology;
  } catch (cause) {
    throw Object.assign(new Error('Не удалось прочитать хранилище топологии'), {
      status: 503,
      auditAction: 'storage.read_failed' as const,
      auditReason: 'TOPOLOGY_READ_FAILED',
      cause,
    });
  }
};

const save = (topology: TopologyResponse) => {
  try {
    writeEncryptedTopology(topology);
  } catch (cause) {
    throw Object.assign(new Error('Не удалось сохранить хранилище топологии'), {
      status: 503,
      auditAction: 'storage.write_failed' as const,
      auditReason: 'TOPOLOGY_WRITE_FAILED',
      cause,
    });
  }
};

const isNode = (value: unknown): value is ApiNode =>
  typeof value === 'object' && value !== null &&
  typeof (value as ApiNode).id === 'string' &&
  typeof (value as ApiNode).label === 'string' &&
  typeof (value as ApiNode).type === 'string' &&
  ['ok', 'warning', 'error'].includes((value as ApiNode).state) &&
  ((value as ApiNode).parent === undefined || typeof (value as ApiNode).parent === 'string') &&
  ((value as ApiNode).segmentId === undefined || typeof (value as ApiNode).segmentId === 'string');

const isConnection = (value: unknown): value is ApiConnection =>
  typeof value === 'object' && value !== null &&
  typeof (value as ApiConnection).id === 'string' &&
  typeof (value as ApiConnection).source === 'string' &&
  typeof (value as ApiConnection).target === 'string' &&
  typeof (value as ApiConnection).type === 'string';

const createsParentCycle = (
  topology: TopologyResponse,
  nodeId: string,
  parentId: string | undefined,
): boolean => {
  const nodesById = new Map(topology.nodes.map((node) => [node.id, node]));
  const seen = new Set([nodeId]);
  let current = parentId;
  while (current) {
    if (seen.has(current)) return true;
    seen.add(current);
    current = nodesById.get(current)?.parent;
  }
  return false;
};

const validateImportInProcess = (content: string): Promise<TopologyResponse> => new Promise((resolveImport, reject) => {
  if (activeImportValidators >= MAX_ACTIVE_IMPORT_VALIDATORS) {
    reject(Object.assign(new Error('Все процессы проверки импорта заняты, повторите позже'), { status: 429 }));
    return;
  }
  const validator = fork(fileURLToPath(new URL('./importValidator.mjs', import.meta.url)), [], {
    execArgv: ['--max-old-space-size=64', '--stack-size=2048'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  activeImportValidators++;
  let settled = false;
  const finish = (complete: () => void) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    activeImportValidators--;
    validator.kill();
    complete();
  };
  const timeout = setTimeout(() => {
    finish(() => reject(Object.assign(new Error('Превышено время проверки импорта'), { status: 400 })));
  }, 10_000);

  validator.once('message', (result: { topology?: TopologyResponse; error?: string }) => {
    if (result.topology) {
      const { topology } = result;
      finish(() => resolveImport(topology));
    } else {
      finish(() => reject(Object.assign(new Error(result.error ?? 'Проверка импорта не выполнена'), { status: 400 })));
    }
  });
  validator.once('error', (error) => finish(() => reject(error)));
  validator.once('exit', (code) => {
    if (!settled) finish(() => reject(Object.assign(
      new Error(`Изолированный процесс проверки импорта завершился с кодом ${code}`), { status: 400 },
    )));
  });
  validator.send({ content }, (error) => {
    if (error) finish(() => reject(error));
  });
});

const getSession = (request: IncomingMessage): { session: Session; account: Account } | null => {
  const cookie = request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith('topology_session='));
  const token = cookie?.slice('topology_session='.length);
  const session = token
    ? sessions.get(sessionDigest(token))
    : undefined;
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(sessionDigest(token));
    return null;
  }
  const account = getAccountById(session.accountId);
  if (!account) return null;
  return { session, account };
};

const requireOperation = (
  request: IncomingMessage,
  operation: Operation,
  deny: (status: number, body: unknown, account: Account | null, reasonCode: string) => void,
) => {
  const identity = getSession(request);
  if (!identity) {
    deny(401, { message: 'Требуется вход в систему' }, null, 'AUTH_REQUIRED');
    return null;
  }
  const decision = authorize(identity.session, identity.account, operation);
  if (!decision.allowed) {
    deny(403, { message: decision.reason ?? 'Доступ запрещён' }, identity.account, 'ROLE_DENIED');
    return null;
  }
  return identity;
};

const sliceBySegments = (topology: TopologyResponse, segmentIds: string[]): TopologyResponse => {
  const allowed = new Set(segmentIds);
  const nodesById = new Map(topology.nodes.map((node) => [node.id, node]));
  const visible = new Set<string>();
  for (const node of topology.nodes) {
    const segmentId = node.segmentId ?? getSegmentOfNode(node.id);
    if (!segmentId || !allowed.has(segmentId)) continue;
    let current: string | undefined = node.id;
    const ancestorIds = new Set<string>();
    while (current && nodesById.has(current)) {
      if (ancestorIds.has(current)) break;
      ancestorIds.add(current);
      const currentNode: ApiNode = nodesById.get(current)!;
      const currentSegment = currentNode.segmentId ?? getSegmentOfNode(currentNode.id);
      if (currentSegment && !allowed.has(currentSegment)) break;
      visible.add(current);
      current = currentNode.parent;
    }
  }
  return {
    nodes: topology.nodes
      .filter((node) => visible.has(node.id))
      .map((node) => node.parent && !visible.has(node.parent) ? { ...node, parent: undefined } : node),
    connections: topology.connections.filter((edge) => visible.has(edge.source) && visible.has(edge.target)),
  };
};

const isSuspiciousText = (value: string): boolean =>
  /<\s*(script|iframe)\b|javascript\s*:|\bon[a-z]{2,}\s*=/i.test(value);

const isAuditVisibleTo = (account: Account, event: AuditEvent): boolean => {
  if (event.orgId !== account.orgId) return false;
  if (account.role === 'security_auditor') return true;
  if (account.role === 'network_analyst') {
    return event.actorId === pseudonymizeActorId(account.id) &&
      (event.action.startsWith('topology.') || event.action === 'access.denied');
  }
  if (account.role === 'org_admin') {
    return event.action.startsWith('authentication.') ||
      event.action.startsWith('admin.') ||
      event.action === 'access.denied';
  }
  return false;
};

const searchableAuditText = (event: AuditEvent): string =>
  [event.actorId, event.orgId, ...event.segmentIds, event.action, event.result, event.reasonCode]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

const CLIENT_AUDIT_ACTIONS: Partial<Record<AuditAction, Operation>> = {
  'admin.user_created': 'users:create',
  'admin.role_changed': 'users:assign_rights',
  'admin.rights_assigned': 'users:assign_rights',
  'admin.rights_revoked': 'users:assign_rights',
};

const OPERATIONS = new Set<Operation>([
  'topology:read', 'topology:filter', 'topology:export', 'topology:write',
  'users:read', 'users:create', 'users:assign_rights', 'users:revoke',
  'projects:read', 'projects:create', 'audit:read', 'audit:search', 'audit:export',
]);

export const topologyApiPlugin = (seed: TopologyResponse): Plugin => ({
  name: 'topology-persistence-api',
  configureServer(server: ViteDevServer) {
    readAuditEvents();
    load(seed);
    appendAuditEvent({
      requestId: randomUUID(),
      actorId: null,
      orgId: null,
      segmentIds: [],
      action: 'security.key_accessed',
      result: 'allowed',
      reasonCode: 'SERVER_STARTUP',
    });
    server.middlewares.use('/api', async (request, response, next) => {
      if (!request.url) return next();
      const url = new URL(request.url, 'http://localhost');
      const requestId = randomUUID();
      const startedAt = Date.now();
      response.setHeader('X-Request-Id', requestId);
      const auditFor = (
        action: AuditAction,
        result: AuditEvent['result'],
        reasonCode: string,
        account: Account | null = null,
        volume?: AuditEvent['volume'],
      ): AuditWrite => ({
        requestId,
        actorId: account?.id ?? null,
        orgId: account?.orgId ?? null,
        segmentIds: account ? getAccessibleSegmentIds(account) : [],
        action,
        result,
        reasonCode,
        volume: { requestBytes: requestBodySizes.get(request) ?? 0, ...volume },
        durationMs: Date.now() - startedAt,
      });
      const sendAudited = (
        status: number,
        body: unknown,
        action: AuditAction,
        result: AuditEvent['result'],
        reasonCode: string,
        account: Account | null = null,
        volume?: AuditEvent['volume'],
      ) => send(response, status, body, auditFor(action, result, reasonCode, account, volume));
      const deny = (status: number, body: unknown, account: Account | null, reasonCode: string) =>
        sendAudited(status, body, 'access.denied', 'denied', reasonCode, account);
      try {
        if (request.method === 'POST' && url.pathname === '/session') {
          const body = await readBody(request);
          if (typeof body !== 'object' || body === null ||
              typeof (body as { login?: unknown }).login !== 'string' ||
              typeof (body as { password?: unknown }).password !== 'string') {
            return sendAudited(400, { message: 'Некорректные данные входа' }, 'authentication.failed', 'denied', 'INVALID_LOGIN_REQUEST');
          }
          const account = getAccountByLogin((body as { login: string }).login.trim());
          if (!account || !await verifyAccountPassword(
            account,
            (body as { password: string }).password,
            accounts,
          )) {
            return sendAudited(401, { message: 'Неверный логин или пароль' }, 'authentication.failed', 'denied', 'INVALID_CREDENTIALS', account ?? null);
          }
          const token = randomBytes(32).toString('hex');
          const now = Date.now();
          sessions.set(sessionDigest(token), {
            id: randomUUID(),
            accountId: account.id,
            issuedAt: now,
            expiresAt: now + SESSION_TTL_MS,
            lastReAuthAt: now,
          });
          response.setHeader(
            'Set-Cookie',
            `topology_session=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=1800${secureCookieAttribute}`,
          );
          return sendAudited(200, { accountId: account.id }, 'authentication.login', 'allowed', 'OK', account);
        }

        if (request.method === 'POST' && url.pathname === '/session/logout') {
          const identity = getSession(request);
          const token = request.headers.cookie?.split(';').map((part) => part.trim())
            .find((part) => part.startsWith('topology_session='))?.slice('topology_session='.length);
          if (token) sessions.delete(sessionDigest(token));
          response.setHeader(
            'Set-Cookie',
            `topology_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0${secureCookieAttribute}`,
          );
          return sendAudited(
            200,
            { ok: true },
            'authentication.logout',
            identity ? 'allowed' : 'failed',
            identity ? 'OK' : 'SESSION_NOT_FOUND',
            identity?.account ?? null,
          );
        }

        if (request.method === 'POST' && url.pathname === '/session/reauth') {
          const identity = getSession(request);
          if (!identity) return deny(401, { message: 'Требуется активная сессия' }, null, 'AUTH_REQUIRED');
          const body = await readBody(request);
          const password = typeof body === 'object' && body !== null
            ? (body as { password?: unknown }).password
            : undefined;
          if (typeof password !== 'string' || !await verifyAccountPassword(
            identity.account,
            password,
            accounts,
          )) {
            return sendAudited(
              401,
              { message: 'Неверный пароль' },
              'authentication.failed',
              'denied',
              'INVALID_REAUTH_CREDENTIALS',
              identity.account,
            );
          }
          const token = request.headers.cookie?.split(';').map((part) => part.trim())
            .find((part) => part.startsWith('topology_session='))?.slice('topology_session='.length);
          if (token) sessions.set(sessionDigest(token), { ...identity.session, lastReAuthAt: Date.now() });
          return sendAudited(200, { ok: true }, 'authentication.reauthenticated', 'allowed', 'OK', identity.account);
        }

        if (request.method === 'GET' && url.pathname === '/audit') {
          const identity = requireOperation(request, 'audit:read', deny);
          if (!identity) return;
          const visibleEvents = readAuditEvents().filter((event) => isAuditVisibleTo(identity.account, event));
          const events = visibleEvents.slice(-1_000).reverse();
          return sendAudited(
            200,
            events,
            'audit.read',
            'allowed',
            'OK',
            identity.account,
            { events: events.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/audit/search') {
          const identity = requireOperation(request, 'audit:search', deny);
          if (!identity) return;
          const body = await readBody(request);
          const query = typeof body === 'object' && body !== null
            ? (body as { query?: unknown }).query
            : undefined;
          if (typeof query !== 'string' || query.length > 120 || isSuspiciousText(query)) {
            const suspicious = typeof query === 'string' && isSuspiciousText(query);
            if (suspicious) {
              console.warn(JSON.stringify({ requestId, action: 'security.xss_suspected', reasonCode: 'XSS_PATTERN' }));
            }
            return sendAudited(
              400,
              { message: 'Запрос аудита некорректен или отклонён фильтром безопасности' },
              suspicious ? 'security.xss_suspected' : 'audit.search',
              'denied',
              suspicious ? 'XSS_PATTERN' : 'AUDIT_QUERY_LIMIT',
              identity.account,
            );
          }
          const visibleEvents = readAuditEvents().filter((event) => isAuditVisibleTo(identity.account, event));
          const normalized = query.trim().toLowerCase();
          const events = visibleEvents
            .filter((event) => searchableAuditText(event).includes(normalized))
            .slice(-1_000)
            .reverse();
          return sendAudited(
            200,
            events,
            'audit.search',
            'allowed',
            'OK',
            identity.account,
            { events: events.length },
          );
        }

        if (request.method === 'GET' && url.pathname === '/audit/export') {
          const identity = requireOperation(request, 'audit:export', deny);
          if (!identity) return;
          const visibleEvents = readAuditEvents().filter((event) => isAuditVisibleTo(identity.account, event));
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          const content = JSON.stringify(visibleEvents, null, 2);
          return sendAudited(
            200,
            { fileName: `audit-log-${stamp}.json`, content },
            'audit.export',
            'allowed',
            'OK',
            identity.account,
            { events: visibleEvents.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/audit/client-event') {
          const identity = getSession(request);
          if (!identity) return deny(401, { message: 'Требуется вход в систему' }, null, 'AUTH_REQUIRED');
          const body = await readBody(request);
          const action = typeof body === 'object' && body !== null
            ? (body as { action?: unknown }).action
            : undefined;
          if (typeof action !== 'string' || ![
            'admin.user_created',
            'admin.role_changed',
            'admin.rights_assigned',
            'admin.rights_revoked',
          ].includes(action)) {
            return sendAudited(400, { message: 'Недопустимый тип клиентского события' }, 'api.request_failed', 'denied', 'CLIENT_EVENT_INVALID', identity.account);
          }
          const operation = CLIENT_AUDIT_ACTIONS[action as AuditAction];
          if (operation) {
            const decision = authorize(identity.session, identity.account, operation);
            if (!decision.allowed) {
              return deny(403, { message: decision.reason ?? 'Доступ запрещён' }, identity.account, 'ROLE_DENIED');
            }
          }
          return sendAudited(
            200,
            { ok: true },
            action as AuditAction,
            'allowed',
            'CLIENT_REPORTED',
            identity.account,
          );
        }

        if (request.method === 'POST' && url.pathname === '/audit/denied') {
          const body = await readBody(request);
          const operation = typeof body === 'object' && body !== null
            ? (body as { operation?: unknown }).operation
            : undefined;
          if (typeof operation !== 'string' || !OPERATIONS.has(operation as Operation)) {
            return sendAudited(400, { message: 'Недопустимая операция' }, 'api.request_failed', 'denied', 'OPERATION_INVALID');
          }
          const identity = getSession(request);
          if (!identity) {
            return sendAudited(200, { ok: true }, 'access.denied', 'denied', 'AUTH_REQUIRED');
          }
          const decision = authorize(identity.session, identity.account, operation as Operation);
          if (decision.allowed) {
            return sendAudited(409, { message: 'Операция не запрещена серверной политикой' }, 'api.request_failed', 'failed', 'CLIENT_DENIAL_MISMATCH', identity.account);
          }
          return sendAudited(200, { ok: true }, 'access.denied', 'denied', 'ROLE_DENIED', identity.account);
        }

        if (request.method === 'GET' && url.pathname === '/topology') {
          const identity = requireOperation(request, 'topology:read', deny);
          if (!identity) return;
          const topology = load(seed);
          const visible = sliceBySegments(topology, getAccessibleSegmentIds(identity.account));
          return sendAudited(
            200,
            visible,
            'topology.read',
            'allowed',
            'OK',
            identity.account,
            { nodes: visible.nodes.length, connections: visible.connections.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/topology/search') {
          const identity = requireOperation(request, 'topology:read', deny);
          if (!identity) return;
          const body = await readBody(request);
          const query = typeof body === 'object' && body !== null
            ? (body as { query?: unknown }).query
            : undefined;
          if (typeof query !== 'string' || query.length > 200) {
            return sendAudited(
              400,
              { message: 'Поисковый запрос некорректен или превышает лимит' },
              'topology.search',
              'denied',
              'SEARCH_TERM_INVALID',
              identity.account,
            );
          }
          if (isSuspiciousText(query)) {
            console.warn(JSON.stringify({ requestId, action: 'security.xss_suspected', reasonCode: 'XSS_PATTERN' }));
            return sendAudited(
              400,
              { message: 'Запрос отклонён фильтром безопасности' },
              'security.xss_suspected',
              'denied',
              'XSS_PATTERN',
              identity.account,
            );
          }
          const scoped = sliceBySegments(load(seed), getAccessibleSegmentIds(identity.account));
          const normalized = query.trim().toLowerCase();
          const matchingNodes = scoped.nodes.filter((node) =>
            !normalized || [
              node.id, node.label, node.type,
              node.problem?.title ?? '', node.problem?.description ?? '', node.problem?.source ?? '',
            ].some((value) => value.toLowerCase().includes(normalized)),
          );
          const matchedIds = new Set(matchingNodes.map((node) => node.id));
          const matchedConnections = scoped.connections.filter((edge) =>
            matchedIds.has(edge.source) && matchedIds.has(edge.target),
          ).length;
          return sendAudited(
            200,
            { matchedNodes: matchingNodes.length, matchedConnections },
            'topology.search',
            'allowed',
            'OK',
            identity.account,
            { nodes: matchingNodes.length, connections: matchedConnections },
          );
        }

        if (request.method === 'POST' && url.pathname === '/topology/export') {
          const identity = requireOperation(request, 'topology:export', deny);
          if (!identity) return;
          const visible = sliceBySegments(load(seed), getAccessibleSegmentIds(identity.account));
          const nodeCount = visible.nodes.filter((node) => !node.parent).length;
          const decision = authorize(identity.session, identity.account, 'topology:export', { exportNodeCount: nodeCount });
          if (!decision.allowed) {
            return sendAudited(
              403,
              { message: decision.reason ?? 'Экспорт запрещён политикой организации' },
              'access.denied',
              'denied',
              'EXPORT_POLICY_DENIED',
              identity.account,
              { nodes: nodeCount, connections: visible.connections.length },
            );
          }
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          const exportContent = JSON.stringify(visible, null, 2);
          return sendAudited(
            200,
            { fileName: `topology-${stamp}.json`, content: exportContent },
            'topology.export',
            'allowed',
            'OK',
            identity.account,
            { nodes: visible.nodes.length, connections: visible.connections.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/topology/imports') {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          for (const [id, staged] of stagedImports) {
            if (staged.expiresAt <= Date.now()) stagedImports.delete(id);
          }
          if (stagedImports.size >= MAX_STAGED_IMPORTS) {
            return sendAudited(429, { message: 'Временная область импорта заполнена, повторите позже' }, 'import.limit_exceeded', 'denied', 'STAGING_CAPACITY', identity.account);
          }
          if ([...stagedImports.values()].filter((item) => item.ownerSessionId === identity.session.id).length >= 3) {
            return sendAudited(429, { message: 'Достигнут лимит одновременно подготовленных импортов' }, 'import.limit_exceeded', 'denied', 'SESSION_STAGING_LIMIT', identity.account);
          }
          const content = await readBody(request, MAX_IMPORT_BYTES);
          if (typeof content !== 'string') {
            return sendAudited(400, { message: 'Ожидался JSON-файл топологии' }, 'import.validation_failed', 'denied', 'IMPORT_BODY_INVALID', identity.account);
          }
          if (isSuspiciousText(content)) {
            console.warn(JSON.stringify({ requestId, action: 'security.xss_suspected', reasonCode: 'XSS_PATTERN' }));
            return sendAudited(400, { message: 'Импорт отклонён фильтром безопасности' }, 'security.xss_suspected', 'denied', 'XSS_PATTERN', identity.account);
          }
          const imported = await validateImportInProcess(content);
          const sourceSha256 = createHash('sha256').update(content, 'utf8').digest('hex');
          const validatedSha256 = createHash('sha256')
            .update(JSON.stringify(imported), 'utf8')
            .digest('hex');
          const current = load(seed);
          const visibleIds = new Set(sliceBySegments(current, getAccessibleSegmentIds(identity.account)).nodes.map((node) => node.id));
          const permitted = new Set(getAccessibleSegmentIds(identity.account));
          for (const node of imported.nodes) {
            const segmentId = node.segmentId ?? getSegmentOfNode(node.id);
            if (segmentId && !permitted.has(segmentId)) {
              return sendAudited(403, { message: 'Импорт содержит узлы вне назначенных сегментов' }, 'import.validation_failed', 'denied', 'OUT_OF_SCOPE_SEGMENT', identity.account);
            }
            if (!segmentId && !visibleIds.has(node.id)) {
              return sendAudited(400, { message: 'Для новых узлов требуется указать segmentId' }, 'import.validation_failed', 'denied', 'SEGMENT_ID_REQUIRED', identity.account);
            }
          }
          const importId = randomUUID();
          stagedImports.set(importId, {
            ownerSessionId: identity.session.id,
            expiresAt: Date.now() + STAGING_TTL_MS,
            validatedSha256,
            topology: imported,
          });
          return sendAudited(
            201,
            {
              importId,
              nodeCount: imported.nodes.length,
              connectionCount: imported.connections.length,
              expiresInSeconds: STAGING_TTL_MS / 1000,
              sha256: sourceSha256,
            },
            'import.staged',
            'allowed',
            'VALIDATED',
            identity.account,
            { nodes: imported.nodes.length, connections: imported.connections.length },
          );
        }

        const confirmMatch = url.pathname.match(/^\/topology\/imports\/([^/]+)\/confirm$/);
        if (request.method === 'POST' && confirmMatch) {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const importId = decodeURIComponent(confirmMatch[1]);
          const staged = stagedImports.get(importId);
          if (!staged) {
            return sendAudited(404, { message: 'Подготовленный импорт не найден' }, 'import.validation_failed', 'denied', 'STAGING_NOT_FOUND', identity.account);
          }
          if (staged.expiresAt <= Date.now()) {
            stagedImports.delete(importId);
            return sendAudited(404, { message: 'Срок действия подготовленного импорта истёк' }, 'import.validation_failed', 'denied', 'STAGING_EXPIRED', identity.account);
          }
          if (staged.ownerSessionId !== identity.session.id) {
            return sendAudited(403, { message: 'Подготовленный импорт принадлежит другой сессии' }, 'access.denied', 'denied', 'STAGING_OWNER_MISMATCH', identity.account);
          }
          const validatedSha256 = createHash('sha256')
            .update(JSON.stringify(staged.topology), 'utf8')
            .digest('hex');
          if (validatedSha256 !== staged.validatedSha256) {
            stagedImports.delete(importId);
            return sendAudited(409, { message: 'Проверка целостности подготовленного импорта не пройдена' }, 'import.validation_failed', 'denied', 'STAGING_INTEGRITY_MISMATCH', identity.account);
          }
          const current = load(seed);
          const visible = sliceBySegments(current, getAccessibleSegmentIds(identity.account));
          const visibleIds = new Set(visible.nodes.map((node) => node.id));
          const preservedNodes = current.nodes.filter((node) => !visibleIds.has(node.id));
          const preservedConnections = current.connections.filter((edge) =>
            !visibleIds.has(edge.source) || !visibleIds.has(edge.target));
          const mergedNodes = new Map(preservedNodes.map((node) => [node.id, node]));
          staged.topology.nodes.forEach((node) => mergedNodes.set(node.id, node));
          save({
            nodes: [...mergedNodes.values()],
            connections: [...preservedConnections, ...staged.topology.connections],
          });
          stagedImports.delete(importId);
          return sendAudited(
            200,
            { nodeCount: staged.topology.nodes.length, connectionCount: staged.topology.connections.length },
            'import.published',
            'allowed',
            'CONFIRMED',
            identity.account,
            { nodes: staged.topology.nodes.length, connections: staged.topology.connections.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/topology/nodes') {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const topology = load(seed);
          const node = await readBody(request);
          const segmentId = isNode(node) ? node.segmentId ?? getSegmentOfNode(node.id) : undefined;
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((item) => item.id));
          if (!isNode(node) || topology.nodes.some((item) => item.id === node.id) ||
              !segmentId || !getAccessibleSegmentIds(identity.account).includes(segmentId) ||
              (node.parent && !visibleIds.has(node.parent)) ||
              (isNode(node) && createsParentCycle(topology, node.id, node.parent))) {
            return sendAudited(400, { message: 'Некорректный узел, сегмент или такой ID уже существует' }, 'topology.write', 'denied', 'NODE_VALIDATION_FAILED', identity.account);
          }
          topology.nodes.push(node);
          save(topology);
          return sendAudited(201, node, 'topology.write', 'allowed', 'NODE_CREATED', identity.account, { nodes: 1 });
        }

        const nodeMatch = url.pathname.match(/^\/topology\/nodes\/([^/]+)$/);
        if (request.method === 'PATCH' && nodeMatch) {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const topology = load(seed);
          const node = topology.nodes.find((item) => item.id === decodeURIComponent(nodeMatch[1]));
          const patch = await readBody(request);
          const segmentId = node && (node.segmentId ?? getSegmentOfNode(node.id));
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((item) => item.id));
          if (!node || !segmentId || !getAccessibleSegmentIds(identity.account).includes(segmentId) ||
              typeof patch !== 'object' || patch === null ||
              Object.keys(patch).some((key) => !['label', 'type', 'state', 'parent', 'problem', 'segmentId'].includes(key))) {
            return sendAudited(400, { message: 'Узел недоступен или изменения некорректны' }, 'topology.write', 'denied', 'NODE_UPDATE_REJECTED', identity.account);
          }
          Object.assign(node, patch);
          const updatedSegmentId = node.segmentId ?? getSegmentOfNode(node.id);
          if (!isNode(node) || !updatedSegmentId ||
              !getAccessibleSegmentIds(identity.account).includes(updatedSegmentId) ||
              (node.parent && !visibleIds.has(node.parent)) ||
              createsParentCycle(topology, node.id, node.parent)) {
            return sendAudited(400, { message: 'Некорректные данные узла или сегмента' }, 'topology.write', 'denied', 'NODE_UPDATE_REJECTED', identity.account);
          }
          save(topology);
          return sendAudited(200, node, 'topology.write', 'allowed', 'NODE_UPDATED', identity.account, { nodes: 1 });
        }

        if (request.method === 'POST' && url.pathname === '/topology/connections') {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const topology = load(seed);
          const connection = await readBody(request);
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((node) => node.id));
          if (!isConnection(connection) ||
              topology.connections.some((item) => item.id === connection.id) ||
              !visibleIds.has(connection.source) || !visibleIds.has(connection.target)) {
            return sendAudited(400, { message: 'Некорректная связь, узлы недоступны или ID уже существует' }, 'topology.write', 'denied', 'CONNECTION_VALIDATION_FAILED', identity.account);
          }
          topology.connections.push(connection);
          save(topology);
          return sendAudited(201, connection, 'topology.write', 'allowed', 'CONNECTION_CREATED', identity.account, { connections: 1 });
        }

        return next();
      } catch (error) {
        const details = typeof error === 'object' && error !== null
          ? error as { status?: unknown; auditAction?: unknown; auditReason?: unknown; auditWriteFailed?: unknown }
          : {};
        if (details.auditWriteFailed) {
          console.error(JSON.stringify({ requestId, reasonCode: 'AUDIT_APPEND_FAILED' }));
          return send(response, 503, { message: 'Журнал аудита недоступен, операция не завершена' });
        }
        const status = typeof details.status === 'number' ? details.status : 500;
        const account = getSession(request)?.account ?? null;
        let action: AuditAction = 'api.request_failed';
        let result: AuditEvent['result'] = 'failed';
        let reasonCode = typeof details.auditReason === 'string' ? details.auditReason : 'INTERNAL_ERROR';
        if (typeof details.auditAction === 'string') {
          action = details.auditAction as AuditAction;
          reasonCode = typeof details.auditReason === 'string' ? details.auditReason : 'STORAGE_FAILURE';
        } else if (url.pathname === '/session' || url.pathname === '/session/reauth') {
          action = 'authentication.failed';
          result = 'denied';
          reasonCode = status === 401 ? 'INVALID_CREDENTIALS' : 'INVALID_LOGIN_REQUEST';
        } else if (url.pathname.startsWith('/topology/imports')) {
          action = status === 413 || status === 429 ? 'import.limit_exceeded' : 'import.validation_failed';
          result = 'denied';
          reasonCode = status === 413 ? 'IMPORT_SIZE_LIMIT'
            : status === 429 ? 'IMPORT_RESOURCE_LIMIT'
              : 'IMPORT_VALIDATION_FAILED';
        } else if (url.pathname.startsWith('/audit')) {
          action = 'audit.read_failed';
          reasonCode = 'AUDIT_READ_FAILED';
        }
        const message = status < 500 && error instanceof Error
          ? error.message
          : 'Внутренняя ошибка сервера';
        try {
          return sendAudited(status, { message }, action, result, reasonCode, account);
        } catch {
          console.error(JSON.stringify({ requestId, reasonCode: 'AUDIT_APPEND_FAILED' }));
          return send(response, 503, { message: 'Журнал аудита недоступен, операция не завершена' });
        }
      }
    });
  },
});
