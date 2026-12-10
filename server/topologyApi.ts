import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin, ViteDevServer } from 'vite';
import { authorize, getAccessibleSegmentIds } from '../src/access/accessControl';
import { getAccountByLogin } from '../src/access/directory';
import { accounts, getSegmentOfNode } from '../src/mocks/accessData';
import type { Account, AuditAction, AuditEvent, Operation } from '../src/types/access';
import type { TopologyResponse } from '../src/types/topology';
import { appendAuditEvent, appendSystemAuditEvent, readAuditEvents, type AuditWrite } from './auditLog';
import { searchableAuditText, visibleAuditEventsFor } from './auditQuery';
import { apiError, describeApiError } from './apiErrors';
import { verifyAccountPassword } from './credentials';
import { getRequestSize, isSuspiciousText, readBody } from './http';
import {
  MAX_IMPORT_BYTES,
  STAGING_TTL_MS,
  addStagedImport,
  claimStagedImport,
  getStagingLimitError,
  pruneExpiredStagedImports,
  sha256Hex,
  validateImportInProcess,
} from './importStaging';
import { loadTopology, saveTopology } from './topologyStore';
import { getOperationLimits } from './operationLimits';
import { ConcurrencyGate, RateLimiter, withTimeout } from './resilience';
import {
  clearedSessionCookieHeader,
  createSession,
  dropSession,
  getIdentity,
  refreshReAuth,
  sessionCookieHeader,
  type Identity,
} from './sessionStore';
import { createsParentCycle, isConnection, isNode, sliceBySegments } from './topologyRules';

/**
 * Маршруты API dev-сервера. Каждый ответ проходит через `sendAudited`:
 * событие аудита записывается до отправки, поэтому результат запроса всегда
 * отражён в журнале; отказы доступа и ошибки — тоже. Бизнес-логика хранения,
 * сессий и аудита живёт в соседних модулях.
 *
 * Отказоустойчивость (раздел 5): запросы проходят через ограничитель
 * параллельных задач с ограниченной очередью (перегрузка отсекается
 * мгновенным отказом, без частичного ответа), обработка ограничена общим
 * дедлайном, дорогая проверка паролей — отдельным ограничителем.
 */

/** Общий дедлайн обработки запроса: зависшая задача не удерживает ресурсы. */
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Ограничитель частоты запросов: мгновенный всплеск отсекается без
 * очереди и без аудита каждого отброшенного запроса — иначе поток
 * отказов сам переполнял бы журнал (flood-защита журнала, раздел 5).
 */
const apiRateLimiter = new RateLimiter({ capacity: 30, refillPerSecond: 30 });

/** Ограничитель всех запросов API: параллельная обработка + очередь. */
const apiGate = new ConcurrencyGate({
  name: 'api',
  maxConcurrent: 16,
  maxQueue: 32,
  reasonCode: 'API_OVERLOADED',
  message: 'API перегружен, повторите запрос позже',
});

/**
 * Ограничитель попыток входа: Argon2id — дорогая операция, одновременные
 * проверки пароля не должны исчерпать память и CPU сервера.
 */
const loginGate = new ConcurrencyGate({
  name: 'login',
  maxConcurrent: 2,
  maxQueue: 8,
  reasonCode: 'LOGIN_BUSY',
  message: 'Слишком много одновременных попыток входа, повторите позже',
});

const send = (response: ServerResponse, status: number, body: unknown, audit?: AuditWrite) => {
  // Дедлайн или повторная отправка: ответ уже ушёл — второй не нужен.
  if (response.writableEnded) return;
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

/** Клиентские события аудита и серверные операции, которые их подтверждают. */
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

const requireOperation = (
  request: IncomingMessage,
  operation: Operation,
  deny: (status: number, body: unknown, account: Account | null, reasonCode: string) => void,
): Identity | null => {
  const identity = getIdentity(request);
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

/**
 * Проверка пароля под ограничителем: Argon2id дорог, одновременные
 * проверки пароля лимитированы отдельно от остальных запросов.
 */
const verifyPassword = (account: Account, password: string): Promise<boolean> =>
  loginGate.run(() => verifyAccountPassword(account, password, accounts));

const auditUnavailableResponse = (response: ServerResponse, message: string): void => {
  send(response, 503, { message });
};

export const topologyApiPlugin = (seed: TopologyResponse): Plugin => ({
  name: 'topology-persistence-api',
  configureServer(server: ViteDevServer) {
    // При старте журнал и хранилище приводятся к текущей схеме шифрования.
    readAuditEvents();
    loadTopology(seed);
    appendSystemAuditEvent('security.key_accessed', 'SERVER_STARTUP');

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
        volume: { requestBytes: getRequestSize(request), ...volume },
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

      /** Обработка маршрута; маршрут обязан завершиться ответом, иначе запрос уходит дальше. */
      const handleRequest = async (): Promise<void> => {        if (request.method === 'POST' && url.pathname === '/session') {
          const body = await readBody(request);
          if (typeof body !== 'object' || body === null ||
              typeof (body as { login?: unknown }).login !== 'string' ||
              typeof (body as { password?: unknown }).password !== 'string') {
            return sendAudited(400, { message: 'Некорректные данные входа' }, 'authentication.failed', 'denied', 'INVALID_LOGIN_REQUEST');
          }
          const account = getAccountByLogin((body as { login: string }).login.trim());
          if (!account || !await verifyPassword(
            account,
            (body as { password: string }).password,
          )) {
            return sendAudited(401, { message: 'Неверный логин или пароль' }, 'authentication.failed', 'denied', 'INVALID_CREDENTIALS', account ?? null);
          }
          const { token } = createSession(account);
          response.setHeader('Set-Cookie', sessionCookieHeader(token));
          return sendAudited(200, { accountId: account.id }, 'authentication.login', 'allowed', 'OK', account);
        }

        if (request.method === 'POST' && url.pathname === '/session/logout') {
          const identity = getIdentity(request);
          dropSession(request);
          response.setHeader('Set-Cookie', clearedSessionCookieHeader());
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
          const identity = getIdentity(request);
          if (!identity) return deny(401, { message: 'Требуется активная сессия' }, null, 'AUTH_REQUIRED');
          const body = await readBody(request);
          const password = typeof body === 'object' && body !== null
            ? (body as { password?: unknown }).password
            : undefined;
          if (typeof password !== 'string' || !await verifyPassword(
            identity.account,
            password,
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
          refreshReAuth(request, identity.session);
          return sendAudited(200, { ok: true }, 'authentication.reauthenticated', 'allowed', 'OK', identity.account);
        }

        if (request.method === 'GET' && url.pathname === '/audit') {
          const identity = requireOperation(request, 'audit:read', deny);
          if (!identity) return;
          const visible = visibleAuditEventsFor(identity.account, readAuditEvents());
          const events = visible.slice(-1_000).reverse();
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
          const visible = visibleAuditEventsFor(identity.account, readAuditEvents());
          const normalized = query.trim().toLowerCase();
          const events = visible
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
          const visible = visibleAuditEventsFor(identity.account, readAuditEvents());
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          const content = JSON.stringify(visible, null, 2);
          return sendAudited(
            200,
            { fileName: `audit-log-${stamp}.json`, content },
            'audit.export',
            'allowed',
            'OK',
            identity.account,
            { events: visible.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/audit/client-event') {
          const identity = getIdentity(request);
          if (!identity) return deny(401, { message: 'Требуется вход в систему' }, null, 'AUTH_REQUIRED');
          const body = await readBody(request);
          const action = typeof body === 'object' && body !== null
            ? (body as { action?: unknown }).action
            : undefined;
          if (typeof action !== 'string' || !(action in CLIENT_AUDIT_ACTIONS)) {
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
          const identity = getIdentity(request);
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
          const topology = loadTopology(seed);
          const visible = sliceBySegments(topology, getAccessibleSegmentIds(identity.account));
          const limits = getOperationLimits(identity.account.role);
          if (visible.nodes.length > limits.readMaxNodes) {
            return sendAudited(
              413,
              { message: `Выдача превышает лимит роли: ${visible.nodes.length} узлов при максимуме ${limits.readMaxNodes}` },
              'topology.read',
              'denied',
              'READ_NODE_LIMIT',
              identity.account,
              { nodes: visible.nodes.length },
            );
          }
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
          const scoped = sliceBySegments(loadTopology(seed), getAccessibleSegmentIds(identity.account));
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
          const visible = sliceBySegments(loadTopology(seed), getAccessibleSegmentIds(identity.account));
          const nodeCount = visible.nodes.filter((node) => !node.parent).length;
          const decision = authorize(identity.session, identity.account, 'topology:export', { exportNodeCount: nodeCount });
          const limits = getOperationLimits(identity.account.role);
          if (!decision.allowed || nodeCount > limits.exportMaxNodes) {
            const reason = !decision.allowed
              ? decision.reason ?? 'Экспорт запрещён политикой организации'
              : `Экспорт превышает лимит роли: ${nodeCount} узлов при максимуме ${limits.exportMaxNodes}`;
            return sendAudited(
              403,
              { message: reason },
              'access.denied',
              'denied',
              !decision.allowed ? 'EXPORT_POLICY_DENIED' : 'EXPORT_ROLE_LIMIT',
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
          pruneExpiredStagedImports();
          const limitError = getStagingLimitError(identity.session.id);
          if (limitError) {
            return sendAudited(429, { message: limitError.message }, 'import.limit_exceeded', 'denied', limitError.reasonCode, identity.account);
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
          const limits = getOperationLimits(identity.account.role);
          if (imported.nodes.length > limits.importMaxNodes ||
              imported.connections.length > limits.importMaxConnections) {
            return sendAudited(
              400,
              { message: `Импорт превышает лимит роли: до ${limits.importMaxNodes} узлов и ${limits.importMaxConnections} связей` },
              'import.limit_exceeded',
              'denied',
              'IMPORT_ROLE_LIMIT',
              identity.account,
            );
          }
          const sourceSha256 = sha256Hex(content);
          const current = loadTopology(seed);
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
          const importId = addStagedImport(identity.session.id, imported);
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
          const claim = claimStagedImport(decodeURIComponent(confirmMatch[1]), identity.session.id);
          if (claim.status !== 200) {
            return sendAudited(claim.status, { message: claim.message }, claim.action, 'denied', claim.reasonCode, identity.account);
          }
          const imported = claim.topology;
          const current = loadTopology(seed);
          const visible = sliceBySegments(current, getAccessibleSegmentIds(identity.account));
          const visibleIds = new Set(visible.nodes.map((node) => node.id));
          const preservedNodes = current.nodes.filter((node) => !visibleIds.has(node.id));
          const preservedConnections = current.connections.filter((edge) =>
            !visibleIds.has(edge.source) || !visibleIds.has(edge.target));
          const mergedNodes = new Map(preservedNodes.map((node) => [node.id, node]));
          imported.nodes.forEach((node) => mergedNodes.set(node.id, node));
          saveTopology({
            nodes: [...mergedNodes.values()],
            connections: [...preservedConnections, ...imported.connections],
          });
          return sendAudited(
            200,
            { nodeCount: imported.nodes.length, connectionCount: imported.connections.length },
            'import.published',
            'allowed',
            'CONFIRMED',
            identity.account,
            { nodes: imported.nodes.length, connections: imported.connections.length },
          );
        }

        if (request.method === 'POST' && url.pathname === '/topology/nodes') {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const topology = loadTopology(seed);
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
          saveTopology(topology);
          return sendAudited(201, node, 'topology.write', 'allowed', 'NODE_CREATED', identity.account, { nodes: 1 });
        }

        const nodeMatch = url.pathname.match(/^\/topology\/nodes\/([^/]+)$/);
        if (request.method === 'PATCH' && nodeMatch) {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const topology = loadTopology(seed);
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
          saveTopology(topology);
          return sendAudited(200, node, 'topology.write', 'allowed', 'NODE_UPDATED', identity.account, { nodes: 1 });
        }

        if (request.method === 'POST' && url.pathname === '/topology/connections') {
          const identity = requireOperation(request, 'topology:write', deny);
          if (!identity) return;
          const topology = loadTopology(seed);
          const connection = await readBody(request);
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((node) => node.id));
          if (!isConnection(connection) ||
              topology.connections.some((item) => item.id === connection.id) ||
              !visibleIds.has(connection.source) || !visibleIds.has(connection.target)) {
            return sendAudited(400, { message: 'Некорректная связь, узлы недоступны или ID уже существует' }, 'topology.write', 'denied', 'CONNECTION_VALIDATION_FAILED', identity.account);
          }
          topology.connections.push(connection);
          saveTopology(topology);
          return sendAudited(201, connection, 'topology.write', 'allowed', 'CONNECTION_CREATED', identity.account, { connections: 1 });
        }

        // Маршрут не найден: передать запрос дальше (Vite отдаст 404).
      };

      try {
        // Ограничение потока новых запросов: всплеск отсекается до
        // обработки; отказ не пишется в журнал, чтобы flood не переполнял
        // его сам (flood-защита — единственное исключение из аудита).
        if (!apiRateLimiter.tryAcquire()) {
          console.warn(JSON.stringify({ requestId, reasonCode: 'RATE_LIMITED' }));
          return send(response, 429, { message: 'Слишком много запросов, повторите позже' });
        }
        await withTimeout(
          apiGate.run(handleRequest),
          REQUEST_TIMEOUT_MS,
          () => apiError('Превышено время обработки запроса', {
            status: 503,
            auditAction: 'api.request_failed' as const,
            auditReason: 'REQUEST_TIMEOUT',
          }),
        );
      } catch (error) {
        const described = describeApiError(error, url.pathname);
        if (described.auditWriteFailed) {
          console.error(JSON.stringify({ requestId, reasonCode: 'AUDIT_APPEND_FAILED' }));
          return auditUnavailableResponse(response, described.message);
        }
        const account = getIdentity(request)?.account ?? null;
        try {
          return sendAudited(
            described.status,
            { message: described.message },
            described.action,
            described.result,
            described.reasonCode,
            account,
          );
        } catch {
          console.error(JSON.stringify({ requestId, reasonCode: 'AUDIT_APPEND_FAILED' }));
          return auditUnavailableResponse(response, described.message);
        }
      } finally {
        // Известный маршрут обязан завершиться ответом; молчание — маршрута нет.
        if (!response.writableEnded) next();
      }
    });
  },
});
