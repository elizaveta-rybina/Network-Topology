const MAX_NODES = 5_000;
const MAX_CONNECTIONS = 10_000;
const isObject = (value) => typeof value === 'object' && value !== null;

const isNode = (value) =>
  isObject(value) &&
  typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200 &&
  typeof value.label === 'string' && value.label.length <= 500 &&
  typeof value.type === 'string' && value.type.length <= 100 &&
  ['ok', 'warning', 'error'].includes(value.state) &&
  (value.parent === undefined || typeof value.parent === 'string') &&
  (value.segmentId === undefined || (typeof value.segmentId === 'string' && value.segmentId.length <= 100));

const isConnection = (value) =>
  isObject(value) &&
  typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200 &&
  typeof value.source === 'string' &&
  typeof value.target === 'string' &&
  typeof value.type === 'string' && value.type.length <= 100;

const validate = (content) => {
  const topology = JSON.parse(content);
  if (!isObject(topology) || !Array.isArray(topology.nodes) || !Array.isArray(topology.connections) ||
      topology.nodes.length > MAX_NODES || topology.connections.length > MAX_CONNECTIONS ||
      !topology.nodes.every(isNode) || !topology.connections.every(isConnection)) {
    throw new Error('Формат топологии некорректен или превышен лимит узлов/связей');
  }

  const nodeById = new Map(topology.nodes.map((node) => [node.id, node]));
  const edgeIds = new Set();
  if (nodeById.size !== topology.nodes.length) {
    throw new Error('Повторяются ID узлов');
  }
  for (const edge of topology.connections) {
    if (edgeIds.has(edge.id) || !nodeById.has(edge.source) || !nodeById.has(edge.target)) {
      throw new Error('Повторяются ID связей или связь ссылается на отсутствующий узел');
    }
    edgeIds.add(edge.id);
  }
  const traversed = new Set();
  for (const node of topology.nodes) {
    if (node.parent && !nodeById.has(node.parent)) throw new Error('Группа узла не найдена');
    const path = new Set();
    let parentId = node.id;
    while (parentId) {
      if (path.has(parentId)) throw new Error('Обнаружен цикл в иерархии узлов');
      if (traversed.has(parentId)) break;
      path.add(parentId);
      parentId = nodeById.get(parentId)?.parent;
    }
    path.forEach((id) => traversed.add(id));
  }
  return topology;
};

process.once('message', (message) => {
  try {
    const topology = validate(message?.content);
    process.send?.({ topology }, () => process.exit(0));
  } catch (error) {
    process.send?.({
      error: error instanceof Error ? error.message : 'Не удалось проверить импорт',
    }, () => process.exit(0));
  }
});
