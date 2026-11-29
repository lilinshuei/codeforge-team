import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadGraph, validateGraph, topoSort, detectCycle } from './task-graph.mjs';
import { loadRouting, routeRole } from './model-router.mjs';
import { appendEvent } from './observability.mjs';
import { createTokenBudget, recordTokens, canStartNewNode } from './token-budget.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TEAM = JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));
const TEAM_BY_ID = new Map(TEAM.members.map((member) => [member.id, member]));
const MATRIX = JSON.parse(fs.readFileSync(path.join(ROOT, 'specs', 'permission-matrix.json'), 'utf8'));
const MATRIX_BY_ID = new Map(MATRIX.roles.map((row) => [row.role_id, row]));
const ROUTING = loadRouting(path.join(ROOT, 'specs', 'model-routing.v1.json'));

export const STAGE_ORDER = ['plan', 'build', 'review', 'gate', 'deliver'];
export const TIER_POLICY = {
  lite: { minAgents: 1, maxAgents: 4, maxConcurrency: 2, maxMinutes: 120, maxTokens: 300000 },
  standard: { minAgents: 5, maxAgents: 8, maxConcurrency: 3, maxMinutes: 240, maxTokens: 800000 },
  full: { minAgents: 9, maxAgents: 40, maxConcurrency: 4, maxMinutes: 480, maxTokens: 2000000 },
};
const STAGE_INDEX = Object.fromEntries(STAGE_ORDER.map((stage, index) => [stage, index]));
const HIGH_RISK = new Set(MATRIX.high_risk);

const STAGE_LABEL = {
  plan: '方案与验收',
  build: '实现与构建',
  gate: '验证与门禁',
  review: '交叉评审',
  deliver: '交付与上线',
};

const STAGE_RETRY = {
  plan: { max_attempts: 2, backoff_seconds: 30 },
  build: { max_attempts: 3, backoff_seconds: 60 },
  gate: { max_attempts: 2, backoff_seconds: 30 },
  review: { max_attempts: 1, backoff_seconds: 0 },
  deliver: { max_attempts: 2, backoff_seconds: 60 },
};

const STAGE_TIMEOUT = { plan: 60, build: 180, gate: 90, review: 45, deliver: 60 };

const STAGE_ROLLBACK = {
  plan: '退回任务卡，重新确认范围与验收',
  build: '回退到上一可用构建，保留分支',
  gate: '阻断交付，退回责任节点',
  review: '记录评审否决原因，退回实现节点',
  deliver: '执行回滚预案，恢复上一版',
};

function nowIso() {
  return new Date().toISOString();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function alpha(index) {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

export function stageFor(roleId) {
  const member = TEAM_BY_ID.get(roleId);
  if (!member) return null;
  if (member.group === 'executive') return 'deliver';
  if (member.group === 'product-planning') return 'plan';
  if (member.group === 'quality-security') return 'gate';
  if (member.group === 'experience-delivery') return 'deliver';
  if (member.group === 'engineering') {
    if (member.id === 'solution-architect') return 'plan';
    if (member.profile.endsWith('-lead')) return 'review';
    return 'build';
  }
  return 'build';
}

function outputsFor(roleId, stage) {
  if (stage === 'plan') {
    if (roleId === 'requirement-analyst') return ['docs/requirements/requirements.md', 'docs/acceptance/acceptance.md'];
    if (roleId === 'product-manager') return ['docs/prd/prd.md', 'docs/product/priority.md'];
    if (roleId === 'solution-architect') return ['docs/architecture/architecture.md', 'docs/adr/adr-001.md'];
    return [`docs/${roleId}/plan.md`];
  }
  if (stage === 'build') {
    if (roleId === 'devops-engineer') return ['infra/pipeline.yml', 'deploy/environments.md', 'reports/build.log'];
    return [`build/${roleId}/changes.json`];
  }
  if (stage === 'gate') {
    if (roleId === 'test-automation-engineer') return ['tests/automation.md', 'test-results/report.json'];
    if (roleId === 'quality-security-lead') return ['reports/security/security.md', 'reports/quality/gate.md'];
    if (/security|auditor|pentester/.test(roleId)) return [`reports/security/${roleId}.md`];
    return [`reports/${roleId}/result.md`];
  }
  if (stage === 'review') return [`reports/review-${roleId}.md`];
  return [`deliverables/${roleId}/package.md`, `deliverables/${roleId}/rollback.md`];
}

function gatesFor(roleId, stage) {
  if (stage === 'plan') return ['plan'];
  if (stage === 'build') return ['build'];
  if (stage === 'gate') {
    if (roleId === 'quality-security-lead') return ['test', 'security'];
    if (/security|auditor|pentester/.test(roleId)) return ['security'];
    return ['test'];
  }
  if (stage === 'review') return [];
  return ['deliver'];
}

function unique(list) {
  return [...new Set(list)];
}

export function validateCard(card, options = {}) {
  const errors = [];
  const warnings = [];
  const requireSpec = Boolean(options.requireSpec);

  if (card.schema !== 'codeforge.task-card/v2') errors.push('schema must be codeforge.task-card/v2');
  if (!/^CF-\d{4}-\d{3}$/.test(card.task_id ?? '')) errors.push('task_id must match CF-YYYY-NNN');
  if (typeof card.title !== 'string' || card.title.length < 4) errors.push('title too short');
  if (typeof card.objective !== 'string' || card.objective.length < 20) errors.push('objective too short');
  if (!TIER_POLICY[card.tier]) errors.push(`unknown tier: ${card.tier}`);
  if (!card.scope || !Array.isArray(card.scope.in) || !card.scope.in.length) errors.push('scope.in required');
  if (!card.scope || !Array.isArray(card.scope.out) || !card.scope.out.length) errors.push('scope.out required');

  const dims = card.dimensions ?? {};
  const dimKeys = ['scope', 'parallelism', 'deliverable', 'risk', 'ambiguity', 'verification'];
  let dimSum = 0;
  for (const key of dimKeys) {
    const value = dims[key];
    if (!Number.isInteger(value) || value < 0 || value > 3) errors.push(`dimensions.${key} must be 0..3`);
    else dimSum += value;
  }
  if (card.tier_score !== dimSum) errors.push(`tier_score ${card.tier_score} != dimension sum ${dimSum}`);

  const agents = card.routing?.agents ?? [];
  if (!Array.isArray(agents) || agents.length === 0) errors.push('routing.agents required');
  if (new Set(agents).size !== agents.length) errors.push('routing.agents must be unique');
  for (const roleId of agents) {
    if (!TEAM_BY_ID.has(roleId)) errors.push(`unknown role in routing: ${roleId}`);
    if (!MATRIX_BY_ID.has(roleId)) errors.push(`role missing in permission matrix: ${roleId}`);
    if (requireSpec && !fs.existsSync(path.join(ROOT, 'specs', 'agents', `${roleId}.spec.json`))) {
      errors.push(`role has no draft spec: ${roleId}`);
    }
  }

  if (card.tier && TIER_POLICY[card.tier]) {
    const policy = TIER_POLICY[card.tier];
    if (agents.length < policy.minAgents || agents.length > policy.maxAgents) {
      errors.push(`${card.tier} tier expects ${policy.minAgents}..${policy.maxAgents} agents, got ${agents.length}`);
    }
  }

  const groups = card.routing?.groups ?? [];
  const actualGroups = unique(agents.map((roleId) => TEAM_BY_ID.get(roleId)?.group).filter(Boolean));
  for (const group of actualGroups) {
    if (!groups.includes(group)) warnings.push(`routing.groups is missing ${group}`);
  }

  const perms = card.permissions ?? {};
  for (const key of ['allowed', 'denied', 'requires_approval']) {
    if (!Array.isArray(perms[key])) errors.push(`permissions.${key} must be an array`);
  }
  if (Array.isArray(perms.allowed) && Array.isArray(perms.denied)) {
    for (const tool of perms.allowed) {
      if (perms.denied.includes(tool)) errors.push(`permission both allowed and denied: ${tool}`);
      if (perms.requires_approval?.includes(tool)) errors.push(`permission both allowed and requires_approval: ${tool}`);
      if (HIGH_RISK.has(tool)) errors.push(`high-risk tool must not be directly allowed: ${tool}`);
    }
  }
  if (Array.isArray(perms.denied) && Array.isArray(perms.requires_approval)) {
    for (const tool of perms.denied) {
      if (perms.requires_approval.includes(tool)) errors.push(`permission both denied and requires_approval: ${tool}`);
    }
  }

  if (!Array.isArray(card.gates) || card.gates.length === 0) errors.push('gates required');
  if (!card.approval || typeof card.approval.required !== 'boolean') errors.push('approval required');
  if (!['draft', 'planned', 'running', 'blocked', 'review', 'done', 'cancelled'].includes(card.status)) {
    errors.push(`invalid status: ${card.status}`);
  }

  if (card.concurrency) {
    const { soft_limit: soft, hard_limit: hard } = card.concurrency;
    if (!Number.isInteger(soft) || soft < 1 || soft > 8) errors.push('concurrency.soft_limit must be 1–8');
    if (!Number.isInteger(hard) || hard < 1 || hard > 8) errors.push('concurrency.hard_limit must be 1–8');
    if (Number.isInteger(soft) && Number.isInteger(hard) && soft > hard) {
      errors.push('concurrency.soft_limit must be <= hard_limit');
    }
  }

  if (card.token_budget) {
    const budget = card.token_budget;
    if (!Number.isInteger(budget.total) || budget.total < 1000) errors.push('token_budget.total must be >= 1000');
    const stages = ['plan', 'build', 'gate', 'review', 'deliver'];
    let sum = 0;
    for (const stage of stages) {
      const value = budget.by_stage?.[stage];
      if (!Number.isInteger(value) || value < 0) errors.push(`token_budget.by_stage.${stage} must be >= 0`);
      else sum += value;
    }
    if (Number.isInteger(budget.total) && sum > budget.total) {
      errors.push(`token_budget.by_stage sum ${sum} exceeds total ${budget.total}`);
    }
  }

  if (card.handoff) {
    if (typeof card.handoff.required !== 'boolean') errors.push('handoff.required must be boolean');
    if (card.handoff.schema !== 'codeforge.handoff/v1') errors.push('handoff.schema must be codeforge.handoff/v1');
    const allowed = ['decision', 'evidence', 'changed_files', 'risks', 'next_action'];
    for (const field of card.handoff.required_fields ?? []) {
      if (!allowed.includes(field)) errors.push(`handoff.required_fields contains unknown field: ${field}`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function buildGraphFromCard(card, options = {}) {
  const policy = TIER_POLICY[card.tier];
  if (!policy) throw new Error(`unknown tier: ${card.tier}`);
  if (card.routing.agents.length < policy.minAgents || card.routing.agents.length > policy.maxAgents) {
    throw new Error(
      `${card.tier} tier expects ${policy.minAgents}..${policy.maxAgents} agents, got ${card.routing.agents.length}`,
    );
  }

  const staged = card.routing.agents
    .map((roleId, index) => ({ roleId, index, stage: stageFor(roleId) }))
    .sort((a, b) => STAGE_INDEX[a.stage] - STAGE_INDEX[b.stage] || a.index - b.index);

  const idsByStage = {};
  const nodes = staged.map((item, index) => {
    const id = alpha(index);
    const member = TEAM_BY_ID.get(item.roleId);
    idsByStage[item.stage] = idsByStage[item.stage] ?? [];
    idsByStage[item.stage].push(id);
    return {
      id,
      title: `${member.profession.zh}：${STAGE_LABEL[item.stage]}`,
      stage: item.stage,
      owner_role: item.roleId,
      depends_on: [],
      parallel_group: item.stage,
      inputs: [],
      outputs: outputsFor(item.roleId, item.stage),
      gates: gatesFor(item.roleId, item.stage).filter((gate) => card.gates.includes(gate)),
      retry: { ...STAGE_RETRY[item.stage] },
      timeout_minutes: STAGE_TIMEOUT[item.stage],
      approval_required: member.group === 'executive',
      rollback: STAGE_ROLLBACK[item.stage],
      status: 'pending',
    };
  });

  const stageIds = STAGE_ORDER.filter((stage) => idsByStage[stage]?.length);
  const edges = [];
  stageIds.forEach((stage, index) => {
    if (index === 0) {
      for (const id of idsByStage[stage]) {
        const node = nodes.find((n) => n.id === id);
        node.status = 'ready';
        node.inputs = ['task-card'];
      }
      return;
    }
    const previous = stageIds[index - 1];
    const previousIds = idsByStage[previous];
    for (const id of idsByStage[stage]) {
      const node = nodes.find((n) => n.id === id);
      node.depends_on = [...previousIds];
      node.inputs = unique(previousIds.flatMap((prevId) => nodes.find((n) => n.id === prevId).outputs));
      for (const from of previousIds) edges.push({ from, to: id, type: 'finish-to-start' });
    }
  });

  const width = Math.max(...stageIds.map((stage) => idsByStage[stage].length));
  const requestedSoft = card.concurrency?.soft_limit ?? policy.maxConcurrency;
  const soft = Math.max(1, Math.min(requestedSoft, width, nodes.length, 8));
  const requestedHard = card.concurrency?.hard_limit ?? soft;
  const hard = Math.max(soft, Math.min(requestedHard, 8));
  return {
    schema: 'codeforge.task-graph/v2',
    graph_id: `${card.task_id}-g1`,
    task_id: card.task_id,
    version: '1.0.0',
    policy: {
      max_concurrency: soft,
      hard_limit: hard,
      fail_fast: false,
      on_failure: 'escalate',
      max_repair_rounds: 3,
    },
    nodes,
    edges,
    checkpoint: { enabled: true, path: `state/checkpoints/${card.task_id}` },
    created_at: options.now ?? nowIso(),
  };
}

export function buildRoutingPlan(card, graph) {
  const entries = graph.nodes.map((node) => ({
    node_id: node.id,
    role_id: node.owner_role,
    stage: node.stage,
    ...routeRole(ROUTING, node.owner_role, card.tier),
    spec_status: ROUTING.role_routes[node.owner_role]?.spec_status ?? 'pending',
  }));
  const warnings = [];
  for (const entry of entries) {
    if (entry.spec_status === 'pending') warnings.push(`${entry.role_id} has no draft spec; pilot eligibility blocked`);
  }
  const allowed = card.permissions.allowed ?? [];
  const coveredBy = {};
  for (const tool of allowed) {
    coveredBy[tool] = card.routing.agents.filter((roleId) => {
      const row = MATRIX_BY_ID.get(roleId);
      return row && (row.allow.includes(tool) || row.requires_approval.includes(tool));
    });
    if (coveredBy[tool].length === 0) warnings.push(`no routed role can use task-allowed tool: ${tool}`);
  }
  return {
    schema: 'codeforge.routing-plan/v1',
    task_id: card.task_id,
    tier: card.tier,
    max_concurrency: graph.policy.max_concurrency,
    hard_limit: graph.policy.hard_limit ?? graph.policy.max_concurrency,
    routes: entries,
    permission_coverage: coveredBy,
    warnings,
    created_at: nowIso(),
  };
}

export function buildStateForGraph(card, graph) {
  const policy = TIER_POLICY[card.tier];
  const firstStage = STAGE_ORDER.find((stage) => graph.nodes.some((node) => node.stage === stage));
  const tokenBudget = createTokenBudget(card);
  return {
    schema: 'codeforge.state/v2',
    project_id: 'codeforge-team-universal',
    task_id: card.task_id,
    graph_id: graph.graph_id,
    graph_version: graph.version,
    status: 'pending',
    current_phase: firstStage,
    nodes: graph.nodes.map((node) => ({
      node_id: node.id,
      status: node.status,
      agent_id: node.status === 'ready' ? node.owner_role : null,
      attempts: 0,
      started_at: null,
      ended_at: null,
      checkpoint_path: null,
      artifacts: [],
      error: null,
    })),
    checkpoints: [],
    decisions: [],
    artifacts: [],
    budgets: {
      max_minutes: policy.maxMinutes,
      used_minutes: 0,
      max_tokens: policy.maxTokens,
      used_tokens: 0,
    },
    resume: {
      safe_to_resume: true,
      next_nodes: graph.nodes.filter((node) => node.status === 'ready').map((node) => node.id),
    },
    ...(tokenBudget ? { token_budget: tokenBudget } : {}),
    updated_at: nowIso(),
  };
}

export function taskPaths(taskDir) {
  return {
    dir: taskDir,
    card: path.join(taskDir, 'card.json'),
    graph: path.join(taskDir, 'task-graph.json'),
    state: path.join(taskDir, 'state.json'),
    routing: path.join(taskDir, 'routing.json'),
  };
}

function resolveTaskDir(input) {
  return path.isAbsolute(input) ? input : path.resolve(ROOT, input);
}

function loadTask(taskDir) {
  const paths = taskPaths(taskDir);
  return {
    paths,
    card: readJson(paths.card),
    graph: loadGraph(paths.graph),
    state: readJson(paths.state),
    routing: readJson(paths.routing),
  };
}

function saveTask(taskDir, graph, state, routing) {
  const paths = taskPaths(taskDir);
  if (graph) writeJson(paths.graph, graph);
  if (state) writeJson(paths.state, state);
  if (routing) writeJson(paths.routing, routing);
}

function eventBase(card, state, node, event, extra = {}) {
  return {
    task_id: card.task_id,
    tier: card.tier,
    graph_id: state.graph_id,
    node_id: node?.id ?? null,
    agent_id: node?.owner_role ?? null,
    event,
    status: node?.status ?? state.status,
    ...extra,
  };
}

function syncGraphFromState(graph, state) {
  const byId = new Map(state.nodes.map((node) => [node.node_id, node]));
  for (const node of graph.nodes) {
    const stateNode = byId.get(node.id);
    if (stateNode) node.status = stateNode.status;
  }
}

function refreshReadiness(graph, state) {
  const statusById = new Map(state.nodes.map((node) => [node.node_id, node.status]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of graph.nodes) {
      const stateNode = state.nodes.find((item) => item.node_id === node.id);
      if (stateNode.status === 'pending' && node.depends_on.every((dep) => statusById.get(dep) === 'done')) {
        stateNode.status = 'ready';
        if (!stateNode.agent_id) stateNode.agent_id = node.owner_role;
        statusById.set(node.id, 'ready');
        changed = true;
      }
      if (stateNode.status === 'ready' && !node.depends_on.every((dep) => statusById.get(dep) === 'done')) {
        stateNode.status = 'pending';
        statusById.set(node.id, 'pending');
        changed = true;
      }
    }
  }
  syncGraphFromState(graph, state);
}

function phaseFromGraph(state, graph) {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const stages = STAGE_ORDER.filter((stage) => graph.nodes.some((node) => node.stage === stage));
  for (const stage of stages) {
    const stageNodes = graph.nodes.filter((node) => node.stage === stage);
    const states = stageNodes.map((node) => state.nodes.find((item) => item.node_id === node.id)?.status);
    if (!states.every((status) => status === 'done')) return stage;
  }
  return stages[stages.length - 1] ?? 'deliver';
}

function finalizeState(graph, state) {
  refreshReadiness(graph, state);
  const allDone = state.nodes.every((node) => node.status === 'done');
  const anyRunning = state.nodes.some((node) => node.status === 'running');
  const anyFailed = state.nodes.some((node) => node.status === 'failed' || node.status === 'blocked');
  state.status = allDone ? 'done' : anyFailed ? 'blocked' : anyRunning ? 'running' : state.status === 'pending' ? 'pending' : 'running';
  state.current_phase = phaseFromGraph(state, graph);
  state.resume.safe_to_resume = !anyRunning;
  state.resume.next_nodes = state.nodes.filter((node) => node.status === 'ready').map((node) => node.node_id);
  state.updated_at = nowIso();
  syncGraphFromState(graph, state);
}

function addArtifact(state, filePath, kind) {
  if (state.artifacts.some((artifact) => artifact.path === filePath)) return;
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(ROOT, filePath);
  const content = fs.existsSync(absolute) ? fs.readFileSync(absolute) : path.relative(ROOT, absolute);
  state.artifacts.push({ path: filePath, kind, sha256: sha256(content) });
}

function findWorkspaceRoot(taskDir) {
  let current = path.dirname(path.resolve(taskDir));
  while (true) {
    if (fs.existsSync(path.join(current, 'team.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return ROOT;
}

function createStageCheckpoint(taskDir, graph, state, stage, checkpointPath) {
  const stageNodes = graph.nodes.filter((node) => node.stage === stage).map((node) => node.id);
  const already = state.checkpoints.some((checkpoint) => checkpoint.reason === `阶段 ${stage} 完成`);
  if (already || stageNodes.length === 0) return;
  if (!stageNodes.every((id) => state.nodes.find((node) => node.node_id === id)?.status === 'done')) return;
  const id = `cp-${String(state.checkpoints.length + 1).padStart(3, '0')}`;
  const rel = `state/checkpoints/${graph.task_id}/${id}.json`;
  const absolute = path.join(findWorkspaceRoot(taskDir), rel);
  writeJson(absolute, {
    task_id: graph.task_id,
    graph_id: graph.graph_id,
    stage,
    nodes_done: stageNodes,
    created_at: nowIso(),
  });
  state.checkpoints.push({
    id,
    created_at: nowIso(),
    path: rel,
    reason: `阶段 ${stage} 完成`,
    nodes_done: stageNodes,
  });
  for (const nodeId of stageNodes) {
    const node = state.nodes.find((item) => item.node_id === nodeId);
    if (node && !node.checkpoint_path) node.checkpoint_path = rel;
  }
}

export function planTask(options) {
  const cardPath = path.resolve(ROOT, options.card);
  const card = readJson(cardPath);
  const validation = validateCard(card, { requireSpec: options.requireSpec });
  if (!validation.ok) {
    return { ok: false, stage: 'validation', errors: validation.errors, warnings: validation.warnings };
  }
  const graph = buildGraphFromCard(card, { now: nowIso() });
  const graphValidation = validateGraph(graph);
  if (!graphValidation.ok) {
    return { ok: false, stage: 'graph', errors: graphValidation.errors, warnings: validation.warnings };
  }
  const routing = buildRoutingPlan(card, graph);
  const state = buildStateForGraph(card, graph);
  const taskDir = options.out ? resolveTaskDir(options.out) : path.join(ROOT, 'state', card.task_id);
  writeJson(taskPaths(taskDir).card, card);
  saveTask(taskDir, graph, state, routing);
  appendEvent(options.eventsFile, eventBase(card, state, null, 'plan', {
    evidence: [path.relative(ROOT, taskPaths(taskDir).graph)],
  }));
  return {
    ok: true,
    task_id: card.task_id,
    tier: card.tier,
    task_dir: path.relative(ROOT, taskDir),
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    stages: STAGE_ORDER.filter((stage) => graph.nodes.some((node) => node.stage === stage)),
    max_concurrency: graph.policy.max_concurrency,
    ready: state.resume.next_nodes,
    warnings: routing.warnings,
  };
}

export function validateTask(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const errors = [...validateGraph(task.graph).errors];
  const warnings = [];

  if (task.card.task_id !== task.graph.task_id) errors.push('card task_id != graph task_id');
  if (task.state.task_id !== task.graph.task_id) errors.push('state task_id != graph task_id');
  if (task.state.graph_id !== task.graph.graph_id) errors.push('state graph_id != graph graph_id');

  const graphIds = task.graph.nodes.map((node) => node.id).sort();
  const stateIds = task.state.nodes.map((node) => node.node_id).sort();
  if (JSON.stringify(graphIds) !== JSON.stringify(stateIds)) errors.push('graph/state node sets differ');
  const routeIds = task.routing.routes.map((route) => route.node_id).sort();
  if (JSON.stringify(graphIds) !== JSON.stringify(routeIds)) errors.push('graph/routing node sets differ');

  for (const node of task.graph.nodes) {
    const stateNode = task.state.nodes.find((item) => item.node_id === node.id);
    if (stateNode && stateNode.status !== node.status) {
      errors.push(`status drift on ${node.id}: graph=${node.status} state=${stateNode.status}`);
    }
    if (!TEAM_BY_ID.has(node.owner_role)) errors.push(`unknown owner_role: ${node.owner_role}`);
    if (node.approval_required && !task.card.approval?.required) {
      warnings.push(`${node.id} requires approval but card.approval.required=false`);
    }
    if (options.requireSpec) {
      const specPath = path.join(ROOT, 'specs', 'agents', `${node.owner_role}.spec.json`);
      if (!fs.existsSync(specPath)) errors.push(`${node.id} owner has no draft spec: ${node.owner_role}`);
    }
  }

  const perms = task.card.permissions ?? {};
  for (const key of ['allowed', 'denied', 'requires_approval']) {
    if (!Array.isArray(perms[key])) errors.push(`card permissions.${key} missing`);
  }
  if (Array.isArray(perms.allowed)) {
    for (const tool of perms.allowed) {
      if (HIGH_RISK.has(tool)) errors.push(`high-risk tool directly allowed: ${tool}`);
    }
  }
  if (task.routing.warnings?.length) warnings.push(...task.routing.warnings);

  return { ok: errors.length === 0, errors, warnings, task_id: task.card.task_id, status: task.state.status };
}

export function statusTask(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const byStatus = {};
  for (const node of task.state.nodes) byStatus[node.status] = (byStatus[node.status] ?? 0) + 1;
  return {
    task_id: task.card.task_id,
    title: task.card.title,
    tier: task.card.tier,
    status: task.state.status,
    current_phase: task.state.current_phase,
    nodes: task.state.nodes.length,
    by_status: byStatus,
    next_nodes: task.state.resume.next_nodes,
    safe_to_resume: task.state.resume.safe_to_resume,
    checkpoints: task.state.checkpoints.length,
    artifacts: task.state.artifacts.length,
    budgets: task.state.budgets,
  };
}

export function startNode(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const node = task.graph.nodes.find((item) => item.id === options.node);
  if (!node) return { ok: false, error: `unknown node: ${options.node}` };
  const stateNode = task.state.nodes.find((item) => item.node_id === node.id);
  if (stateNode.status === 'running' || stateNode.status === 'done') {
    return { ok: false, error: `node ${node.id} is already ${stateNode.status}` };
  }
  refreshReadiness(task.graph, task.state);
  if (stateNode.status !== 'ready') {
    return { ok: false, error: `node ${node.id} is ${stateNode.status}; dependencies not done` };
  }
  const running = task.state.nodes.filter((item) => item.status === 'running');
  const cap = task.graph.policy.max_concurrency ?? 1;
  if (running.length >= cap) {
    return {
      ok: false,
      error: `concurrency cap ${cap} reached; running: ${running.map((item) => item.node_id).join(', ')}`,
      concurrency: { cap, running: running.length },
    };
  }
  const budgetGuard = canStartNewNode(task.state.token_budget);
  if (!budgetGuard.allowed) {
    return { ok: false, error: budgetGuard.reason, budget: budgetGuard.budget };
  }
  const at = options.at ?? nowIso();
  stateNode.status = 'running';
  stateNode.attempts += 1;
  stateNode.started_at = at;
  stateNode.error = null;
  if (!stateNode.agent_id) stateNode.agent_id = node.owner_role;
  node.status = 'running';
  task.state.status = 'running';
  task.state.current_phase = node.stage;
  task.state.resume.safe_to_resume = false;
  task.state.resume.next_nodes = task.state.nodes.filter((item) => item.status === 'ready').map((item) => item.node_id);
  task.state.updated_at = at;
  saveTask(taskDir, task.graph, task.state, null);
  appendEvent(options.eventsFile, eventBase(task.card, task.state, node, 'start', { at }));
  return { ok: true, task_id: task.card.task_id, node: node.id, role: node.owner_role, status: 'running' };
}

export function completeNode(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const node = task.graph.nodes.find((item) => item.id === options.node);
  if (!node) return { ok: false, error: `unknown node: ${options.node}` };
  const stateNode = task.state.nodes.find((item) => item.node_id === node.id);
  if (stateNode.status !== 'running') {
    return { ok: false, error: `node ${node.id} is ${stateNode.status}; start it first` };
  }
  const at = options.at ?? nowIso();
  const started = stateNode.started_at ? Date.parse(stateNode.started_at) : null;
  const duration = started ? Math.max(0, Date.parse(at) - started) : null;
  const evidence = Array.isArray(options.evidence) && options.evidence.length ? options.evidence : node.outputs;

  stateNode.status = 'done';
  stateNode.ended_at = at;
  stateNode.artifacts = [...evidence];
  stateNode.error = null;
  if (options.handoff) stateNode.handoff = options.handoff;
  if (Array.isArray(options.contextFiles)) stateNode.context_files = options.contextFiles;
  if (Array.isArray(options.memoryHits)) stateNode.memory_hits = options.memoryHits;
  if (typeof options.workspace === 'string') stateNode.workspace = options.workspace;
  if (Number.isInteger(options.sandboxRuns) && options.sandboxRuns >= 0) stateNode.sandbox_runs = options.sandboxRuns;
  if (Number.isInteger(options.tokensUsed) && options.tokensUsed >= 0) {
    stateNode.tokens_used = options.tokensUsed;
    task.state.budgets.used_tokens += options.tokensUsed;
    if (task.state.token_budget) {
      recordTokens(task.state.token_budget, node.stage, options.tokensUsed);
    }
  }
  if (duration !== null) {
    task.state.budgets.used_minutes += Math.max(0, Math.round(duration / 60000));
  }
  for (const item of evidence) addArtifact(task.state, item, 'node-evidence');
  node.status = 'done';

  refreshReadiness(task.graph, task.state);
  for (const stage of STAGE_ORDER) createStageCheckpoint(taskDir, task.graph, task.state, stage);
  finalizeState(task.graph, task.state);
  saveTask(taskDir, task.graph, task.state, null);
  appendEvent(options.eventsFile, eventBase(task.card, task.state, node, 'complete', {
    at,
    duration_ms: duration,
    evidence,
    ...(Number.isInteger(options.tokensUsed) ? { tokens_used: options.tokensUsed } : {}),
    ...(options.handoff ? { handoff: options.handoff.next_action } : {}),
  }));
  return {
    ok: true,
    task_id: task.card.task_id,
    node: node.id,
    role: node.owner_role,
    duration_ms: duration,
    next_nodes: task.state.resume.next_nodes,
    task_status: task.state.status,
  };
}

export function failNode(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const node = task.graph.nodes.find((item) => item.id === options.node);
  if (!node) return { ok: false, error: `unknown node: ${options.node}` };
  const stateNode = task.state.nodes.find((item) => item.node_id === node.id);
  const at = options.at ?? nowIso();
  stateNode.status = 'failed';
  stateNode.ended_at = at;
  stateNode.error = options.error ?? 'failed without message';
  node.status = 'failed';
  finalizeState(task.graph, task.state);
  task.state.status = 'blocked';
  saveTask(taskDir, task.graph, task.state, null);
  appendEvent(options.eventsFile, eventBase(task.card, task.state, node, 'fail', {
    at,
    error: stateNode.error,
  }));
  return { ok: true, task_id: task.card.task_id, node: node.id, status: 'failed', task_status: task.state.status };
}

export function resumeTask(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const running = task.state.nodes.filter((node) => node.status === 'running');
  if (running.length && !options.force) {
    return {
      ok: false,
      error: `${running.length} node(s) still running; use --force to mark them blocked`,
      running: running.map((node) => node.node_id),
    };
  }
  if (running.length && options.force) {
    for (const node of running) {
      node.status = 'blocked';
      node.error = 'orphaned by crash recovery';
      node.ended_at = nowIso();
      const graphNode = task.graph.nodes.find((item) => item.id === node.node_id);
      if (graphNode) graphNode.status = 'blocked';
    }
  }
  refreshReadiness(task.graph, task.state);
  finalizeState(task.graph, task.state);
  if (task.state.nodes.some((node) => node.status === 'blocked' || node.status === 'failed')) {
    task.state.status = 'blocked';
  }
  saveTask(taskDir, task.graph, task.state, null);
  appendEvent(options.eventsFile, eventBase(task.card, task.state, null, 'resume', {
    next_nodes: task.state.resume.next_nodes,
    forced: Boolean(options.force),
  }));
  return {
    ok: true,
    task_id: task.card.task_id,
    status: task.state.status,
    next_nodes: task.state.resume.next_nodes,
    safe_to_resume: task.state.resume.safe_to_resume,
  };
}

export function requeueBlocked(options) {
  const taskDir = resolveTaskDir(options.task);
  const task = loadTask(taskDir);
  const blocked = task.state.nodes.filter((node) => node.status === 'blocked');
  for (const node of blocked) {
    node.status = 'pending';
    node.ended_at = null;
    node.error = options.reason ?? 'requeued after recovery';
    const graphNode = task.graph.nodes.find((item) => item.id === node.node_id);
    if (graphNode) graphNode.status = 'pending';
  }
  refreshReadiness(task.graph, task.state);
  task.state.status = 'pending';
  finalizeState(task.graph, task.state);
  if (task.state.nodes.some((node) => node.status === 'failed')) task.state.status = 'blocked';
  saveTask(taskDir, task.graph, task.state, null);
  appendEvent(options.eventsFile, eventBase(task.card, task.state, null, 'requeue', {
    requeued: blocked.map((node) => node.node_id),
    next_nodes: task.state.resume.next_nodes,
  }));
  return {
    ok: true,
    task_id: task.card.task_id,
    requeued: blocked.map((node) => node.node_id),
    next_nodes: task.state.resume.next_nodes,
    status: task.state.status,
  };
}

export function planFromCardObject(card, options = {}) {
  const temp = path.join(ROOT, 'state', '_intake', `${card.task_id}.card.json`);
  writeJson(temp, card);
  return planTask({ ...options, card: temp, out: options.out ?? path.join(ROOT, 'state', card.task_id) });
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item.startsWith('--')) {
      const key = item.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        if (key === 'evidence') {
          args.evidence = args.evidence ? [...args.evidence, next] : [next];
        } else {
          args[key] = next;
        }
        i += 1;
      } else {
        args[key] = true;
      }
    } else {
      args._.push(item);
    }
  }
  return args;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  let result;
  try {
    if (command === 'plan') {
      result = planTask({ card: args.card, out: args.out, requireSpec: Boolean(args['require-spec']) });
    } else if (command === 'validate') {
      result = validateTask({ task: args.task, requireSpec: Boolean(args['require-spec']) });
    } else if (command === 'status') {
      result = statusTask({ task: args.task });
    } else if (command === 'start') {
      result = startNode({ task: args.task, node: args.node });
    } else if (command === 'complete') {
      result = completeNode({ task: args.task, node: args.node, evidence: args.evidence });
    } else if (command === 'fail') {
      result = failNode({ task: args.task, node: args.node, error: args.error });
    } else if (command === 'resume') {
      result = resumeTask({ task: args.task, force: Boolean(args.force) });
    } else {
      result = { ok: false, error: `unknown command: ${command ?? '(none)'}` };
    }
  } catch (error) {
    result = { ok: false, error: error.message };
  }

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok === false) {
    console.error(result.error ?? result.errors?.join('\n') ?? 'failed');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}