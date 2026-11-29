import fs from 'node:fs';

export const STAGES = ['intake', 'plan', 'build', 'gate', 'deliver', 'review'];
export const GATES = ['plan', 'build', 'test', 'security', 'deliver'];
export const NODE_STATUS = [
  'pending',
  'ready',
  'running',
  'blocked',
  'done',
  'failed',
  'skipped',
  'cancelled',
];

export function loadGraph(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function validateGraph(graph) {
  const errors = [];
  const push = (message) => errors.push(message);

  if (!graph || typeof graph !== 'object') {
    return { ok: false, errors: ['graph 不是对象'], cycle: null };
  }
  if (graph.schema !== 'codeforge.task-graph/v2') push('schema 必须是 codeforge.task-graph/v2');
  if (!/^CF-\d{4}-\d{3}$/.test(graph.task_id ?? '')) push('task_id 格式必须是 CF-YYYY-NNN');
  if (typeof graph.graph_id !== 'string' || graph.graph_id.length < 3) push('graph_id 缺失');
  if (!/^\d+\.\d+\.\d+$/.test(graph.version ?? '')) push('version 必须是 semver');

  const policy = graph.policy ?? {};
  if (!Number.isInteger(policy.max_concurrency) || policy.max_concurrency < 1 || policy.max_concurrency > 8) {
    push('policy.max_concurrency 必须是 1–8 的整数');
  }
  if (typeof policy.fail_fast !== 'boolean') push('policy.fail_fast 必须是布尔值');
  if (!['stop', 'escalate', 'repair', 'skip'].includes(policy.on_failure)) {
    push('policy.on_failure 非法');
  }
  if (!Number.isInteger(policy.max_repair_rounds) || policy.max_repair_rounds < 0 || policy.max_repair_rounds > 10) {
    push('policy.max_repair_rounds 必须是 0–10 的整数');
  }

  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  if (nodes.length === 0) push('nodes 不能为空');
  const ids = new Set();
  for (const node of nodes) {
    if (!/^[A-Z][A-Z0-9_-]*$/.test(node.id ?? '')) push(`节点 id 非法: ${node.id}`);
    if (ids.has(node.id)) push(`节点 id 重复: ${node.id}`);
    ids.add(node.id);
    if (!node.title) push(`节点 ${node.id} 缺 title`);
    if (!STAGES.includes(node.stage)) push(`节点 ${node.id} stage 非法: ${node.stage}`);
    if (typeof node.owner_role !== 'string' || node.owner_role.length < 2) push(`节点 ${node.id} owner_role 缺失`);
    if (!Array.isArray(node.depends_on)) push(`节点 ${node.id} depends_on 必须是数组`);
    if (!Array.isArray(node.gates) || !node.gates.every((g) => GATES.includes(g))) {
      push(`节点 ${node.id} gates 非法`);
    }
    if (!node.retry || !Number.isInteger(node.retry.max_attempts) || !Number.isInteger(node.retry.backoff_seconds)) {
      push(`节点 ${node.id} retry 非法`);
    }
    if (!Number.isInteger(node.timeout_minutes) || node.timeout_minutes < 1) push(`节点 ${node.id} timeout 非法`);
    if (typeof node.approval_required !== 'boolean') push(`节点 ${node.id} approval_required 非法`);
    if (!NODE_STATUS.includes(node.status)) push(`节点 ${node.id} status 非法: ${node.status}`);
  }

  for (const node of nodes) {
    for (const dep of node.depends_on ?? []) {
      if (!ids.has(dep)) push(`节点 ${node.id} 依赖不存在的节点: ${dep}`);
      if (dep === node.id) push(`节点 ${node.id} 不能依赖自己`);
    }
  }

  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) push(`边引用不存在节点: ${edge.from}->${edge.to}`);
    if (!['finish-to-start', 'start-to-start', 'finish-to-finish'].includes(edge.type)) {
      push(`边类型非法: ${edge.type}`);
    }
  }

  const cycle = detectCycle(graph);
  if (cycle) push(`存在环: ${cycle.join(' -> ')}`);

  return { ok: errors.length === 0, errors, cycle };
}

export function dependenciesOf(graph, nodeId) {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return [];
  const deps = new Set(node.depends_on ?? []);
  for (const edge of graph.edges ?? []) {
    if (edge.to === nodeId && edge.type === 'finish-to-start') deps.add(edge.from);
  }
  return [...deps];
}

export function detectCycle(graph) {
  const ids = new Set(graph.nodes.map((n) => n.id));
  const adjacency = new Map([...ids].map((id) => [id, []]));
  for (const id of ids) {
    for (const dep of dependenciesOf(graph, id)) {
      if (ids.has(dep)) adjacency.get(dep).push(id);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  const stack = [];
  let cycle = null;

  function dfs(id) {
    if (cycle) return;
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      cycle = [...stack.slice(start), id];
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    stack.push(id);
    for (const next of adjacency.get(id) ?? []) dfs(next);
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  }

  for (const id of ids) dfs(id);
  return cycle;
}

export function topoSort(graph) {
  const result = validateGraph(graph);
  if (!result.ok) {
    const error = new Error(`任务图非法: ${result.errors.join('; ')}`);
    error.errors = result.errors;
    throw error;
  }
  const ids = new Set(graph.nodes.map((n) => n.id));
  const indegree = new Map([...ids].map((id) => [id, 0]));
  const adjacency = new Map([...ids].map((id) => [id, []]));
  for (const id of ids) {
    for (const dep of dependenciesOf(graph, id)) {
      if (!ids.has(dep)) continue;
      adjacency.get(dep).push(id);
      indegree.set(id, (indegree.get(id) ?? 0) + 1);
    }
  }
  const queue = [...ids].filter((id) => indegree.get(id) === 0);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const next of adjacency.get(id) ?? []) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== ids.size) {
    throw new Error('任务图存在环，无法拓扑排序');
  }
  return order;
}

export function readyNodes(graph, state) {
  const stateById = new Map((state?.nodes ?? []).map((n) => [n.node_id, n]));
  const done = new Set();
  for (const node of graph.nodes) {
    const current = stateById.get(node.id);
    if ((current?.status ?? node.status) === 'done') done.add(node.id);
  }
  return graph.nodes
    .filter((node) => {
      const current = stateById.get(node.id);
      const status = current?.status ?? node.status;
      if (!['pending', 'ready'].includes(status)) return false;
      return dependenciesOf(graph, node.id).every((dep) => done.has(dep));
    })
    .map((node) => node.id);
}

export function summarizeGraph(graph) {
  return {
    graph_id: graph.graph_id,
    task_id: graph.task_id,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    max_concurrency: graph.policy.max_concurrency,
    ready: graph.nodes.filter((n) => n.status === 'ready').map((n) => n.id),
    order: topoSort(graph),
  };
}