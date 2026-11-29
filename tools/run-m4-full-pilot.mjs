import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { planTask, validateTask } from './orchestrator.mjs';
import { dispatchNext, schedulerStatus } from './scheduler.mjs';
import { startNode, completeNode, failNode } from './orchestrator.mjs';
import { appendEvent } from './observability.mjs';
import { RuntimeRegistry } from './registry-runtime.mjs';
import { buildContextIndex, contextForNode } from './context-index.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TASK_ID = 'CF-2026-305';
const FIXED_AT = '2026-11-24T06:00:00.000Z';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function hashIfExists(file) {
  return fs.existsSync(file) ? sha256File(file) : null;
}

function atOffset(milliseconds) {
  return new Date(Date.parse(FIXED_AT) + milliseconds).toISOString();
}

function percentile(values, p) {
  const numbers = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!numbers.length) return null;
  return numbers[Math.max(0, Math.ceil((p / 100) * numbers.length) - 1)];
}

function makeCard(team, registry) {
  const ids = registry.agents.map((agent) => agent.id);
  if (ids.length !== 40 || new Set(ids).size !== 40) throw new Error('Registry v2 must project exactly 40 unique roles');
  return {
    schema: 'codeforge.task-card/v2',
    task_id: TASK_ID,
    title: 'M4 四十人满编调度与并发边界演练',
    requester: '项目主管',
    objective: '用本地合成状态机验证 40/40 角色进入计划、首批 8 并发、第 9 个拒绝、阶段波次、失败恢复、上下文注入和独立 Registry 16/17 配置边界。',
    scope: {
      in: [
        '40/40 角色进入 full tier 任务图',
        '本地调度器首批恰好 8 个节点',
        '第 9 个启动被 soft/cap 8 拒绝',
        'plan/build/review/gate/deliver 阶段波次',
        '一个合成节点失败后的显式恢复',
        '每角色上下文选择与 Spec 强制注入',
        '独立 Registry 8 许可演练与 16/17 配置探针'
      ],
      out: [
        '真实 LLM 推理或业务交付',
        '40 角色同时在线',
        '生产部署',
        'OS 级沙箱隔离',
        '真实 token、成本、API 配额或 P95 认证'
      ]
    },
    tier: 'full',
    tier_score: 18,
    dimensions: { scope: 3, parallelism: 3, deliverable: 3, risk: 3, ambiguity: 3, verification: 3 },
    deliverables: [
      '40 角色任务卡与任务图',
      '8 并发调度与第 9 个拒绝证据',
      '每角色绑定、排队、上下文与完成记录',
      '失败恢复记录',
      'Registry 16/17 配置探针',
      '满编演练与并发报告'
    ],
    acceptance: [
      '40/40 角色各有一个任务图节点',
      '首次派发恰好 8 个节点，第 9 个启动被拒绝',
      '任务卡与任务图 soft/hard 均为 8',
      '所有 40 节点最终 done，峰值 running 不超过 8',
      '失败节点显式恢复并以第二次尝试完成',
      'hard 16 仅由独立 Registry 探针接受，第 17 个许可被拒绝',
      '默认真实 Registry 不被演练改写，runtime_ready 不提升'
    ],
    constraints: [
      '所有节点执行来源为 synthetic，llm_calls=0',
      '不修改 M0-M3 与 M2 试点证据',
      '不把 hard 16 当作认证值或对外承诺',
      '不把 40 人进入计划说成 40 人同时在线',
      '本地 Registry 心跳不构成真实运行证据'
    ],
    risks: [
      '并发证据仅来自本地状态机，不是 LLM/API 负载',
      '上下文 token 数字为字节估算，不是真实计费',
      '合成故障恢复不等于生产事故覆盖'
    ],
    deadline: '2026-12-31',
    concurrency: { soft_limit: 8, hard_limit: 8 },
    token_budget: {
      total: 1000000,
      by_stage: { plan: 300000, build: 300000, gate: 150000, review: 50000, deliver: 100000 }
    },
    handoff: {
      required: true,
      schema: 'codeforge.handoff/v1',
      required_fields: ['decision', 'evidence', 'changed_files', 'risks', 'next_action']
    },
    routing: {
      lead: team.lead,
      groups: team.groups.map((group) => group.id),
      agents: ids
    },
    permissions: {
      allowed: ['browser', 'filesystem.read', 'filesystem.write', 'network'],
      denied: ['database.admin', 'database.write', 'filesystem.bulk_delete', 'secret.read', 'secret.write', 'system.settings_change'],
      requires_approval: ['database.migration', 'deployment.production', 'script.unknown']
    },
    evidence_required: ['任务卡与编队', '8 并发审计', '第 9 个拒绝', '40 角色完成记录', '失败恢复', '16/17 Registry 探针'],
    gates: ['plan', 'build', 'test', 'security', 'deliver'],
    approval: { required: true, approver: 'codeforge-team-lead', status: 'approved' },
    status: 'planned',
    created_at: FIXED_AT,
    updated_at: FIXED_AT
  };
}

function releaseBinding(registry, roleId, at, bindings) {
  const binding = bindings.get(roleId);
  if (!binding) return;
  const released = registry.release(roleId, binding.permit_id, { at });
  if (!released.ok) throw new Error(`release failed for ${roleId}: ${released.error.code}`);
  const unbound = registry.unbind(roleId, { taskId: binding.task_id, nodeId: binding.node_id });
  if (!unbound.ok) throw new Error(`unbind failed for ${roleId}: ${unbound.error.code}`);
  bindings.delete(roleId);
}

function attachRuntimeBindings(registry, dispatched, at, bindings) {
  for (const item of dispatched) {
    const bindingTaskId = `${TASK_ID}-NODE-${item.node_id}`;
    const heartbeat = registry.heartbeat(item.role_id, {
      heartbeatId: `hb-${TASK_ID}-${item.node_id}-${at}`,
      health: 'online',
      at
    });
    if (!heartbeat.ok) throw new Error(`heartbeat failed for ${item.role_id}: ${heartbeat.error.code}`);
    const bound = registry.bind(item.role_id, { taskId: bindingTaskId, nodeId: item.node_id, at });
    if (!bound.ok) throw new Error(`bind failed for ${item.role_id}: ${bound.error.code}`);
    const acquired = registry.acquire(item.role_id, {
      taskId: bindingTaskId,
      nodeId: item.node_id,
      permitId: `permit-${TASK_ID}-${item.node_id}-${at}`,
      at
    });
    if (!acquired.ok) throw new Error(`acquire failed for ${item.role_id}: ${acquired.error.code}`);
    bindings.set(item.role_id, { task_id: bindingTaskId, node_id: item.node_id, permit_id: acquired.permit.permit_id });
  }
}

function recoverSyntheticFailure(taskDir, nodeId, at, eventsFile, roleId) {
  const graphFile = path.join(taskDir, 'task-graph.json');
  const stateFile = path.join(taskDir, 'state.json');
  const graph = readJson(graphFile);
  const state = readJson(stateFile);
  const graphNode = graph.nodes.find((node) => node.id === nodeId);
  const stateNode = state.nodes.find((node) => node.node_id === nodeId);
  if (!graphNode || !stateNode || stateNode.status !== 'failed') throw new Error(`cannot recover ${nodeId}`);
  graphNode.status = 'ready';
  stateNode.status = 'ready';
  stateNode.ended_at = null;
  stateNode.error = null;
  state.status = 'running';
  state.resume.safe_to_resume = true;
  state.updated_at = at;
  writeJson(graphFile, graph);
  writeJson(stateFile, state);
  appendEvent(eventsFile, {
    task_id: TASK_ID,
    tier: 'full',
    graph_id: graph.graph_id,
    node_id: nodeId,
    agent_id: roleId,
    event: 'synthetic-recovery',
    status: 'ready',
    at,
    execution_source: 'synthetic',
    reason: 'manual synthetic recovery after injected local state-machine failure',
    previous_attempts: stateNode.attempts
  });
}

function runRegistryHardProbe(root, projectionFile, at) {
  const stateFile = path.join(root, 'state', 'm4', `${TASK_ID}-registry-hard16-probe.json`);
  fs.rmSync(stateFile, { force: true });
  fs.rmSync(`${stateFile}.lock`, { recursive: true, force: true });
  const registry = new RuntimeRegistry({ root, stateFile, projectionFile, maxActivePermits: 16, now: () => at });
  const projection = readJson(projectionFile);
  const accepted = [];
  let rejected = null;
  for (let index = 0; index < 17; index += 1) {
    const role = projection.agents[index];
    const taskId = `${TASK_ID}-PROBE-${index + 1}`;
    const heartbeat = registry.heartbeat(role.id, { heartbeatId: `probe-hb-${index + 1}`, at });
    const bound = registry.bind(role.id, { taskId, nodeId: `P${index + 1}`, at });
    if (!heartbeat.ok || !bound.ok) throw new Error(`probe setup failed for ${role.id}`);
    const acquired = registry.acquire(role.id, { taskId, nodeId: `P${index + 1}`, permitId: `probe-permit-${index + 1}`, at });
    if (acquired.ok) accepted.push({ role_id: role.id, permit_id: acquired.permit.permit_id });
    else rejected = { role_id: role.id, code: acquired.error.code, message: acquired.error.message };
  }
  const status = registry.status({ at });
  if (!status.ok) throw new Error('probe status failed');
  const report = {
    schema: 'codeforge.m4-registry-hard-probe/v1',
    task_id: TASK_ID,
    at,
    execution_source: 'synthetic',
    llm_calls: 0,
    purpose: 'Validate Registry configuration accepts 16 active permits and rejects the 17th; not scheduler or LLM certification.',
    state_file: path.relative(root, stateFile).replaceAll('\\', '/'),
    state_sha256: sha256File(stateFile),
    configured_max_active_permits: 16,
    accepted_count: accepted.length,
    accepted,
    rejected,
    summary: status.summary,
    runtime_ready: status.summary.runtime_ready,
    production_ready: false,
    certified_concurrency: 8,
    hard_16_certified: false
  };
  writeJson(path.join(root, 'pilots', 'm4', 'full', 'registry-hard16-probe.json'), report);
  return report;
}

export function runFullPilot(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const teamFile = path.join(root, 'team.json');
  const projectionFile = path.join(root, 'specs', 'agent-registry.v2.json');
  const team = readJson(teamFile);
  const registryProjection = readJson(projectionFile);
  const card = makeCard(team, registryProjection);
  const fullDir = path.join(root, 'pilots', 'm4', 'full');
  const cardFile = path.join(fullDir, 'card.json');
  const taskDir = path.join(root, 'state', 'm4', TASK_ID);
  const eventsFile = path.join(fullDir, 'events.jsonl');
  const runtimeRegistryFile = path.join(root, 'state', 'm4', `${TASK_ID}-runtime-registry.json`);
  const defaultRegistryFile = path.join(root, 'state', 'registry-runtime', 'registry.json');
  const defaultRegistryHashBefore = hashIfExists(defaultRegistryFile);

  fs.mkdirSync(fullDir, { recursive: true });
  writeJson(cardFile, card);
  fs.rmSync(taskDir, { recursive: true, force: true });
  fs.rmSync(eventsFile, { force: true });
  fs.rmSync(runtimeRegistryFile, { force: true });
  fs.rmSync(`${runtimeRegistryFile}.lock`, { recursive: true, force: true });

  const policyFile = path.join(root, 'specs', 'concurrency-policy.v2.json');
  const planned = planTask({ card: cardFile, out: taskDir, eventsFile });
  if (!planned.ok) throw new Error(`plan failed: ${planned.errors.join('; ')}`);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  if (graph.nodes.length !== 40) throw new Error(`expected 40 nodes, got ${graph.nodes.length}`);

  const registry = new RuntimeRegistry({
    root,
    stateFile: runtimeRegistryFile,
    projectionFile,
    maxActivePermits: 8,
    now: () => FIXED_AT
  });
  const bindings = new Map();
  const dispatchSamples = [];
  const peakSamples = [];
  let clock = 0;
  const dispatch = (max = 8) => {
    const beforeCpu = process.cpuUsage();
    const beforeMemory = process.memoryUsage().rss;
    const started = performance.now();
    const at = atOffset(clock);
    const result = dispatchNext(taskDir, { max, policyFile, eventsFile, at });
    const elapsed = performance.now() - started;
    const cpu = process.cpuUsage(beforeCpu);
    const memory = process.memoryUsage().rss;
    attachRuntimeBindings(registry, result.dispatched, at, bindings);
    const status = schedulerStatus(taskDir, { policyFile });
    peakSamples.push(status.running_count);
    dispatchSamples.push({
      at,
      requested_max: max,
      dispatched: result.dispatched.map((item) => item.node_id),
      dispatched_count: result.dispatched.length,
      running_after: result.running_after,
      ready_after: result.ready_after,
      stopped: result.stopped,
      dispatch_ms: Number(elapsed.toFixed(3)),
      cpu_ms: Number(((cpu.user + cpu.system) / 1000).toFixed(3)),
      rss_mb: Number((memory / 1024 / 1024).toFixed(2)),
      rss_delta_mb: Number(((memory - beforeMemory) / 1024 / 1024).toFixed(2))
    });
    clock += 60000;
    return result;
  };

  const first = dispatch(8);
  if (first.dispatched.length !== 8 || first.running_after !== 8) throw new Error('first dispatch did not produce exactly 8 running nodes');
  const ninthNode = first.ready_after[0];
  const ninthGraphNode = graph.nodes.find((node) => node.id === ninthNode);
  const ninth = startNode({ task: taskDir, node: ninthNode, eventsFile, at: atOffset(clock) });
  appendEvent(eventsFile, {
    task_id: TASK_ID,
    tier: 'full',
    graph_id: graph.graph_id,
    node_id: ninthNode,
    agent_id: ninthGraphNode.owner_role,
    event: 'ninth-start-rejected',
    status: 'rejected',
    at: atOffset(clock),
    execution_source: 'synthetic',
    result: ninth
  });
  clock += 60000;

  const contextIndex = buildContextIndex({ root, write: false, schema: 'codeforge.context-index/v1', version: '1.0.0' });
  const specPathByRole = new Map(registryProjection.agents.map((agent) => [agent.id, agent.spec_path]));
  const contextByNode = new Map();
  const failureRole = 'frontend-engineer';
  let failureInjected = false;
  let recovered = false;
  let completions = 0;
  const failureEvidence = [];
  const stageObservations = [];

  for (let iteration = 0; iteration < 200; iteration += 1) {
    const state = readJson(path.join(taskDir, 'state.json'));
    const running = state.nodes.filter((node) => node.status === 'running');
    if (!running.length) {
      if (state.nodes.every((node) => node.status === 'done')) break;
      const next = dispatch(8);
      if (!next.dispatched.length) throw new Error(`scheduler stopped without completion: ${next.stopped}`);
      continue;
    }
    const stateNode = running[0];
    const node = graph.nodes.find((item) => item.id === stateNode.node_id);
    const at = atOffset(clock);
    if (node.owner_role === failureRole && !failureInjected) {
      const failed = failNode({ task: taskDir, node: node.id, eventsFile, at, error: 'injected synthetic local failure for recovery drill' });
      if (!failed.ok) throw new Error(`injected failure failed: ${failed.error}`);
      releaseBinding(registry, node.owner_role, at, bindings);
      failureInjected = true;
      failureEvidence.push({ node_id: node.id, role_id: node.owner_role, at, event: 'failed', attempts: stateNode.attempts });
      clock += 60000;
      const recoveredAt = atOffset(clock);
      recoverSyntheticFailure(taskDir, node.id, recoveredAt, eventsFile, node.owner_role);
      recovered = true;
      failureEvidence.push({ node_id: node.id, role_id: node.owner_role, at: recoveredAt, event: 'recovered-to-ready', attempts: stateNode.attempts });
      const restarted = dispatch(8);
      if (!restarted.dispatched.some((item) => item.node_id === node.id)) throw new Error('recovered node was not restarted');
      continue;
    }

    const context = contextForNode(contextIndex, node, {
      limit: 3,
      maxSelected: 6,
      mandatory: [
        specPathByRole.get(node.owner_role),
        'specs/permission-matrix.json',
        'specs/concurrency-policy.v2.json',
        'specs/m4/concurrency-policy.v3.json'
      ]
    });
    contextByNode.set(node.id, context);
    const handoff = {
      decision: 'synthetic-node-completed',
      evidence: node.outputs,
      changed_files: [],
      risks: ['synthetic execution; no real LLM or business artifact'],
      next_action: 'continue local state-machine wave'
    };
    const completed = completeNode({
      task: taskDir,
      node: node.id,
      eventsFile,
      at,
      evidence: node.outputs,
      handoff,
      contextFiles: context.selected.map((item) => item.path),
      memoryHits: [],
      tokensUsed: 0
    });
    if (!completed.ok) throw new Error(`completion failed for ${node.id}: ${completed.error}`);
    releaseBinding(registry, node.owner_role, at, bindings);
    completions += 1;
    clock += 60000;
    stageObservations.push({ node_id: node.id, role_id: node.owner_role, stage: node.stage, at, running_before: running.length });
    const next = dispatch(8);
    if (next.dispatched.length === 0 && completions < 40 && !next.stopped.includes('waiting')) {
      throw new Error(`unexpected dispatch stop: ${next.stopped}`);
    }
  }

  const finalState = readJson(path.join(taskDir, 'state.json'));
  const finalGraph = readJson(path.join(taskDir, 'task-graph.json'));
  const validation = validateTask({ task: taskDir });
  const events = fs.readFileSync(eventsFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const starts = events.filter((event) => event.event === 'start');
  const ends = new Map(events.filter((event) => event.event === 'complete').map((event) => [event.node_id, Date.parse(event.at)]));
  const roleRows = finalGraph.nodes.map((node) => {
    const stateNode = finalState.nodes.find((item) => item.node_id === node.id);
    const start = starts.find((event) => event.node_id === node.id);
    const dependencies = node.depends_on.length
      ? Math.max(...node.depends_on.map((dep) => ends.get(dep) ?? Date.parse(FIXED_AT)))
      : Date.parse(FIXED_AT);
    const startedAt = start ? Date.parse(start.at) : null;
    const context = contextByNode.get(node.id);
    return {
      node_id: node.id,
      role_id: node.owner_role,
      stage: node.stage,
      status: stateNode.status,
      attempts: stateNode.attempts,
      ready_at: new Date(dependencies).toISOString(),
      started_at: start?.at ?? null,
      ended_at: stateNode.ended_at,
      queue_wait_ms: startedAt === null ? null : Math.max(0, startedAt - dependencies),
      context_files: stateNode.context_files ?? [],
      context_selected_bytes: context?.savings.selected_bytes ?? null,
      context_saved_pct: context?.savings.saved_pct ?? null,
      context_token_estimate: context?.savings.tokens_selected_estimate ?? null,
      tokens_used: 0,
      execution_source: 'synthetic'
    };
  });

  const runtimeStatus = registry.status({ at: atOffset(clock) });
  const hardProbe = runRegistryHardProbe(root, projectionFile, atOffset(clock));
  const defaultRegistryHashAfter = hashIfExists(defaultRegistryFile);
  const report = {
    schema: 'codeforge.m4-full-pilot-report/v1',
    task_id: TASK_ID,
    generated_at: new Date().toISOString(),
    execution_source: 'synthetic',
    scope: 'local',
    llm_calls: 0,
    real_business_delivery: false,
    certified_concurrency: 8,
    soft: 8,
    task_graph_hard: 8,
    m4_hard_configuration: 16,
    hard_16_certified: false,
    organization: {
      roles_total: 40,
      roles_planned: finalGraph.nodes.length,
      unique_roles: new Set(finalGraph.nodes.map((node) => node.owner_role)).size,
      groups: team.groups.map((group) => ({ id: group.id, roles: 1 + group.members.length }))
    },
    first_dispatch: {
      dispatched: first.dispatched.map((item) => ({ node_id: item.node_id, role_id: item.role_id, stage: item.stage })),
      count: first.dispatched.length,
      running_after: first.running_after,
      ready_after: first.ready_after
    },
    ninth_start_rejection: {
      node_id: ninthNode,
      role_id: ninthGraphNode.owner_role,
      ok: ninth.ok,
      error: ninth.error ?? null,
      concurrency: ninth.concurrency ?? null
    },
    completion: {
      completed_nodes: finalState.nodes.filter((node) => node.status === 'done').length,
      total_nodes: finalState.nodes.length,
      task_status: finalState.status,
      peak_running: Math.max(...peakSamples),
      min_running_after_dispatch: Math.min(...dispatchSamples.map((sample) => sample.running_after)),
      failure_injected: failureInjected,
      recovered,
      failure_evidence: failureEvidence,
      validation
    },
    concurrency: {
      samples: dispatchSamples,
      dispatch_p50_ms: percentile(dispatchSamples.map((sample) => sample.dispatch_ms), 50),
      dispatch_p95_ms: percentile(dispatchSamples.map((sample) => sample.dispatch_ms), 95),
      peak_rss_mb: Math.max(...dispatchSamples.map((sample) => sample.rss_mb)),
      queue_wait_p95_ms: percentile(roleRows.map((row) => row.queue_wait_ms), 95),
      note: 'CPU/RSS/dispatch/queue values are synthetic local state-machine timings, not real Agent P95 or capacity certification.'
    },
    stages: Object.fromEntries(['plan', 'build', 'review', 'gate', 'deliver'].map((stage) => {
      const rows = roleRows.filter((row) => row.stage === stage);
      return [stage, {
        nodes: rows.length,
        first_start: rows.length ? rows.map((row) => row.started_at).sort()[0] : null,
        last_end: rows.length ? rows.map((row) => row.ended_at).sort().at(-1) : null,
        peak_stage_running: Math.max(0, ...stageObservations.filter((row) => row.stage === stage).map((row) => roleRows.filter((candidate) => candidate.stage === stage && candidate.started_at <= row.at && candidate.ended_at >= row.at).length))
      }];
    })),
    context: {
      index_file_count: contextIndex.file_count,
      index_total_bytes: contextIndex.total_bytes,
      selected_files_per_node: roleRows.map((row) => row.context_files.length),
      selected_bytes_total: roleRows.reduce((sum, row) => sum + (row.context_selected_bytes ?? 0), 0),
      token_estimate_total: roleRows.reduce((sum, row) => sum + (row.context_token_estimate ?? 0), 0),
      mandatory_spec_injected_all: roleRows.every((row) => row.context_files.includes(specPathByRole.get(row.role_id))),
      note: 'Byte/4 token values are estimates only; no host usage is available.'
    },
    runtime_registry: {
      state_file: path.relative(root, runtimeRegistryFile).replaceAll('\\', '/'),
      state_sha256: sha256File(runtimeRegistryFile),
      max_active_permits: 8,
      summary: runtimeStatus.summary,
      runtime_ready: runtimeStatus.summary.runtime_ready,
      default_registry_unchanged: defaultRegistryHashBefore === defaultRegistryHashAfter,
      note: 'Separate synthetic local registry; heartbeat/bind/acquire/release are not real host evidence.'
    },
    hard_configuration_probe: hardProbe,
    roles: roleRows,
    evidence: {
      card: path.relative(root, cardFile).replaceAll('\\', '/'),
      card_sha256: sha256File(cardFile),
      task_graph: path.relative(root, path.join(taskDir, 'task-graph.json')).replaceAll('\\', '/'),
      task_graph_sha256: sha256File(path.join(taskDir, 'task-graph.json')),
      state: path.relative(root, path.join(taskDir, 'state.json')).replaceAll('\\', '/'),
      state_sha256: sha256File(path.join(taskDir, 'state.json')),
      events: path.relative(root, eventsFile).replaceAll('\\', '/'),
      events_sha256: sha256File(eventsFile),
      events_count: events.length
    },
    limitations: [
      '40/40 进入计划，不是 40 人同时在线。',
      '8 并发是本地合成调度器证据，不是真实 LLM/API 负载。',
      'hard 16 只证明独立 Registry 配置边界，未认证。',
      'M3 hard 12 历史口径保留；M4 hard 16 不回溯改写 M3。',
      '所有 token、上下文节省、CPU/RSS 与时间为本地估算或合成时钟。',
      'G3-R/G4-R、真实业务验收、OS 级隔离与生产容量均未通过。'
    ]
  };

  const checks = [
    { id: 'roles-40', ok: report.organization.roles_planned === 40 && report.organization.unique_roles === 40 },
    { id: 'first-dispatch-8', ok: first.dispatched.length === 8 && first.running_after === 8 },
    { id: 'ninth-rejected', ok: ninth.ok === false && ninth.error?.includes('concurrency cap 8 reached') === true },
    { id: 'card-graph-cap-8', ok: card.concurrency.soft_limit === 8 && card.concurrency.hard_limit === 8 && graph.policy.max_concurrency === 8 && graph.policy.hard_limit === 8 },
    { id: 'all-40-done', ok: report.completion.completed_nodes === 40 && finalState.status === 'done' },
    { id: 'peak-at-most-8', ok: report.completion.peak_running <= 8 },
    { id: 'failure-recovered', ok: failureInjected && recovered && roleRows.find((row) => row.role_id === failureRole)?.attempts === 2 },
    { id: 'context-spec-injected', ok: report.context.mandatory_spec_injected_all },
    { id: 'hard16-accepts-16', ok: hardProbe.accepted_count === 16 },
    { id: 'hard17-rejected', ok: hardProbe.rejected?.code === 'concurrency-cap' },
    { id: 'default-registry-unchanged', ok: defaultRegistryHashBefore === defaultRegistryHashAfter },
    { id: 'runtime-ready-zero', ok: runtimeStatus.summary.runtime_ready === 0 && hardProbe.runtime_ready === 0 },
    { id: 'task-valid', ok: validation.ok === true }
  ];
  const verification = {
    schema: 'codeforge.m4-full-pilot-verification/v1',
    task_id: TASK_ID,
    checked_at: new Date().toISOString(),
    checks,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length,
    ok: checks.every((check) => check.ok),
    note: 'Local synthetic verification only; no G4-R claim.'
  };
  writeJson(path.join(fullDir, 'full-pilot-report.json'), report);
  writeJson(path.join(fullDir, 'concurrency-report.json'), {
    schema: 'codeforge.m4-concurrency-report/v1',
    task_id: TASK_ID,
    execution_source: 'synthetic',
    llm_calls: 0,
    certified: 8,
    soft: 8,
    task_graph_hard: 8,
    m4_hard_configuration: 16,
    hard_limit_exercised_in_scheduler: false,
    first_dispatch_count: first.dispatched.length,
    rejected_ninth: report.ninth_start_rejection,
    peak_running: report.completion.peak_running,
    dispatch_p95_ms: report.concurrency.dispatch_p95_ms,
    peak_rss_mb: report.concurrency.peak_rss_mb,
    queue_wait_p95_ms: report.concurrency.queue_wait_p95_ms,
    registry_hard16_probe: {
      accepted: hardProbe.accepted_count,
      rejected: hardProbe.rejected,
      certified: false
    },
    note: 'Local state-machine and Registry permit evidence only; no real LLM/API load or production capacity claim.'
  });
  writeJson(path.join(fullDir, 'verification.json'), verification);
  const markdown = `# M4 满编演练报告

- 任务：${TASK_ID}
- 执行来源：synthetic / local
- 真实 LLM 调用：0
- 真实业务交付：否
- 验证：${verification.passed}/${checks.length} 通过，${verification.failed} 失败

## 结果

| 指标 | 结果 |
|---|---:|
| 进入计划的角色 | 40/40 |
| 首次派发 | ${first.dispatched.length} |
| 第 9 个启动 | 拒绝（cap 8） |
| 最终完成节点 | ${report.completion.completed_nodes}/40 |
| 峰值 running | ${report.completion.peak_running} |
| 合成故障恢复 | ${recovered ? '成功' : '未完成'} |
| Spec 强制注入 | ${report.context.mandatory_spec_injected_all ? '40/40' : '未全通过'} |
| Registry hard 16 探针 | 接受 ${hardProbe.accepted_count}，第 17 个拒绝 |
| runtime_ready | ${runtimeStatus.summary.runtime_ready} |

## 口径

Task Card/Graph 的 soft/hard 均为 8。M3 的 hard 12 历史口径不变；M4 的 hard 16 只用于独立 Registry 配置探针，未认证，不是调度目标或真实 LLM 并发承诺。40/40 进入计划不等于 40 人同时在线。

CPU/RSS、调度耗时、排队时间、上下文字节与 token 均为本地合成或估算值。默认真实 Registry 未被改写。G3-R/G4-R、生产容量、OS 级隔离和真实业务验收均未通过。

## 可复现入口

\`\`\`text
node tools/run-m4-full-pilot.mjs
node --test tools/test-m4-full-pilot.test.mjs
\`\`\`

完整证据见 \`full-pilot-report.json\`、\`concurrency-report.json\`、\`registry-hard16-probe.json\`、\`verification.json\` 与 \`events.jsonl\`。
`;
  fs.writeFileSync(path.join(fullDir, 'REPORT.md'), markdown, 'utf8');
  return { ok: verification.ok, task_id: TASK_ID, task_dir: path.relative(root, taskDir), verification, report };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const result = runFullPilot();
    console.log(JSON.stringify({
      ok: result.ok,
      task_id: result.task_id,
      task_dir: result.task_dir,
      verification: result.verification,
      report: 'pilots/m4/full/full-pilot-report.json'
    }, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  }
}
