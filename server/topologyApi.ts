import { randomBytes, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin, ViteDevServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { authorize, getAccessibleSegmentIds } from '../src/access/accessControl';
import { getAccountById, getAccountByLogin, verifyPassword } from '../src/access/directory';
import { getSegmentOfNode } from '../src/mocks/accessData';
import type { Account, Session } from '../src/types/access';
import type { ApiConnection, ApiNode, TopologyResponse } from '../src/types/topology';

const storagePath = resolve(process.cwd(), 'data/topology.json');
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_ACTIVE_IMPORT_VALIDATORS = 2;
const MAX_STAGED_IMPORTS = 20;
const STAGING_TTL_MS = 10 * 60 * 1000;

const sessions = new Map<string, Session>();
let activeImportValidators = 0;
const stagedImports = new Map<string, {
  ownerSessionId: string;
  expiresAt: number;
  topology: TopologyResponse;
}>();

const send = (response: ServerResponse, status: number, body: unknown) => {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.end(JSON.stringify(body));
};

const readBody = async (request: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) throw Object.assign(new Error('Размер запроса превышает лимит'), { status: 413 });
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw Object.assign(new Error('Некорректный JSON'), { status: 400 });
  }
};

const load = (seed: TopologyResponse): TopologyResponse => {
  if (!existsSync(storagePath)) {
    mkdirSync(dirname(storagePath), { recursive: true });
    writeFileSync(storagePath, JSON.stringify(seed, null, 2));
    return structuredClone(seed);
  }
  return JSON.parse(readFileSync(storagePath, 'utf8')) as TopologyResponse;
};

const save = (topology: TopologyResponse) => {
  mkdirSync(dirname(storagePath), { recursive: true });
  writeFileSync(storagePath, `${JSON.stringify(topology, null, 2)}\n`);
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
  const session = token ? sessions.get(token) : undefined;
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return null;
  }
  const account = getAccountById(session.accountId);
  if (!account) return null;
  return { session, account };
};

const requireOperation = (
  request: IncomingMessage,
  response: ServerResponse,
  operation: 'topology:read' | 'topology:write',
) => {
  const identity = getSession(request);
  if (!identity) {
    send(response, 401, { message: 'Требуется вход в систему' });
    return null;
  }
  const decision = authorize(identity.session, identity.account, operation);
  if (!decision.allowed) {
    send(response, 403, { message: decision.reason ?? 'Доступ запрещён' });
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

export const topologyApiPlugin = (seed: TopologyResponse): Plugin => ({
  name: 'topology-persistence-api',
  configureServer(server: ViteDevServer) {
    server.middlewares.use('/api', async (request, response, next) => {
      if (!request.url) return next();
      const url = new URL(request.url, 'http://localhost');
      try {
        if (request.method === 'POST' && url.pathname === '/session') {
          const body = await readBody(request);
          if (typeof body !== 'object' || body === null ||
              typeof (body as { login?: unknown }).login !== 'string' ||
              typeof (body as { password?: unknown }).password !== 'string') {
            return send(response, 400, { message: 'Некорректные данные входа' });
          }
          const account = getAccountByLogin((body as { login: string }).login.trim());
          if (!account || !verifyPassword(account, (body as { password: string }).password)) {
            return send(response, 401, { message: 'Неверный логин или пароль' });
          }
          const token = randomBytes(32).toString('hex');
          const now = Date.now();
          sessions.set(token, {
            id: randomUUID(),
            accountId: account.id,
            issuedAt: now,
            expiresAt: now + SESSION_TTL_MS,
            lastReAuthAt: now,
          });
          response.setHeader('Set-Cookie', `topology_session=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=1800`);
          return send(response, 200, { accountId: account.id });
        }

        if (request.method === 'POST' && url.pathname === '/session/logout') {
          const token = request.headers.cookie?.split(';').map((part) => part.trim())
            .find((part) => part.startsWith('topology_session='))?.slice('topology_session='.length);
          if (token) sessions.delete(token);
          response.setHeader('Set-Cookie', 'topology_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0');
          return send(response, 200, { ok: true });
        }

        if (request.method === 'GET' && url.pathname === '/topology') {
          const identity = requireOperation(request, response, 'topology:read');
          if (!identity) return;
          const topology = load(seed);
          return send(response, 200, sliceBySegments(topology, getAccessibleSegmentIds(identity.account)));
        }

        if (request.method === 'POST' && url.pathname === '/topology/imports') {
          const identity = requireOperation(request, response, 'topology:write');
          if (!identity) return;
          for (const [id, staged] of stagedImports) {
            if (staged.expiresAt <= Date.now()) stagedImports.delete(id);
          }
          if (stagedImports.size >= MAX_STAGED_IMPORTS) {
            return send(response, 429, { message: 'Временная область импорта заполнена, повторите позже' });
          }
          if ([...stagedImports.values()].filter((item) => item.ownerSessionId === identity.session.id).length >= 3) {
            return send(response, 429, { message: 'Достигнут лимит одновременно подготовленных импортов' });
          }
          const content = await readBody(request, MAX_IMPORT_BYTES);
          if (typeof content !== 'string') return send(response, 400, { message: 'Ожидался JSON-файл топологии' });
          const imported = await validateImportInProcess(content);
          const current = load(seed);
          const visibleIds = new Set(sliceBySegments(current, getAccessibleSegmentIds(identity.account)).nodes.map((node) => node.id));
          const permitted = new Set(getAccessibleSegmentIds(identity.account));
          for (const node of imported.nodes) {
            const segmentId = node.segmentId ?? getSegmentOfNode(node.id);
            if (segmentId && !permitted.has(segmentId)) {
              return send(response, 403, { message: `Импорт содержит узел вне назначенных сегментов: ${node.id}` });
            }
            if (!segmentId && !visibleIds.has(node.id)) {
              return send(response, 400, { message: `Укажите segmentId для нового узла: ${node.id}` });
            }
          }
          const importId = randomUUID();
          stagedImports.set(importId, {
            ownerSessionId: identity.session.id,
            expiresAt: Date.now() + STAGING_TTL_MS,
            topology: imported,
          });
          return send(response, 201, {
            importId,
            nodeCount: imported.nodes.length,
            connectionCount: imported.connections.length,
            expiresInSeconds: STAGING_TTL_MS / 1000,
          });
        }

        const confirmMatch = url.pathname.match(/^\/topology\/imports\/([^/]+)\/confirm$/);
        if (request.method === 'POST' && confirmMatch) {
          const identity = requireOperation(request, response, 'topology:write');
          if (!identity) return;
          const importId = decodeURIComponent(confirmMatch[1]);
          const staged = stagedImports.get(importId);
          if (!staged || staged.expiresAt <= Date.now() || staged.ownerSessionId !== identity.session.id) {
            stagedImports.delete(importId);
            return send(response, 404, { message: 'Подготовленный импорт не найден или срок его действия истёк' });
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
          return send(response, 200, { nodeCount: staged.topology.nodes.length, connectionCount: staged.topology.connections.length });
        }

        if (request.method === 'POST' && url.pathname === '/topology/nodes') {
          const identity = requireOperation(request, response, 'topology:write');
          if (!identity) return;
          const topology = load(seed);
          const node = await readBody(request);
          const segmentId = isNode(node) ? node.segmentId ?? getSegmentOfNode(node.id) : undefined;
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((item) => item.id));
          if (!isNode(node) || topology.nodes.some((item) => item.id === node.id) ||
              !segmentId || !getAccessibleSegmentIds(identity.account).includes(segmentId) ||
              (node.parent && !visibleIds.has(node.parent)) ||
              (isNode(node) && createsParentCycle(topology, node.id, node.parent))) {
            return send(response, 400, { message: 'Некорректный узел, сегмент или такой ID уже существует' });
          }
          topology.nodes.push(node);
          save(topology);
          return send(response, 201, node);
        }

        const nodeMatch = url.pathname.match(/^\/topology\/nodes\/([^/]+)$/);
        if (request.method === 'PATCH' && nodeMatch) {
          const identity = requireOperation(request, response, 'topology:write');
          if (!identity) return;
          const topology = load(seed);
          const node = topology.nodes.find((item) => item.id === decodeURIComponent(nodeMatch[1]));
          const patch = await readBody(request);
          const segmentId = node && (node.segmentId ?? getSegmentOfNode(node.id));
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((item) => item.id));
          if (!node || !segmentId || !getAccessibleSegmentIds(identity.account).includes(segmentId) ||
              typeof patch !== 'object' || patch === null ||
              Object.keys(patch).some((key) => !['label', 'type', 'state', 'parent', 'problem', 'segmentId'].includes(key))) {
            return send(response, 400, { message: 'Узел недоступен или изменения некорректны' });
          }
          Object.assign(node, patch);
          const updatedSegmentId = node.segmentId ?? getSegmentOfNode(node.id);
          if (!isNode(node) || !updatedSegmentId ||
              !getAccessibleSegmentIds(identity.account).includes(updatedSegmentId) ||
              (node.parent && !visibleIds.has(node.parent)) ||
              createsParentCycle(topology, node.id, node.parent)) {
            return send(response, 400, { message: 'Некорректные данные узла или сегмента' });
          }
          save(topology);
          return send(response, 200, node);
        }

        if (request.method === 'POST' && url.pathname === '/topology/connections') {
          const identity = requireOperation(request, response, 'topology:write');
          if (!identity) return;
          const topology = load(seed);
          const connection = await readBody(request);
          const visibleIds = new Set(sliceBySegments(topology, getAccessibleSegmentIds(identity.account)).nodes.map((node) => node.id));
          if (!isConnection(connection) ||
              topology.connections.some((item) => item.id === connection.id) ||
              !visibleIds.has(connection.source) || !visibleIds.has(connection.target)) {
            return send(response, 400, { message: 'Некорректная связь, узлы недоступны или ID уже существует' });
          }
          topology.connections.push(connection);
          save(topology);
          return send(response, 201, connection);
        }

        return next();
      } catch (error) {
        const status = typeof error === 'object' && error !== null && 'status' in error &&
          typeof error.status === 'number' ? error.status : 500;
        return send(response, status, { message: error instanceof Error ? error.message : 'Ошибка API' });
      }
    });
  },
});
