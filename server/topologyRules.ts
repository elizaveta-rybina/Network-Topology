import type { ApiConnection, ApiNode, TopologyResponse } from '../src/types/topology';
import { getSegmentOfNode } from '../src/mocks/accessData';

/**
 * Доменные правила топологии на стороне сервера: валидация узлов и связей,
 * запрет циклов в иерархии и вырезание видимой области по сегментам.
 */

export const isNode = (value: unknown): value is ApiNode =>
  typeof value === 'object' && value !== null &&
  typeof (value as ApiNode).id === 'string' &&
  typeof (value as ApiNode).label === 'string' &&
  typeof (value as ApiNode).type === 'string' &&
  ['ok', 'warning', 'error'].includes((value as ApiNode).state) &&
  ((value as ApiNode).parent === undefined || typeof (value as ApiNode).parent === 'string') &&
  ((value as ApiNode).segmentId === undefined || typeof (value as ApiNode).segmentId === 'string');

export const isConnection = (value: unknown): value is ApiConnection =>
  typeof value === 'object' && value !== null &&
  typeof (value as ApiConnection).id === 'string' &&
  typeof (value as ApiConnection).source === 'string' &&
  typeof (value as ApiConnection).target === 'string' &&
  typeof (value as ApiConnection).type === 'string';

export const createsParentCycle = (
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

/**
 * Видимая область топологии: узлы разрешённых сегментов вместе с цепочкой
 * предков (иерархия должна оставаться связной), связи — только между
 * видимыми узлами. Ссылки на невидимых родителей обрезаются.
 */
export const sliceBySegments = (topology: TopologyResponse, segmentIds: string[]): TopologyResponse => {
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
