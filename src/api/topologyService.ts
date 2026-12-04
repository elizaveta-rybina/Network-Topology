import type { ApiConnection, ApiNode, TopologyResponse } from '../types/topology'
import { authorize } from '../access/accessControl'
import { AccessError } from '../access/errors'
import { authService } from './authService'
import { auditService } from './auditService'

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

const logDenied = (operation: Parameters<typeof authorize>[2]) => auditService.reportDenied(operation);

export interface TopologyImportPreview {
  importId: string;
  nodeCount: number;
  connectionCount: number;
  expiresInSeconds: number;
  sha256: string;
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
      await logDenied('topology:read');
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

  searchTopology: (query: string) => request<{ matchedNodes: number; matchedConnections: number }>(
    `${BASE_URL}/topology/search`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    },
  ),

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
      await logDenied('topology:export');
      throw new AccessError(fallback);
    }

    const decision = authorize(session, account, 'topology:export');
    if (!decision.allowed) {
      await logDenied('topology:export');
      throw new AccessError(decision);
    }
    return request<{ fileName: string; content: string }>(`${BASE_URL}/topology/export`, {
      method: 'POST',
    });
  },
};
