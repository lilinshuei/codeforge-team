import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startNode } from './orchestrator.mjs';
import { appendEvent } from './observability.mjs';
import { canStartNewNode, budgetSummary } from './token-budget.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'concurrency-policy.v1.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function resolveTaskDir(input) {
  return path.isAbsolute(input) ? input : path.resolve(ROOT, input);
}

export function loadConcurrencyPolicy(file = POLICY_FILE) {
  return readJson(file);
}

function policyFromOptions(options = {}) {
  if (options.policy) return options.policy;
  if (options.policyFile) return loadConcurrencyPolicy(options.policyFile);
  return loadConcurrencyPolicy();
}

export function effectiveLimits(graph, tier, policy = loadConcurrencyPolicy()) {
  const tierPolicy = policy.by_tier[tier] ?? policy.by_tier.standard;
  const requestedSoft = graph.policy?.max_concurrency ?? tierPolicy.soft;
  const requestedHard = graph.policy?.hard_limit ?? tierPolicy.hard;
  const soft = Math.max(1, Math.min(requestedSoft, tierPolicy.soft, policy.layers.soft));
  const hard = Math.max(soft, Math.min(requestedHard, tierPolicy.hard, policy.layers.hard));
  return { soft, hard, certified: Math.min(tierPolicy.certified, policy.layers.certified), tier };
}

export function schedulerStatus(taskDirInput, options = {}) {
  const taskDir = resolveTaskDir(taskDirInput);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const state = readJson(path.join(taskDir, 'state.json'));
  const policy = policyFromOptions(options);
  const limits = effectiveLimits(graph, state.tier ?? readJson(path.join(taskDir, 'card.json')).tier, policy);
  const stateById = new Map(state.nodes.map((node) => [node.node_id, node]));
  const done = new Set(state.nodes.filter((node) => node.status === 'done').map((node) => node.node_id));
  const running = state.nodes.filter((node) => node.status === 'running').map((node) => node.node_id);
  const ready = state.nodes.filter((node) => node.status === 'ready').map((node) => node.node_id);
  const waiting = graph.nodes
    .filter((node) => stateById.get(node.id)?.status === 'pending')
    .map((node) => ({ node_id: node.id, missing: node.depends_on.filter((dep) => !done.has(dep)) }));
  const blocked = state.nodes.filter((node) => ['blocked', 'failed'].includes(node.status)).map((node) => node.node_id);
  const budgetGuard = canStartNewNode(state.token_budget);
  return {
    task_id: graph.task_id,
    status: state.status,
    limits,
    running,
    running_count: running.length,
    slots: Math.max(0, limits.soft - running.length),
    ready,
    waiting,
    blocked,
    budget: budgetSummary(state.token_budget),
    budget_guard: budgetGuard,
    dispatch_allowed: budgetGuard.allowed && running.length < limits.soft && ready.length > 0,
  };
}

export function dispatchNext(taskInput, options = {}) {
  const opts = typeof taskInput === 'string' ? options : taskInput;
  const taskDir = resolveTaskDir(typeof taskInput === 'string' ? taskInput : taskInput.task);
  let graph = readJson(path.join(taskDir, 'task-graph.json'));
  let state = readJson(path.join(taskDir, 'state.json'));
  const card = readJson(path.join(taskDir, 'card.json'));
  const policy = policyFromOptions(opts);
  const limits = effectiveLimits(graph, card.tier, policy);
  const max = Math.min(opts.max ?? limits.soft, limits.soft);
  const eventsFile = opts.eventsFile;
  const dispatched = [];
  let stopped = null;

  for (let round = 0; round < max; round += 1) {
    const status = schedulerStatus(taskDir, { policy });
    const budgetGuard = canStartNewNode(state.token_budget);
    if (!budgetGuard.allowed) {
      stopped = 'budget_exhausted';
      break;
    }
    if (status.running_count >= limits.soft) {
      stopped = 'soft_limit';
      break;
    }
    if (limits.soft > limits.hard) {
      stopped = 'hard_limit';
      break;
    }
    const candidates = status.ready;
    if (!candidates.length) {
      stopped = status.blocked.length ? 'blocked' : 'waiting';
      break;
    }

    const runningByStage = {};
    for (const nodeId of status.running) {
      const node = graph.nodes.find((item) => item.id === nodeId);
      if (node) runningByStage[node.stage] = (runningByStage[node.stage] ?? 0) + 1;
    }

    let picked = null;
    for (const nodeId of candidates) {
      const node = graph.nodes.find((item) => item.id === nodeId);
      if (!node) continue;
      const stageLimit = policy.by_stage[node.stage]?.soft ?? limits.soft;
      if ((runningByStage[node.stage] ?? 0) >= stageLimit) continue;
      picked = node;
      break;
    }
    if (!picked) {
      stopped = 'stage_limit';
      break;
    }

    const dedupeKey = opts.dedupeKey ? opts.dedupeKey(picked, { graph, state, card }) : null;
    if (dedupeKey && opts.dedupeSeen?.has(dedupeKey)) {
      appendEvent(eventsFile, {
        task_id: card.task_id,
        tier: card.tier,
        graph_id: graph.graph_id,
        node_id: picked.id,
        agent_id: picked.owner_role,
        event: 'dispatch-dedupe-blocked',
        status: 'blocked',
        at: opts.at ?? new Date().toISOString(),
        dedupe_key: dedupeKey,
      });
      stopped = 'dedupe_blocked';
      break;
    }

    const started = startNode({ task: taskDir, node: picked.id, eventsFile, at: opts.at });
    if (!started.ok) {
      stopped = started.error.includes('concurrency cap') ? 'orchestrator_cap' : 'start_failed';
      break;
    }
    dispatched.push({ node_id: picked.id, role_id: picked.owner_role, stage: picked.stage });
    if (dedupeKey && opts.dedupeSeen) opts.dedupeSeen.add(dedupeKey);
    runningByStage[picked.stage] = (runningByStage[picked.stage] ?? 0) + 1;
    appendEvent(eventsFile, {
      task_id: card.task_id,
      tier: card.tier,
      graph_id: graph.graph_id,
      node_id: picked.id,
      agent_id: picked.owner_role,
      event: 'schedule',
      status: 'running',
      at: opts.at ?? new Date().toISOString(),
      stage: picked.stage,
      soft_limit: limits.soft,
      hard_limit: limits.hard,
    });
    graph = readJson(path.join(taskDir, 'task-graph.json'));
    state = readJson(path.join(taskDir, 'state.json'));
  }

  const after = schedulerStatus(taskDir, { policy });
  return {
    ok: true,
    task_id: card.task_id,
    dispatched,
    stopped,
    limits,
    running_after: after.running_count,
    slots_after: after.slots,
    ready_after: after.ready,
    budget: after.budget,
  };
}

export function dispatchPlan(taskDir, options = {}) {
  const first = dispatchNext(taskDir, options);
  return {
    ...first,
    concurrency_observed: Math.max(first.running_after, first.dispatched.length),
  };
}