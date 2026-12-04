import type { ApiConnection, ApiNode, TopologyResponse } from '../types/topology'
import { authorize, getAccessibleSegmentIds } from '../access/accessControl'
import { AccessError } from '../access/errors'
import { logEvent } from '../access/audit'
import { authService } from './authService'

const BASE_URL = (import.meta.env.VITE_API_BASE_URL as string | undefined)
  ?? '/api';
const MOCK_DELAY_MS = 600;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function request<T>(url: string, config?: RequestInit): Promise<T> {
  const response = await fetch(url, config);

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`API Error: ${response.status} ${response.statusText} ${text}`);
  }

  return (await response.json()) as T;
}

const logDenied = (operation: string, reason: string) => {
  const account = authService.getAccount();
  logEvent({
    actor: account && { actorId: account.id, actorLogin: account.login, orgId: account.orgId },
    action: 'access_denied',
    resource: operation,
    details: reason,
    result: 'denied',
  });
};

export interface TopologyImportPreview {
  importId: string;
  nodeCount: number;
  connectionCount: number;
  expiresInSeconds: number;
}

export const topologyService = {
  /**
   * Топология для текущей проверенной сессии. Область доступа (организация,
   * проекты, сегменты) определяется учётной записью на стороне сервера —
   * идентификаторы, присылаемые интерфейсом, не используются.
   */
  getTopology: async (): Promise<TopologyResponse> => {
    await delay(MOCK_DELAY_MS);

    const session = authService.getValidSession();
    const account = authService.getAccount();
    const decision = authorize(session, account, 'topology:read');
    if (!decision.allowed || !account) {
      logDenied('topology:read', decision.reason ?? 'Требуется аутентификация');
      throw new AccessError(decision);
    }

    return request<TopologyResponse>(`${BASE_URL}/topology`);
  },

  addNode: (node: ApiNode) => request<ApiNode>(`${BASE_URL}/topology/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(node),
  }),

  updateNode: (id: string, patch: Partial<ApiNode>) => request<ApiNode>(
    `${BASE_URL}/topology/nodes/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  ),

  addConnection: (connection: ApiConnection) => request<ApiConnection>(`${BASE_URL}/topology/connections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(connection),
  }),

  stageImport: (content: string) => request<TopologyImportPreview>(`${BASE_URL}/topology/imports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(content),
  }),

  confirmImport: (importId: string) => request<{ nodeCount: number; connectionCount: number }>(
    `${BASE_URL}/topology/imports/${encodeURIComponent(importId)}/confirm`,
    { method: 'POST' },
  ),

  /**
   * Экспорт топологии: только аналитик, в рамках политики организации
   * (лимит узлов на выгрузку), каждая выгрузка аудируется.
   */
  exportTopology: async (): Promise<{ fileName: string; content: string }> => {
    await delay(MOCK_DELAY_MS / 2);

    const session = authService.getValidSession();
    const account = authService.getAccount();
    if (!account) {
      const fallback = { allowed: false, reason: 'Требуется аутентификация' } as const;
      logDenied('topology:export', fallback.reason);
      throw new AccessError(fallback);
    }

    const segmentIds = getAccessibleSegmentIds(account);
    const visible = await topologyService.getTopology();
    const nodeCount = visible.nodes.filter((n) => !n.parent).length;

    const decision = authorize(session, account, 'topology:export', { exportNodeCount: nodeCount });
    if (!decision.allowed) {
      logDenied('topology:export', decision.reason ?? '');
      throw new AccessError(decision);
    }

    logEvent({
      actor: account && { actorId: account.id, actorLogin: account.login, orgId: account.orgId },
      action: 'topology_exported',
      resource: 'topology',
      details: `Выгружено узлов: ${nodeCount}, сегменты: ${segmentIds.join(', ') || '—'}`,
    });

    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return {
      fileName: `topology-${account!.login}-${stamp}.json`,
      content: JSON.stringify(visible, null, 2),
    };
  },
};
