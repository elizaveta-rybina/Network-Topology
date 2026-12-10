import type { ApiConnection, ApiNode, TopologyResponse } from '../types/topology'
import { authorize } from '../access/accessControl'
import { AccessError } from '../access/errors'
import { API_BASE_URL, request } from './http'
import { authService } from './authService'
import { auditService } from './auditService'

const MOCK_DELAY_MS = 600

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const logDenied = (operation: Parameters<typeof authorize>[2]) => auditService.reportDenied(operation)

export interface TopologyImportPreview {
  importId: string
  nodeCount: number
  connectionCount: number
  expiresInSeconds: number
  sha256: string
}

export const topologyService = {
  /**
   * Топология для текущей проверенной сессии. Область доступа (организация,
   * проекты, сегменты) определяется учётной записью на стороне сервера —
   * идентификаторы, присылаемые интерфейсом, не используются.
   */
  getTopology: async (): Promise<TopologyResponse> => {
    await delay(MOCK_DELAY_MS)

    const session = authService.getValidSession()
    const account = authService.getAccount()
    const decision = authorize(session, account, 'topology:read')
    if (!decision.allowed || !account) {
      await logDenied('topology:read')
      throw new AccessError(decision)
    }

    return request<TopologyResponse>(`${API_BASE_URL}/topology`, {}, 'Запрос к API топологии')
  },

  addNode: (node: ApiNode) => request<ApiNode>(`${API_BASE_URL}/topology/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(node),
  }, 'Запрос к API топологии'),

  updateNode: (id: string, patch: Partial<ApiNode>) => request<ApiNode>(
    `${API_BASE_URL}/topology/nodes/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
    'Запрос к API топологии',
  ),

  addConnection: (connection: ApiConnection) => request<ApiConnection>(`${API_BASE_URL}/topology/connections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(connection),
  }, 'Запрос к API топологии'),

  searchTopology: (query: string) => request<{ matchedNodes: number; matchedConnections: number }>(
    `${API_BASE_URL}/topology/search`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    },
    'Запрос к API топологии',
  ),

  stageImport: (content: string) => request<TopologyImportPreview>(`${API_BASE_URL}/topology/imports`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(content),
  }, 'Подготовка импорта'),

  confirmImport: (importId: string) => request<{ nodeCount: number; connectionCount: number }>(
    `${API_BASE_URL}/topology/imports/${encodeURIComponent(importId)}/confirm`,
    { method: 'POST' },
    'Публикация импорта',
  ),

  /**
   * Экспорт топологии: только аналитик, в рамках политики организации
   * (лимит узлов на выгрузку), каждая выгрузка аудируется.
   */
  exportTopology: async (): Promise<{ fileName: string; content: string }> => {
    await delay(MOCK_DELAY_MS / 2)

    const session = authService.getValidSession()
    const account = authService.getAccount()
    if (!account) {
      const fallback = { allowed: false, reason: 'Требуется аутентификация' } as const
      await logDenied('topology:export')
      throw new AccessError(fallback)
    }

    const decision = authorize(session, account, 'topology:export')
    if (!decision.allowed) {
      await logDenied('topology:export')
      throw new AccessError(decision)
    }
    return request<{ fileName: string; content: string }>(`${API_BASE_URL}/topology/export`, {
      method: 'POST',
    }, 'Экспорт топологии')
  },
}
