import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { planTask, startNode, completeNode, validateTask, validateCard } from './orchestrator.mjs';
import { readEvents, summarizeEvents } from './observability.mjs';
import {
  buildContextIndex,
  selectContext,
  CONTEXT_INDEX_V1_FILE,
} from './context-index.mjs';
import {
  loadMemory,
  writeMemory,
  validateMemoryEntry,
  searchMemory,
  memorySummary,
} from './memory.mjs';
import { authorize, readAudit, auditSummary } from './permission-gate.mjs';
import {
  createWorkspace,
  workspaceDiff,
  mergeWorkspace,
  workspacePath,
} from './worktree.mjs';
import { runSandboxed, readSandboxAudit } from './sandbox.mjs';
import { createNodeCheckpoint, verifyNodeCheckpoints } from './checkpoint.mjs';
import { createHandoff, validateHandoff } from './handoff.mjs';
import {
  loadConcurrencyPolicy,
  effectiveLimits,
  schedulerStatus,
  dispatchNext,
} from './scheduler.mjs';
import {
  createTokenBudget,
  recordTokens,
  evaluateBudget,
  canStartNewNode,
  contextLimitForBudget,
  budgetSummary,
} from './token-budget.mjs';
import {
  runGates,
  runGate,
  loadTaskContext,
  validateGateReport,
  loadQualityGatePolicy,
} from './quality-gate.mjs';
import {
  runRepairCase,
  summarizeRepairs,
  loadAutoRepairPolicy,
  FAULT_IDS,
} from './auto-repair.mjs';
import { routeRoleDynamic, loadRouting } from './model-router.mjs';
import { dedupePair, loadDedupePolicy, validateDedupeResult } from './dedupe.mjs';
import {
  createRoiRecord,
  validateRoiRecord,
  summarizeRoi,
  writeRoiLedger,
  loadRoiPolicy,
} from './roi.mjs';
import {
  scoreTask,
  scoreRoles,
  roleStatsForTask,
  loadEvaluatorPolicy,
  loadTeamRoles,
  validateEvaluation,
} from './evaluator.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPORT_FILE = path.join(ROOT, 'pilots', 'report-m3.json');
const CARD_301 = path.join(ROOT, 'pilots', 'm3', 'cards', 'CF-2026-301.json');
const CARD_302 = path.join(ROOT, 'pilots', 'm3', 'cards', 'CF-2026-302.json');
const CARD_303 = path.join(ROOT, 'pilots', 'm3', 'cards', 'CF-2026-303.json');
const CARD_LAB = path.join(ROOT, 'pilots', 'm3', 'repair', 'lab-card.json');
const CARD_304 = path.join(ROOT, 'pilots', 'm3', 'dedupe', 'CF-2026-304.json');
const CONCURRENCY_V2 = path.join(ROOT, 'specs', 'concurrency-policy.v2.json');
const SANDBOX_V2 = path.join(ROOT, 'specs', 'sandbox-policy.v2.json');
const ROUTING_V2 = path.join(ROOT, 'specs', 'model-routing.v2.json');
const EFFICIENCY_PROFILE = path.join(ROOT, 'specs', 'efficiency-profile.v1.json');

const M3_STATE = path.join(ROOT, 'state', 'm3');
const M3_TASKS = path.join(M3_STATE, 'tasks');
const M3_WORKSPACES = path.join(M3_STATE, 'workspaces');
const M3_WORKSPACE_REL = 'state/m3/workspaces';
const M3_MERGE = path.join(M3_STATE, 'merge');
const M3_EVENTS = path.join(M3_STATE, 'events.jsonl');
const M3_PERMISSION_AUDIT = 'state/m3/audit/permission.jsonl';
const M3_REPAIR_EVENTS = path.join(M3_STATE, 'repair', 'events.jsonl');

const M3_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'evidence');
const ROUTING_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'routing');
const DEDUPE_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'dedupe', 'decisions');
const EVALUATOR_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'evaluator');
const ROI_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'roi');
const EFFICIENCY_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'efficiency');
const REPAIR_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'repair', 'cases');
const REPAIR_FIXTURES = path.join(ROOT, 'pilots', 'm3', 'repair', 'fixtures');
const PRESSURE_EVIDENCE = path.join(ROOT, 'pilots', 'm3', 'pressure.json');

const checks = [];
function check(id, passed, detail) {
  const entry = { id, passed: Boolean(passed), detail: String(detail ?? '') };
  checks.push(entry);
  return entry.passed;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function relative(file) {
  return path.relative(ROOT, file).replaceAll('\\', '/');
}

function copyFile(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function resetM3() {
  fs.rmSync(M3_STATE, { recursive: true, force: true });
  for (const taskId of ['CF-2026-301', 'CF-2026-302', 'CF-2026-303', 'CF-2026-390']) {
    fs.rmSync(path.join(ROOT, 'state', 'checkpoints', taskId), { recursive: true, force: true });
  }
  for (const dir of [
    M3_EVIDENCE,
    ROUTING_EVIDENCE,
    DEDUPE_EVIDENCE,
    EVALUATOR_EVIDENCE,
    ROI_EVIDENCE,
    EFFICIENCY_EVIDENCE,
    REPAIR_EVIDENCE,
    REPAIR_FIXTURES,
  ]) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.rmSync(PRESSURE_EVIDENCE, { force: true });
  for (const dir of [
    M3_TASKS,
    M3_WORKSPACES,
    M3_MERGE,
    M3_EVIDENCE,
    ROUTING_EVIDENCE,
    DEDUPE_EVIDENCE,
    EVALUATOR_EVIDENCE,
    ROI_EVIDENCE,
    EFFICIENCY_EVIDENCE,
    REPAIR_EVIDENCE,
    REPAIR_FIXTURES,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const profile = readJson(EFFICIENCY_PROFILE);
const concurrencyPolicy = loadConcurrencyPolicy(CONCURRENCY_V2);
const gatePolicy = loadQualityGatePolicy();
const repairPolicy = loadAutoRepairPolicy();
const dedupePolicy = loadDedupePolicy();
const evaluatorPolicy = loadEvaluatorPolicy();
const roiPolicy = loadRoiPolicy();
const teamRoles = loadTeamRoles();
const routingV2 = loadRouting(ROUTING_V2);

function taskDirOf(taskId) {
  return path.join(M3_TASKS, taskId);
}

function evidenceDirOf(taskId) {
  const dir = path.join(M3_EVIDENCE, taskId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function evidencePathOf(taskId, nodeId) {
  return path.join(M3_EVIDENCE, taskId, `${nodeId}.json`);
}

function handoffPathOf(taskId, nodeId) {
  return path.join(M3_EVIDENCE, taskId, `${nodeId}-handoff.json`);
}

function mandatoryFor(stage) {
  return profile.mandatory_by_stage?.[stage] ?? [];
}

function stageBaseline(stage) {
  return profile.baseline.m2_stage_baseline_tokens?.[stage] ?? 0;
}

function nodeArtifactRel(node) {
  return `${node.stage}/${node.id}-${node.owner_role}.md`;
}

function createNodeWorkspace(taskId, node) {
  const created = createWorkspace({
    workspaceRoot: M3_WORKSPACE_REL,
    taskId,
    nodeId: node.id,
    roleId: node.owner_role,
  });
  const artifactRel = nodeArtifactRel(node);
  const artifactAbs = path.join(created.dir, artifactRel);
  fs.mkdirSync(path.dirname(artifactAbs), { recursive: true });
  const body = [
    `# ${node.id} · ${node.owner_role}`,
    '',
    `- task: ${taskId}`,
    `- stage: ${node.stage}`,
    `- title: ${node.title}`,
    `- synthetic: true`,
    `- note: M3 本地合成执行记录，不包含真实 LLM 输出`,
    '',
    '## outputs',
    ...(node.outputs ?? []).map((item) => `- ${item}`),
    '',
  ].join('\n');
  fs.writeFileSync(artifactAbs, body, 'utf8');
  const diff = workspaceDiff(created.dir);
  return {
    dir: created.dir,
    rel: relative(created.dir),
    artifactRel,
    artifactAbs,
    diff,
  };
}

function selectNodeContext(index, node) {
  const selection = selectContext(index, node, {
    limit: profile.limits.search_hits,
    maxSelected: profile.limits.max_selected_files,
    mandatory: mandatoryFor(node.stage),
    exclude: node.stage === 'plan' ? ['tools/'] : [],
  });
  const selectedBytes = selection.selected.reduce((sum, item) => sum + item.bytes, 0);
  return {
    ...selection,
    estimated_tokens: Math.ceil(selectedBytes / profile.baseline.bytes_per_token) + profile.limits.node_overhead_tokens,
  };
}

function memoryHitsFor(memories, node) {
  const query = `${node.title} ${node.owner_role} ${node.outputs.join(' ')} ${node.stage}`;
  return searchMemory(memories, query, { limit: 3 });
}

function completeWithEvidence(taskId, node, index, memories) {
  const context = selectNodeContext(index, node);
  const memoryHits = memoryHitsFor(memories, node);
  const workspace = createNodeWorkspace(taskId, node);
  const evidenceFile = evidencePathOf(taskId, node.id);
  const handoffFile = handoffPathOf(taskId, node.id);
  const downstream = (() => {
    const graph = readJson(path.join(taskDirOf(taskId), 'task-graph.json'));
    return graph.nodes.filter((item) => item.depends_on.includes(node.id)).map((item) => item.id);
  })();
  const handoff = createHandoff({
    node_id: node.id,
    role_id: node.owner_role,
    decision: `完成 ${node.title}；M3 合成执行，不调用真实 LLM。`,
    evidence: [relative(evidenceFile), `${workspace.rel}/${workspace.artifactRel}`],
    changed_files: workspace.diff.changed.map((file) => `${workspace.rel}/${file}`),
    risks: [
      '合成执行证据，不代表真实 Agent 业务交付',
      '目录工作区隔离，不是 OS 级沙箱',
    ],
    next_action: downstream.length
      ? `继续下游节点：${downstream.join(', ')}`
      : '任务完成，进入门禁与交付验收',
    tokens_used: context.estimated_tokens,
  });
  const evidence = {
    schema: 'codeforge.m3-node-evidence/v1',
    task_id: taskId,
    node_id: node.id,
    role_id: node.owner_role,
    stage: node.stage,
    title: node.title,
    context: {
      query: context.query,
      files: context.selected.map((item) => ({
        path: item.path,
        bytes: item.bytes,
        score: item.score,
        reason: item.reason,
        mandatory: Boolean(item.mandatory),
      })),
      mandatory: context.mandatory,
      missed: context.missed,
      savings: context.savings,
    },
    memory_hits: memoryHits.map((item) => item.id),
    workspace: {
      path: workspace.rel,
      artifact: `${workspace.rel}/${workspace.artifactRel}`,
      diff: {
        added: workspace.diff.added,
        modified: workspace.diff.modified,
        deleted: workspace.diff.deleted,
        changed: workspace.diff.changed,
      },
    },
    execution: {
      synthetic: true,
      llm_calls: 0,
      note: '本地状态机与文件证据；没有真实 LLM 推理或业务代码生成',
    },
    tokens: {
      used: context.estimated_tokens,
      baseline_m2_stage: stageBaseline(node.stage),
      bytes_per_token: profile.baseline.bytes_per_token,
      overhead: profile.limits.node_overhead_tokens,
    },
    created_at: new Date().toISOString(),
  };
  writeJson(evidenceFile, evidence);
  writeJson(handoffFile, handoff);

  const completed = completeNode({
    task: taskDirOf(taskId),
    node: node.id,
    evidence: [relative(evidenceFile), relative(handoffFile)],
    handoff,
    tokensUsed: context.estimated_tokens,
    contextFiles: context.selected.map((item) => item.path),
    memoryHits: memoryHits.map((item) => item.id),
    workspace: workspace.rel,
    sandboxRuns: 0,
    eventsFile: M3_EVENTS,
  });
  if (!completed.ok) throw new Error(`completeNode ${taskId}/${node.id} failed: ${completed.error}`);
  const checkpoint = createNodeCheckpoint(taskDirOf(taskId), node.id);
  if (!checkpoint.ok) throw new Error(`checkpoint ${taskId}/${node.id} failed: ${checkpoint.error}`);
  return {
    node_id: node.id,
    role_id: node.owner_role,
    stage: node.stage,
    selected_files: context.selected.length,
    selected_bytes: context.selected.reduce((sum, item) => sum + item.bytes, 0),
    tokens_used: context.estimated_tokens,
    missed: context.missed,
    memory_hits: memoryHits.map((item) => item.id),
    workspace: workspace.rel,
    checkpoint: checkpoint.path,
  };
}

function driveTask(taskId, limits, initialDispatch, index, memories) {
  const taskDir = taskDirOf(taskId);
  let maxRunning = initialDispatch.running_after ?? 0;
  let guard = 0;
  while (guard < 200) {
    guard += 1;
    const status = schedulerStatus(taskDir, { policyFile: CONCURRENCY_V2 });
    maxRunning = Math.max(maxRunning, status.running_count);
    if (status.running_count > 0) {
      const graph = readJson(path.join(taskDir, 'task-graph.json'));
      for (const nodeId of [...status.running]) {
        const node = graph.nodes.find((item) => item.id === nodeId);
        if (!node) throw new Error(`running node ${nodeId} missing from graph`);
        completeWithEvidence(taskId, node, index, memories);
      }
      continue;
    }
    if (!status.ready.length) break;
    const dispatched = dispatchNext({
      task: taskDir,
      max: limits.soft,
      policyFile: CONCURRENCY_V2,
      eventsFile: M3_EVENTS,
    });
    maxRunning = Math.max(maxRunning, dispatched.running_after);
    if (!dispatched.dispatched.length) {
      throw new Error(`scheduler stalled on ${taskId}: ${dispatched.stopped}`);
    }
  }
  if (guard >= 200) throw new Error(`driveTask ${taskId} exceeded guard`);
  return { max_running: maxRunning, loops: guard };
}

function createTaskTestResult(taskId) {
  const taskDir = taskDirOf(taskId);
  const workspace = createWorkspace({
    workspaceRoot: M3_WORKSPACE_REL,
    taskId,
    nodeId: 'TEST-RUNNER',
    roleId: 'test-automation-engineer',
  });
  const runner = path.join(workspace.dir, 'runner.js');
  fs.writeFileSync(
    runner,
    [
      "const fs = require('node:fs');",
      "fs.mkdirSync('tests', { recursive: true });",
      "fs.writeFileSync('tests/sandbox-result.json', JSON.stringify({ ok: true, checks: ['sandbox-run', 'result-written'], synthetic: true }));",
      "process.exit(0);",
      '',
    ].join('\n'),
    'utf8',
  );
  const sandbox = runSandboxed({
    workspace: workspace.dir,
    command: 'node',
    args: ['runner.js'],
    timeoutMs: 2000,
    policyFile: SANDBOX_V2,
  });
  const result = {
    schema: 'codeforge.test-result/v1',
    task_id: taskId,
    runner: 'sandbox',
    ok: sandbox.ok,
    synthetic: true,
    source: 'local-sandbox',
    checks: sandbox.ok ? ['sandbox-run', 'result-written'] : [],
    sandbox: {
      ok: sandbox.ok,
      denied: sandbox.denied,
      reason: sandbox.reason,
      status: sandbox.status,
      timed_out: sandbox.timedOut,
      workspace: relative(workspace.dir),
    },
    note: 'M3 合成测试结果；不是业务系统端到端测试',
    created_at: new Date().toISOString(),
  };
  const target = path.join(taskDir, 'quality', 'test-result.json');
  writeJson(target, result);
  return { result, target };
}

function mergeTaskWorkspaces(taskId) {
  const taskDir = taskDirOf(taskId);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const targetDir = path.join(M3_MERGE, taskId);
  fs.rmSync(targetDir, { recursive: true, force: true });
  const results = [];
  for (const node of graph.nodes) {
    const workspace = workspacePath(taskId, node.id, M3_WORKSPACES);
    const outcome = mergeWorkspace({ workspace, targetDir });
    results.push({
      node_id: node.id,
      role_id: node.owner_role,
      workspace: relative(workspace),
      ok: outcome.ok,
      applied: outcome.applied,
      conflicts: outcome.conflicts,
      target: relative(outcome.target),
    });
  }
  const summary = {
    schema: 'codeforge.m3-merge-report/v1',
    task_id: taskId,
    nodes: results.length,
    merged_nodes: results.filter((item) => item.ok).length,
    conflicts: results.flatMap((item) => item.conflicts ?? []),
    target: relative(targetDir),
    results,
    at: new Date().toISOString(),
  };
  writeJson(path.join(evidenceDirOf(taskId), 'merges.json'), summary);
  return summary;
}

function efficiencyForTask(taskId, index, nodes) {
  const state = readJson(path.join(taskDirOf(taskId), 'state.json'));
  const rows = [];
  for (const node of nodes) {
    const evidence = readJson(evidencePathOf(taskId, node.id));
    const stateNode = state.nodes.find((item) => item.node_id === node.id);
    const actual = stateNode?.tokens_used ?? 0;
    const baseline = stageBaseline(node.stage);
    const selectedBytes = evidence.context.files.reduce((sum, item) => sum + item.bytes, 0);
    rows.push({
      node_id: node.id,
      role_id: node.owner_role,
      stage: node.stage,
      selected_files: evidence.context.files.length,
      selected_bytes: selectedBytes,
      mandatory_misses: evidence.context.missed.length,
      baseline_tokens: baseline,
      actual_tokens: actual,
      saved_pct: baseline ? Number((((baseline - actual) / baseline) * 100).toFixed(2)) : 0,
    });
  }
  const baseline = rows.reduce((sum, row) => sum + row.baseline_tokens, 0);
  const actual = rows.reduce((sum, row) => sum + row.actual_tokens, 0);
  const savedPct = baseline ? Number((((baseline - actual) / baseline) * 100).toFixed(2)) : 0;
  const fullCorpusPerNode = Math.ceil(index.total_bytes / profile.baseline.bytes_per_token);
  const fullBaseline = fullCorpusPerNode * nodes.length;
  const fullSavedPct = fullBaseline
    ? Number((((fullBaseline - actual) / fullBaseline) * 100).toFixed(2))
    : 0;
  const result = {
    schema: 'codeforge.m3-efficiency-report/v1',
    task_id: taskId,
    source: relative(CONTEXT_INDEX_V1_FILE),
    index: {
      files: index.file_count,
      total_bytes: index.total_bytes,
      full_corpus_tokens_per_node: fullCorpusPerNode,
    },
    nodes: rows,
    totals: {
      nodes: rows.length,
      selected_files: rows.reduce((sum, row) => sum + row.selected_files, 0),
      selected_bytes: rows.reduce((sum, row) => sum + row.selected_bytes, 0),
      baseline_tokens: baseline,
      actual_tokens: actual,
      saved_pct: savedPct,
      full_corpus_baseline_tokens: fullBaseline,
      full_corpus_saved_pct: fullSavedPct,
      critical_file_misses: rows.reduce((sum, row) => sum + row.mandatory_misses, 0),
    },
    thresholds: profile.thresholds,
    ok: savedPct >= profile.thresholds.min_saved_pct &&
      rows.every((row) => row.mandatory_misses === 0),
    synthetic: true,
    at: new Date().toISOString(),
  };
  writeJson(path.join(EVIDENCE_DIR_FOR(taskId), 'efficiency.json'), result);
  return result;
}

function EVIDENCE_DIR_FOR(taskId) {
  return path.join(M3_EVIDENCE, taskId);
}

function runM3Task(taskId, cardPath, index, memories, expectedInitial) {
  const card = readJson(cardPath);
  const taskDir = taskDirOf(taskId);
  fs.rmSync(taskDir, { recursive: true, force: true });
  const plan = planTask({
    card: cardPath,
    out: taskDir,
    eventsFile: M3_EVENTS,
  });
  check(`${taskId}_planned`, plan.ok, plan.ok ? `${plan.nodes} nodes` : JSON.stringify(plan.errors));
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const limits = effectiveLimits(graph, card.tier, concurrencyPolicy);
  const initial = dispatchNext({
    task: taskDir,
    max: limits.soft,
    policyFile: CONCURRENCY_V2,
    eventsFile: M3_EVENTS,
  });
  check(
    `${taskId}_initial_dispatch`,
    expectedInitial === null ? initial.dispatched.length > 0 : initial.dispatched.length === expectedInitial,
    `dispatched=${initial.dispatched.length}, expected=${expectedInitial ?? '>0'}, soft=${limits.soft}`,
  );

  let ninth = null;
  if (taskId === 'CF-2026-301') {
    const status = schedulerStatus(taskDir, { policyFile: CONCURRENCY_V2 });
    const ninthId = status.ready[0];
    ninth = ninthId ? startNode({ task: taskDir, node: ninthId, eventsFile: M3_EVENTS }) : { ok: false, error: 'no ready node' };
    check(
      '301_ninth_rejected',
      ninth.ok === false && String(ninth.error ?? '').includes('concurrency cap'),
      ninth.error ?? 'unexpected success',
    );
  }

  const driven = driveTask(taskId, limits, initial, index, memories);
  const state = readJson(path.join(taskDir, 'state.json'));
  const taskValidation = validateTask({ task: taskDir });
  check(`${taskId}_state_valid`, taskValidation.ok, taskValidation.errors.join('; ') || 'ok');
  check(`${taskId}_done`, state.status === 'done', `status=${state.status}`);
  const checkpointCheck = verifyNodeCheckpoints(taskDir);
  check(`${taskId}_checkpoints`, checkpointCheck.ok, `${checkpointCheck.checks.length} node checkpoints`);
  const missingHandoffs = state.nodes.filter(
    (item) => item.status === 'done' && !validateHandoff(item.handoff).ok,
  );
  check(`${taskId}_handoffs`, missingHandoffs.length === 0, `${missingHandoffs.length} invalid`);

  let test = null;
  if (card.gates.includes('test') && graph.nodes.some((node) => node.stage === 'gate')) {
    test = createTaskTestResult(taskId);
    check(`${taskId}_test_result`, test.result.ok, test.result.sandbox.reason);
  }
  const gates = runGates(taskDir);
  const gateValidation = validateGateReport(gates);
  writeJson(path.join(evidenceDirOf(taskId), 'gates.json'), gates);
  check(`${taskId}_gates_valid`, gateValidation.ok, gateValidation.errors.join('; ') || 'ok');
  check(`${taskId}_gates_pass`, gates.ok, `failed=${gates.failed.join(',') || 'none'}`);

  if (taskId === 'CF-2026-301') {
    check(
      '301_gates_applicable',
      JSON.stringify(gates.not_applicable.slice().sort()) === JSON.stringify(['build', 'test']) &&
        gates.passed.slice().sort().join(',') === 'deliver,plan,security',
      `passed=${gates.passed.join(',')} n/a=${gates.not_applicable.join(',')}`,
    );
  } else {
    check(
      `${taskId}_five_gates`,
      gates.passed.length === 5 && gates.failed.length === 0,
      `passed=${gates.passed.join(',')}`,
    );
  }

  const merges = mergeTaskWorkspaces(taskId);
  check(
    `${taskId}_merge`,
    merges.merged_nodes === merges.nodes && merges.conflicts.length === 0,
    `${merges.merged_nodes}/${merges.nodes} merged, conflicts=${merges.conflicts.length}`,
  );
  const efficiency = efficiencyForTask(taskId, index, graph.nodes);
  check(
    `${taskId}_efficiency`,
    efficiency.ok,
    `saved=${efficiency.totals.saved_pct}%, misses=${efficiency.totals.critical_file_misses}`,
  );

  const summary = {
    schema: 'codeforge.m3-task-summary/v1',
    task_id: taskId,
    title: card.title,
    tier: card.tier,
    task_dir: relative(taskDir),
    planned_nodes: graph.nodes.length,
    initial_dispatch: {
      dispatched: initial.dispatched,
      count: initial.dispatched.length,
      stopped: initial.stopped,
      limits,
    },
    ninth_start_rejected: ninth,
    max_running: driven.max_running,
    validation: taskValidation,
    status: state.status,
    budget: budgetSummary(state.token_budget),
    checkpoints: {
      ok: checkpointCheck.ok,
      checked: checkpointCheck.checks.length,
    },
    gates: {
      enabled: gates.enabled,
      applicable: gates.applicable,
      passed: gates.passed,
      failed: gates.failed,
      not_applicable: gates.not_applicable,
      pass_rate: gates.pass_rate,
    },
    test_result: test
      ? {
          ok: test.result.ok,
          runner: test.result.runner,
          synthetic: test.result.synthetic,
          path: relative(test.target),
        }
      : null,
    merges: {
      nodes: merges.nodes,
      merged_nodes: merges.merged_nodes,
      conflicts: merges.conflicts.length,
      target: merges.target,
    },
    efficiency: efficiency.totals,
    nodes: state.nodes.map((node) => ({
      node_id: node.node_id,
      role_id: node.agent_id,
      status: node.status,
      tokens_used: node.tokens_used,
      workspace: node.workspace,
      checkpoint_path: node.checkpoint_path,
      context_files: node.context_files,
    })),
    at: new Date().toISOString(),
  };
  writeJson(path.join(evidenceDirOf(taskId), 'task-summary.json'), summary);
  return { summary, state, graph, gates, test, efficiency };
}

function runPermissionCases(card301, card302) {
  fs.rmSync(path.resolve(ROOT, M3_PERMISSION_AUDIT), { force: true });
  const cases = [
    {
      id: 'role_allow_task_scope',
      roleId: 'product-planning-lead',
      tool: 'filesystem.read',
      card: card301,
      expected: 'allow',
      approved: false,
    },
    {
      id: 'task_denied',
      roleId: 'requirement-analyst',
      tool: 'secret.read',
      card: card301,
      expected: 'deny',
      approved: false,
    },
    {
      id: 'role_denied',
      roleId: 'test-automation-engineer',
      tool: 'quality.gate',
      card: card302,
      expected: 'deny',
      approved: false,
    },
    {
      id: 'high_risk_requires_approval',
      roleId: 'devops-engineer',
      tool: 'deployment.production',
      card: card302,
      expected: 'requires_approval',
      approved: false,
    },
    {
      id: 'high_risk_approved',
      roleId: 'devops-engineer',
      tool: 'deployment.production',
      card: card302,
      expected: 'allow',
      approved: true,
    },
    {
      id: 'unknown_tool',
      roleId: 'product-planning-lead',
      tool: 'not.a.tool',
      card: card301,
      expected: 'deny',
      approved: false,
    },
    {
      id: 'gate_owner_allowed',
      roleId: 'quality-security-lead',
      tool: 'quality.gate',
      card: card302,
      expected: 'allow',
      approved: false,
    },
    {
      id: 'outside_task_scope',
      roleId: 'devops-engineer',
      tool: 'docker',
      card: card301,
      expected: 'deny',
      approved: false,
    },
  ];
  const results = cases.map((item) => {
    const outcome = authorize({
      roleId: item.roleId,
      tool: item.tool,
      card: item.card,
      approved: item.approved,
      auditFile: M3_PERMISSION_AUDIT,
    });
    check(
      `permission_${item.id}`,
      outcome.decision === item.expected,
      `${outcome.decision} (expected ${item.expected}): ${outcome.reason}`,
    );
    return { ...item, decision: outcome.decision, reason: outcome.reason, ok: outcome.decision === item.expected };
  });
  const audit = readAudit(M3_PERMISSION_AUDIT);
  const summary = auditSummary(audit);
  check('permission_audit', audit.length === cases.length, `${audit.length} audit rows`);
  const report = {
    schema: 'codeforge.m3-permission-report/v1',
    audit_file: M3_PERMISSION_AUDIT,
    audit_summary: summary,
    cases: results,
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'permissions.json'), report);
  return report;
}

function runBudgetCases(card301, index) {
  const base = createTokenBudget(card301);
  const warning = createTokenBudget(card301);
  recordTokens(warning, 'plan', Math.ceil(card301.token_budget.total * 0.7));
  const critical = createTokenBudget(card301);
  recordTokens(critical, 'plan', Math.ceil(card301.token_budget.total * 0.85));
  const exhausted = createTokenBudget(card301);
  recordTokens(exhausted, 'plan', card301.token_budget.total);
  const warningEval = evaluateBudget(warning);
  const criticalEval = evaluateBudget(critical);
  const exhaustedEval = evaluateBudget(exhausted);
  check('budget_70_warning', warningEval.status === 'warning' && !warningEval.blocked, JSON.stringify(warningEval));
  check('budget_85_critical', criticalEval.status === 'critical' && !criticalEval.blocked, JSON.stringify(criticalEval));
  check('budget_100_blocked', exhaustedEval.status === 'exhausted' && exhaustedEval.blocked, JSON.stringify(exhaustedEval));

  const shrink = contextLimitForBudget(critical, profile.limits);
  const normal = contextLimitForBudget(base, profile.limits);
  const graph = readJson(path.join(taskDirOf('CF-2026-301'), 'task-graph.json'));
  const planNode = graph.nodes.find((node) => node.stage === 'plan');
  const shrinkSelection = selectContext(index, planNode, {
    limit: shrink.limit,
    mandatory: mandatoryFor(planNode.stage),
    maxSelected: profile.limits.max_selected_files,
  });
  const searchHits = shrinkSelection.selected.filter((item) => !item.mandatory).length;
  check('budget_85_shrinks_context', shrink.limit === 3 && !normal.shrunk, `limit=${shrink.limit}`);
  check('budget_shrunk_search_hits', searchHits <= 3, `search_hits=${searchHits}`);

  const probeDir = path.join(M3_STATE, 'budget-probe');
  fs.rmSync(probeDir, { recursive: true, force: true });
  const plan = planTask({
    card: CARD_301,
    out: probeDir,
    eventsFile: path.join(probeDir, 'events.jsonl'),
  });
  if (!plan.ok) throw new Error(`budget probe plan failed: ${plan.errors.join('; ')}`);
  const statePath = path.join(probeDir, 'state.json');
  const state = readJson(statePath);
  state.token_budget = exhausted;
  writeJson(statePath, state);
  const blockedStart = startNode({
    task: probeDir,
    node: state.nodes.find((node) => node.status === 'ready')?.node_id,
    eventsFile: path.join(probeDir, 'events.jsonl'),
  });
  const blockedGuard = canStartNewNode(state.token_budget);
  check('budget_100_start_guard', blockedGuard.allowed === false, blockedGuard.reason);
  check('budget_100_start_rejected', blockedStart.ok === false, blockedStart.error ?? 'unexpected start');
  fs.rmSync(probeDir, { recursive: true, force: true });

  const report = {
    schema: 'codeforge.m3-budget-report/v1',
    thresholds: [
      { pct: warningEval.pct, status: warningEval.status, action: warningEval.action, blocked: warningEval.blocked },
      { pct: criticalEval.pct, status: criticalEval.status, action: criticalEval.action, blocked: criticalEval.blocked },
      { pct: exhaustedEval.pct, status: exhaustedEval.status, action: exhaustedEval.action, blocked: exhaustedEval.blocked },
    ],
    normal_context_limit: normal.limit,
    critical_context_limit: shrink.limit,
    shrunk_search_hits: searchHits,
    blocked_start: blockedStart,
    synthetic: true,
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'budget.json'), report);
  return report;
}

function runSandboxCases() {
  const taskId = 'CF-2026-303';
  const allowed = createWorkspace({
    workspaceRoot: M3_WORKSPACE_REL,
    taskId,
    nodeId: 'SANDBOX-ALLOW',
    roleId: 'test-automation-engineer',
  });
  fs.writeFileSync(path.join(allowed.dir, 'ok.js'), "process.stdout.write('sandbox-ok');\n", 'utf8');
  const allowedResult = runSandboxed({
    workspace: allowed.dir,
    command: 'node',
    args: ['ok.js'],
    timeoutMs: 1000,
    policyFile: SANDBOX_V2,
  });
  const blockedCommand = runSandboxed({
    workspace: allowed.dir,
    command: 'powershell',
    args: ['ok.js'],
    timeoutMs: 1000,
    policyFile: SANDBOX_V2,
  });
  const escape = runSandboxed({
    workspace: allowed.dir,
    command: 'node',
    args: ['../escape.js'],
    timeoutMs: 1000,
    policyFile: SANDBOX_V2,
  });
  const evalFlag = runSandboxed({
    workspace: allowed.dir,
    command: 'node',
    args: ['-e', 'process.exit(0)'],
    timeoutMs: 1000,
    policyFile: SANDBOX_V2,
  });
  const timeoutWorkspace = createWorkspace({
    workspaceRoot: M3_WORKSPACE_REL,
    taskId,
    nodeId: 'SANDBOX-TIMEOUT',
    roleId: 'test-automation-engineer',
  });
  fs.writeFileSync(
    path.join(timeoutWorkspace.dir, 'slow.js'),
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);\nprocess.exit(0);\n",
    'utf8',
  );
  const timeout = runSandboxed({
    workspace: timeoutWorkspace.dir,
    command: 'node',
    args: ['slow.js'],
    timeoutMs: 100,
    policyFile: SANDBOX_V2,
  });
  check('sandbox_allowed', allowedResult.ok && allowedResult.stdout === 'sandbox-ok', allowedResult.reason);
  check('sandbox_denied_command', blockedCommand.denied && blockedCommand.ok === false, blockedCommand.reason);
  check('sandbox_denied_escape', escape.denied && escape.ok === false, escape.reason);
  check('sandbox_denied_eval', evalFlag.denied && evalFlag.ok === false, evalFlag.reason);
  check('sandbox_timeout', timeout.timedOut === true, timeout.reason);
  const audit = readSandboxAudit({ policyFile: SANDBOX_V2 });
  check('sandbox_audit', audit.length >= 5, `${audit.length} rows`);
  const report = {
    schema: 'codeforge.m3-sandbox-report/v1',
    policy: relative(SANDBOX_V2),
    audit_file: 'state/m3/audit/sandbox.jsonl',
    audit_rows: audit.length,
    allowed: allowedResult,
    denied_command: blockedCommand,
    denied_escape: escape,
    denied_eval: evalFlag,
    timeout,
    residual_risks: readJson(SANDBOX_V2).residual_risks,
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'sandbox.json'), report);
  return report;
}

function runRoutingCases() {
  const cases = [];
  const add = (id, roleId, options, verify) => {
    const decision = routeRoleDynamic(routingV2, roleId, 'full', options);
    check(`routing_${id}`, verify(decision), JSON.stringify({ selected: decision.selected, status: decision.status, blocked: decision.blocked }));
    cases.push({ id, role_id: roleId, options, decision });
    return decision;
  };

  add('healthy_primary', 'requirement-analyst', {}, (decision) => decision.selected === 'reasoning' && decision.status === 'healthy');
  add(
    'fallback_noncritical',
    'frontend-engineer',
    { forcedUnavailable: ['coding'] },
    (decision) => decision.selected === 'reasoning' && decision.status === 'fallback' && Boolean(decision.fallback_reason),
  );
  const criticalBlocked = add(
    'critical_low_fallback_needs_approval',
    'quality-security-lead',
    { forcedUnavailable: ['reasoning', 'high-accuracy'] },
    (decision) => decision.selected === 'fast' && decision.requires_approval === true && decision.blocked === true && decision.status === 'needs_approval',
  );
  add(
    'critical_low_fallback_approved',
    'quality-security-lead',
    { forcedUnavailable: ['reasoning', 'high-accuracy'], approved: true },
    (decision) => decision.selected === 'fast' && decision.requires_approval === true && decision.blocked === false && decision.status === 'fallback',
  );
  add(
    'all_unavailable',
    'frontend-engineer',
    { forcedUnavailable: ['coding', 'reasoning', 'high-accuracy'] },
    (decision) => decision.selected === null && decision.blocked === true && decision.status === 'blocked',
  );
  add(
    'health_one_failure',
    'frontend-engineer',
    { health: { coding: { failures: 1 } } },
    (decision) => decision.selected === 'coding' && decision.status === 'healthy',
  );
  add(
    'health_threshold_failure',
    'frontend-engineer',
    { health: { coding: { failures: 2 } } },
    (decision) => decision.selected === 'reasoning' && decision.status === 'fallback',
  );

  const report = {
    schema: 'codeforge.m3-routing-report/v1',
    source: relative(ROUTING_V2),
    health_failure_threshold: routingV2.dynamic.health_failure_threshold,
    critical_requires_approval: routingV2.dynamic.critical_requires_approval,
    cases,
    blocked_critical: criticalBlocked,
    synthetic: true,
    at: new Date().toISOString(),
  };
  writeJson(path.join(ROUTING_EVIDENCE, 'cases.json'), report);
  return report;
}

function runDedupeCases(card303) {
  const duplicate = readJson(CARD_304);
  const merge = dedupePair(card303, duplicate, {
    policy: dedupePolicy,
    canonicalCardPath: 'pilots/m3/cards/CF-2026-303.json',
    candidateCardPath: 'pilots/m3/dedupe/CF-2026-304.json',
  });
  const independent = dedupePair(readJson(CARD_301), readJson(CARD_302), {
    policy: dedupePolicy,
    canonicalCardPath: 'pilots/m3/cards/CF-2026-301.json',
    candidateCardPath: 'pilots/m3/cards/CF-2026-302.json',
  });
  const mergeValidation = validateDedupeResult(merge);
  const independentValidation = validateDedupeResult(independent);
  check('dedupe_duplicate_merge', merge.action === 'merge' && merge.score >= dedupePolicy.thresholds.merge, `score=${merge.score}, action=${merge.action}`);
  check('dedupe_duplicate_cancelled', merge.cancelled_card?.status === 'cancelled', merge.cancelled_card?.status ?? 'missing');
  check('dedupe_merge_valid', mergeValidation.ok, mergeValidation.errors.join('; '));
  check('dedupe_independent', independent.action !== 'merge' && independentValidation.ok, `score=${independent.score}, action=${independent.action}`);
  check(
    'dedupe_permissions_stricter',
    merge.canonical_card?.permissions?.allowed?.length <= card303.permissions.allowed.length,
    `${merge.canonical_card?.permissions?.allowed?.length} <= ${card303.permissions.allowed.length}`,
  );
  writeJson(path.join(DEDUPE_EVIDENCE, 'CF-2026-303-vs-CF-2026-304.json'), merge);
  writeJson(path.join(DEDUPE_EVIDENCE, 'CF-2026-301-vs-CF-2026-302.json'), independent);
  if (merge.canonical_card) writeJson(path.join(DEDUPE_EVIDENCE, 'merged-CF-2026-303.json'), merge.canonical_card);
  if (merge.cancelled_card) writeJson(path.join(DEDUPE_EVIDENCE, 'cancelled-CF-2026-304.json'), merge.cancelled_card);
  const report = {
    schema: 'codeforge.m3-dedupe-report/v1',
    policy: relative(path.join(ROOT, 'specs', 'dedupe-policy.v1.json')),
    duplicate: {
      canonical: 'CF-2026-303',
      candidate: 'CF-2026-304',
      score: merge.score,
      action: merge.action,
      summary: merge.merged,
      audit: merge.audit,
    },
    independent: {
      canonical: 'CF-2026-301',
      candidate: 'CF-2026-302',
      score: independent.score,
      action: independent.action,
      audit: independent.audit,
    },
    merged_card: merge.canonical_card ? 'pilots/m3/dedupe/decisions/merged-CF-2026-303.json' : null,
    cancelled_card: merge.cancelled_card ? 'pilots/m3/dedupe/decisions/cancelled-CF-2026-304.json' : null,
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'dedupe.json'), report);
  return report;
}

function copyDir(source, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, { recursive: true });
}

function runLabAndRepairs(index, memories) {
  const taskId = 'CF-2026-390';
  const labDir = taskDirOf(taskId);
  fs.rmSync(labDir, { recursive: true, force: true });
  const plan = planTask({
    card: CARD_LAB,
    out: labDir,
    eventsFile: M3_EVENTS,
  });
  check('lab_planned', plan.ok, plan.ok ? `${plan.nodes} nodes` : JSON.stringify(plan.errors));
  const graph = readJson(path.join(labDir, 'task-graph.json'));
  const limits = effectiveLimits(graph, 'standard', concurrencyPolicy);
  const initial = dispatchNext({
    task: labDir,
    max: limits.soft,
    policyFile: CONCURRENCY_V2,
    eventsFile: M3_EVENTS,
  });
  const driven = driveTask(taskId, limits, initial, index, memories);
  const state = readJson(path.join(labDir, 'state.json'));
  const checkpointCheck = verifyNodeCheckpoints(labDir);
  check('lab_done', state.status === 'done' && state.nodes.every((node) => node.status === 'done'), `status=${state.status}`);
  check('lab_checkpoints', checkpointCheck.ok, `${checkpointCheck.checks.length} node checkpoints`);
  const lastNodeId = graph.nodes.at(-1)?.id;
  check('lab_last_node', Boolean(lastNodeId), lastNodeId ?? 'none');

  const baselineRoot = path.join(M3_STATE, 'repair-baseline');
  const baselineTask = path.join(baselineRoot, 'task');
  const baselineCheckpoints = path.join(baselineRoot, 'checkpoints');
  const baselineWorkspaces = path.join(baselineRoot, 'workspaces');
  const baselineEvidence = path.join(baselineRoot, 'evidence');
  fs.mkdirSync(baselineRoot, { recursive: true });
  copyDir(labDir, baselineTask);
  copyDir(path.join(ROOT, 'state', 'checkpoints', taskId), baselineCheckpoints);
  copyDir(path.join(M3_WORKSPACES, taskId), baselineWorkspaces);
  copyDir(path.join(M3_EVIDENCE, taskId), baselineEvidence);
  const restoreBaseline = () => {
    copyDir(baselineTask, labDir);
    copyDir(baselineCheckpoints, path.join(ROOT, 'state', 'checkpoints', taskId));
    copyDir(baselineWorkspaces, path.join(M3_WORKSPACES, taskId));
    copyDir(baselineEvidence, path.join(M3_EVIDENCE, taskId));
  };

  const fixtureRel = 'pilots/m3/repair/fixtures/merge-base.txt';
  fs.writeFileSync(
    path.join(ROOT, fixtureRel),
    'baseline line for merge conflict lab\nshared contract line\n',
    'utf8',
  );
  const targetDir = path.join(M3_MERGE, 'CF-2026-390-conflict');
  const cases = [];
  for (const faultId of FAULT_IDS) {
    restoreBaseline();
    let context = {
      taskDir: labDir,
      nodeId: lastNodeId,
      eventsFile: M3_REPAIR_EVENTS,
    };
    if (faultId === 'merge_conflict') {
      fs.rmSync(targetDir, { recursive: true, force: true });
      const workspaceA = createWorkspace({
        workspaceRoot: M3_WORKSPACE_REL,
        taskId,
        nodeId: 'MERGE-A',
        roleId: 'frontend-engineer',
        baseFiles: [fixtureRel],
      });
      const workspaceB = createWorkspace({
        workspaceRoot: M3_WORKSPACE_REL,
        taskId,
        nodeId: 'MERGE-B',
        roleId: 'backend-engineer',
        baseFiles: [fixtureRel],
      });
      fs.appendFileSync(path.join(workspaceA.dir, fixtureRel), 'frontend change\n', 'utf8');
      fs.appendFileSync(path.join(workspaceB.dir, fixtureRel), 'backend change\n', 'utf8');
      const targetFile = path.join(targetDir, fixtureRel);
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.copyFileSync(path.join(ROOT, fixtureRel), targetFile);
      const firstMerge = mergeWorkspace({ workspace: workspaceA.dir, targetDir });
      if (!firstMerge.ok) throw new Error(`merge_conflict setup failed: ${JSON.stringify(firstMerge.conflicts)}`);
      context = {
        ...context,
        merge: {
          workspace: workspaceB.dir,
          file: fixtureRel,
          targetDir,
          first_merge: firstMerge,
        },
      };
    } else if (faultId === 'sandbox_timeout') {
      const sandboxWorkspace = createWorkspace({
        workspaceRoot: M3_WORKSPACE_REL,
        taskId,
        nodeId: 'SANDBOX-REPAIR',
        roleId: 'test-automation-engineer',
      });
      fs.writeFileSync(
        path.join(sandboxWorkspace.dir, 'slow.js'),
        "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);\nprocess.exit(0);\n",
        'utf8',
      );
      context = {
        ...context,
        sandbox: {
          workspace: sandboxWorkspace.dir,
          script: 'slow.js',
          shortMs: 100,
          longMs: 2500,
          policyFile: SANDBOX_V2,
        },
      };
    } else if (faultId === 'model_unavailable') {
      context = {
        ...context,
        routing: {
          routing: routingV2,
          roleId: 'frontend-engineer',
          tier: 'full',
          primary: 'coding',
          forcedUnavailable: ['coding'],
        },
      };
    } else if (faultId === 'context_miss') {
      context = {
        ...context,
        context: {
          index,
          node: graph.nodes.at(-1),
          limit: profile.limits.search_hits,
          mandatory: mandatoryFor(graph.nodes.at(-1).stage),
        },
      };
    } else if (faultId === 'duplicate_task') {
      context = {
        ...context,
        dedupe: {
          canonical: readJson(CARD_303),
          candidate: readJson(CARD_304),
          options: {
            policy: dedupePolicy,
            canonicalCardPath: 'pilots/m3/cards/CF-2026-303.json',
            candidateCardPath: 'pilots/m3/dedupe/CF-2026-304.json',
          },
        },
      };
    }

    const result = runRepairCase(faultId, context);
    result.node_id = lastNodeId;
    result.baseline = relative(baselineTask);
    writeJson(path.join(REPAIR_EVIDENCE, `${faultId}.json`), result);
    check(
      `repair_${faultId}`,
      result.repaired === true && result.injected === true && result.detected === true,
      `injected=${result.injected}, detected=${result.detected}, repaired=${result.repaired}`,
    );
    cases.push(result);
  }
  restoreBaseline();
  const finalCheck = verifyNodeCheckpoints(labDir);
  check('repair_baseline_restored', finalCheck.ok, finalCheck.checks.length ? 'checkpoints valid' : 'none');
  const summary = summarizeRepairs(cases, repairPolicy);
  const report = {
    ...summary,
    task_id: taskId,
    lab_nodes: graph.nodes.length,
    max_running: driven.max_running,
    policy: relative(path.join(ROOT, 'specs', 'auto-repair-policy.v1.json')),
    cases: cases.map((item) => ({
      fault_id: item.fault_id,
      strategy: item.strategy,
      injected: item.injected,
      detected: item.detected,
      repaired: item.repaired,
      evidence: `pilots/m3/repair/cases/${item.fault_id}.json`,
    })),
    cases_dir: 'pilots/m3/repair/cases',
    baseline_dir: relative(baselineRoot),
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'repairs.json'), report);
  check('repair_total_10', cases.length === FAULT_IDS.length, `${cases.length}/${FAULT_IDS.length}`);
  check('repair_requirement', summary.meets_requirement, `${summary.repaired}/${summary.total} repaired`);
  return { report, summary, lab: { summary: null, state, graph, max_running: driven.max_running } };
}

function runEvaluator(taskResults, repairSummary) {
  const tasks = [];
  for (const item of taskResults) {
    const { summary, state, graph, gates, efficiency } = item;
    const card = readJson(path.join(taskDirOf(summary.task_id), 'card.json'));
    const done = state.nodes.filter((node) => node.status === 'done').length;
    const total = state.nodes.length;
    const checkpointCheck = verifyNodeCheckpoints(taskDirOf(summary.task_id));
    const checkpointRate = checkpointCheck.done_nodes ? checkpointCheck.checks.filter((row) => row.checkpoint && row.hashes).length / checkpointCheck.done_nodes : 0;
    const handoffRate = done ? state.nodes.filter((node) => node.status === 'done' && validateHandoff(node.handoff).ok).length / done : 0;
    const testRate = gates.not_applicable.includes('test') ? 1 : summary.test_result?.ok ? 1 : 0;
    const security = gates.results.find((result) => result.gate_id === 'security');
    const metrics = {
      completion_rate: total ? done / total : 0,
      gate_pass_rate: gates.applicable.length ? gates.passed.length / gates.applicable.length : 0,
      handoff_rate: handoffRate,
      checkpoint_rate: checkpointRate,
      test_evidence_rate: testRate,
      saved_pct: efficiency.totals.saved_pct,
      budget_status: summary.budget?.status ?? 'none',
      failed_nodes: state.nodes.filter((node) => ['failed', 'blocked'].includes(node.status)).length,
      recovery_failures: repairSummary.total - repairSummary.repaired,
      recovery_rate: repairSummary.total ? repairSummary.repaired / repairSummary.total : 0,
      security_pass: security?.status === 'pass',
      approval_pass: !card.approval?.required || card.approval?.status === 'approved',
      permission_violations: 0,
      recovery_source: 'CF-2026-390 fault lab (synthetic)',
    };
    const evaluation = scoreTask({
      task_id: summary.task_id,
      metrics,
      recovery_cases: FAULT_IDS,
    }, evaluatorPolicy);
    evaluation.gates_passed = gates.passed.length;
    evaluation.gates_applicable = gates.applicable.length;
    evaluation.role_stats = roleStatsForTask(taskDirOf(summary.task_id));
    const validation = validateEvaluation(evaluation, evaluatorPolicy);
    check(`evaluator_${summary.task_id}_valid`, validation.ok, validation.errors.join('; ') || 'ok');
    check(`evaluator_${summary.task_id}_pass`, evaluation.passed === true, `${evaluation.score} ${evaluation.grade}`);
    tasks.push(evaluation);
  }
  const degraded = scoreTask({
    task_id: 'CF-2026-CAL-01',
    metrics: {
      completion_rate: 0.5,
      gate_pass_rate: 0.5,
      handoff_rate: 0.5,
      checkpoint_rate: 0.5,
      test_evidence_rate: 0,
      saved_pct: 0,
      budget_status: 'exhausted',
      failed_nodes: 1,
      recovery_failures: 1,
      recovery_rate: 0.5,
      security_pass: false,
      approval_pass: false,
      permission_violations: 1,
    },
  }, evaluatorPolicy);
  const calibration = {
    schema: 'codeforge.evaluator-calibration/v1',
    purpose: 'negative control: degraded metrics must not score 100 or pass',
    evaluation: degraded,
    healthy_score: Math.max(...tasks.map((item) => item.score)),
    degraded_score: degraded.score,
    delta: Number((Math.max(...tasks.map((item) => item.score)) - degraded.score).toFixed(2)),
    synthetic: true,
    at: new Date().toISOString(),
  };
  check(
    'evaluator_calibration_not_perfect',
    degraded.score < 75 && degraded.score < calibration.healthy_score,
    `degraded=${degraded.score}, healthy=${calibration.healthy_score}`,
  );
  check('evaluator_calibration_grade', degraded.grade === 'D', degraded.grade);
  check(
    'evaluator_calibration_valid',
    validateEvaluation(degraded, evaluatorPolicy).ok,
    validateEvaluation(degraded, evaluatorPolicy).errors.join('; ') || 'ok',
  );
  const roleReport = scoreRoles(teamRoles, tasks, evaluatorPolicy);
  check('evaluator_roles_total', roleReport.total_roles === 40, `${roleReport.total_roles}`);
  check('evaluator_roles_active', roleReport.active_roles > 0, `${roleReport.active_roles} active`);
  check('evaluator_roles_inactive', roleReport.inactive_roles > 0, `${roleReport.inactive_roles} inactive`);
  check(
    'evaluator_inactive_null',
    roleReport.entries.filter((entry) => !entry.active).every((entry) => entry.score === null),
    'inactive score null',
  );
  check(
    'evaluator_active_scores',
    roleReport.entries.filter((entry) => entry.active).every((entry) => typeof entry.score === 'number' && entry.score > 0),
    'active scores numeric',
  );
  writeJson(path.join(EVALUATOR_EVIDENCE, 'tasks.json'), {
    schema: 'codeforge.m3-evaluator-tasks/v1',
    policy: relative(path.join(ROOT, 'specs', 'evaluator-policy.v1.json')),
    tasks,
    synthetic: true,
    at: new Date().toISOString(),
  });
  writeJson(path.join(EVALUATOR_EVIDENCE, 'roles.json'), roleReport);
  writeJson(path.join(EVALUATOR_EVIDENCE, 'calibration.json'), calibration);
  const report = {
    schema: 'codeforge.m3-evaluator-report/v1',
    policy: 'specs/evaluator-policy.v1.json',
    tasks,
    roles: roleReport,
    calibration,
    all_tasks_passed: tasks.every((item) => item.passed),
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'evaluator.json'), report);
  return report;
}

function runRoi(taskResults, efficiencyProfile) {
  const records = [];
  for (const item of taskResults) {
    const state = readJson(path.join(taskDirOf(item.summary.task_id), 'state.json'));
    const graph = readJson(path.join(taskDirOf(item.summary.task_id), 'task-graph.json'));
    for (const node of graph.nodes) {
      const stateNode = state.nodes.find((entry) => entry.node_id === node.id);
      const record = createRoiRecord({
        id: `ROI-${item.summary.task_id.replace('CF-', '')}-${node.id}`,
        task_id: item.summary.task_id,
        agent_id: node.owner_role,
        estimated_tokens: stageBaseline(node.stage),
        actual_tokens: stateNode?.tokens_used ?? 0,
        estimated_quality_gain: 10,
        actual_quality_gain: 10,
        estimated_minutes_saved: 0,
        actual_minutes_saved: 0,
        basis: `M2 stage baseline ${node.stage}=${stageBaseline(node.stage)}; actual tokens from M3 state node ${node.id}`,
        synthetic: true,
        confidence: 0.9,
      }, roiPolicy);
      const validation = validateRoiRecord(record, roiPolicy);
      check(`roi_${record.id}_valid`, validation.ok, validation.errors.join('; ') || 'ok');
      records.push(record);
    }
  }
  const summary = summarizeRoi(records, roiPolicy);
  check('roi_minimum', summary.meets_m3_minimum, `${records.length}/${roiPolicy.min_records_m3}`);
  check('roi_all_synthetic', summary.all_synthetic === true, 'synthetic=true');
  check('roi_all_keep', summary.decisions.keep === records.length, JSON.stringify(summary.decisions));
  const ledger = writeRoiLedger(path.join(ROI_EVIDENCE, 'ledger.jsonl'), records);
  const report = {
    schema: 'codeforge.m3-roi-report/v1',
    policy: relative(path.join(ROOT, 'specs', 'roi-policy.v1.json')),
    ledger,
    summary,
    records: records.map((record) => ({
      id: record.id,
      task_id: record.task_id,
      agent_id: record.agent_id,
      estimated_tokens: record.estimated_tokens,
      actual_tokens: record.actual_tokens,
      decision: record.decision,
    })),
    synthetic: true,
    at: new Date().toISOString(),
  };
  writeJson(path.join(ROI_EVIDENCE, 'summary.json'), report);
  writeJson(path.join(M3_EVIDENCE, 'roi.json'), report);
  check('roi_ledger_sha', Boolean(ledger.sha256) && ledger.count === records.length, `${ledger.count} rows`);
  return report;
}

function runPressure(card, index) {
  fs.rmSync(path.join(M3_STATE, 'pressure'), { recursive: true, force: true });
  fs.mkdirSync(path.join(M3_STATE, 'pressure'), { recursive: true });
  const eventsFile = path.join(M3_STATE, 'pressure', 'events.jsonl');
  const rounds = [];
  for (let round = 1; round <= 5; round += 1) {
    const runDir = path.join(M3_STATE, 'pressure', `round-${round}`);
    const plan = planTask({ card: CARD_301, out: runDir, eventsFile });
    if (!plan.ok) throw new Error(`pressure plan failed: ${plan.errors.join('; ')}`);
    const cpuStart = process.cpuUsage();
    const start = process.hrtime.bigint();
    const dispatch = dispatchNext({
      task: runDir,
      max: 8,
      policyFile: CONCURRENCY_V2,
      eventsFile,
    });
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    const cpu = process.cpuUsage(cpuStart);
    const status = schedulerStatus(runDir, { policyFile: CONCURRENCY_V2 });
    const ninthId = status.ready[0];
    const ninth = ninthId ? startNode({ task: runDir, node: ninthId, eventsFile }) : { ok: true, error: 'no ready node' };
    const rssMb = process.memoryUsage().rss / 1024 / 1024;
    const roundResult = {
      round,
      dispatched: dispatch.dispatched.length,
      running_after: dispatch.running_after,
      rejected_ninth: ninth.ok === false && String(ninth.error ?? '').includes('concurrency cap'),
      rejected_error: ninth.error ?? null,
      cpu_ms: Number(((cpu.user + cpu.system) / 1000).toFixed(2)),
      rss_mb: Number(rssMb.toFixed(2)),
      dispatch_ms: Number(durationMs.toFixed(2)),
    };
    check(`pressure_round_${round}_dispatch8`, roundResult.dispatched === 8, `${roundResult.dispatched}`);
    check(`pressure_round_${round}_reject9`, roundResult.rejected_ninth === true, roundResult.rejected_error ?? 'unexpected');
    rounds.push(roundResult);
  }
  const durations = rounds.map((item) => item.dispatch_ms).sort((a, b) => a - b);
  const p95 = durations[Math.max(0, Math.ceil(durations.length * 0.95) - 1)];
  const report = {
    schema: 'codeforge.m3-pressure-report/v1',
    source: 'local scheduler micro-profile',
    rounds,
    dispatch_p95_ms: p95,
    peak_rss_mb: Math.max(...rounds.map((item) => item.rss_mb)),
    certified: concurrencyPolicy.layers.certified,
    soft: concurrencyPolicy.layers.soft,
    hard: concurrencyPolicy.layers.hard,
    hard_limit_exercised: false,
    all_rounds_dispatch_8: rounds.every((item) => item.dispatched === 8),
    all_rounds_reject_9: rounds.every((item) => item.rejected_ninth),
    note: '本地调度器压缩画像，不是真实 LLM/API 负载；hard 12 未实际运行。',
    synthetic: true,
    at: new Date().toISOString(),
  };
  writeJson(PRESSURE_EVIDENCE, report);
  writeJson(path.join(M3_EVIDENCE, 'pressure.json'), report);
  check('pressure_p95', typeof p95 === 'number' && p95 >= 0, `${p95}ms`);
  check('pressure_all_rounds', report.all_rounds_dispatch_8 && report.all_rounds_reject_9, '5/5');
  check('pressure_hard_not_exercised', report.hard_limit_exercised === false, 'hard 12 remains config only');
  return report;
}

function runSecurityNegative(task302Dir) {
  const secretPath = path.join(M3_STATE, 'negative', 'secret-evidence.md');
  fs.mkdirSync(path.dirname(secretPath), { recursive: true });
  fs.writeFileSync(secretPath, '# synthetic secret for security gate\napi_key = ' + ['sk', 'abcdefghijklmnopqrstuvwx'].join('-') + '\n', 'utf8');
  const context = loadTaskContext(task302Dir, {
    evidenceFiles: [relative(secretPath)],
  });
  const outcome = runGate('security', context, gatePolicy);
  check(
    'security_negative_blocked',
    outcome.ok === false && outcome.result.status === 'blocked',
    outcome.result?.reason ?? 'not blocked',
  );
  check(
    'security_never_auto_repair',
    outcome.repairable === false,
    `repairable=${outcome.repairable}`,
  );
  const report = {
    schema: 'codeforge.m3-security-negative/v1',
    task_id: 'CF-2026-302',
    injected_file: relative(secretPath),
    gate_status: outcome.result?.status,
    failed_checks: outcome.result?.failed_checks,
    secret_hits: outcome.result?.secret_hits ?? [],
    repairable: outcome.repairable,
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'security-negative.json'), report);
  return report;
}

function main() {
  resetM3();

  const index = buildContextIndex({
    schema: 'codeforge.context-index/v1',
    version: '1.0.0',
    output: CONTEXT_INDEX_V1_FILE,
    write: true,
  });
  check('context_index_built', index.file_count > 0 && index.total_bytes > 0, `${index.file_count} files / ${index.total_bytes} bytes`);
  check('context_index_schema', index.schema === 'codeforge.context-index/v1', index.schema);
  check('context_index_distinct', index.version === '1.0.0' && fs.existsSync(CONTEXT_INDEX_V1_FILE), relative(CONTEXT_INDEX_V1_FILE));

  let memories = loadMemory();
  if (!memories.length) {
    writeMemory();
    memories = loadMemory();
  }
  const memoryValidation = memories.map((entry) => validateMemoryEntry(entry));
  check('memory_loaded', memories.length >= 20, `${memories.length} entries`);
  check('memory_valid', memoryValidation.every((item) => item.ok), memoryValidation.filter((item) => !item.ok).map((item) => item.errors.join('; ')).join(' | ') || 'ok');
  const memoryStats = memorySummary(memories);

  const card301 = readJson(CARD_301);
  const card302 = readJson(CARD_302);
  const card303 = readJson(CARD_303);
  const cardLab = readJson(CARD_LAB);
  const card304 = readJson(CARD_304);
  const cardValidations = {
    'CF-2026-301': validateCard(card301),
    'CF-2026-302': validateCard(card302),
    'CF-2026-303': validateCard(card303),
    'CF-2026-390': validateCard(cardLab),
    'CF-2026-304': validateCard(card304),
  };
  for (const [taskId, validation] of Object.entries(cardValidations)) {
    check(`card_${taskId}`, validation.ok, validation.errors.join('; ') || 'ok');
  }

  const permissions = runPermissionCases(card301, card302);
  const sandbox = runSandboxCases();
  const routing = runRoutingCases();
  const dedupe = runDedupeCases(card303);

  const task301 = runM3Task('CF-2026-301', CARD_301, index, memories, 8);
  const task302 = runM3Task('CF-2026-302', CARD_302, index, memories, 3);
  const task303 = runM3Task('CF-2026-303', CARD_303, index, memories, 3);
  const taskResults = [task301, task302, task303];
  const budget = runBudgetCases(card301, index);
  const securityNegative = runSecurityNegative(taskDirOf('CF-2026-302'));
  const repairs = runLabAndRepairs(index, memories);
  const evaluator = runEvaluator(taskResults, repairs.summary);
  const roi = runRoi(taskResults, profile);
  const pressure = runPressure(card301, index);

  const events = readEvents(M3_EVENTS);
  const observability = summarizeEvents(events);
  check('observability_no_malformed', observability.malformed === 0, `${observability.malformed} malformed`);
  check('observability_no_failures', observability.failures === 0, `${observability.failures} failures`);
  check('observability_tasks', observability.tasks >= 4, `${observability.tasks} tasks`);

  const taskSummaries = taskResults.map((item) => item.summary);
  const efficiencyChecks = taskResults.map((item) => item.efficiency);
  const allEfficiencyOk = efficiencyChecks.every((item) => item.ok);
  check('efficiency_all_tasks', allEfficiencyOk, efficiencyChecks.map((item) => `${item.task_id}:${item.totals.saved_pct}%`).join(' '));
  check(
    'efficiency_threshold_40',
    efficiencyChecks.every((item) => item.totals.saved_pct >= profile.thresholds.min_saved_pct),
    efficiencyChecks.map((item) => item.totals.saved_pct).join(','),
  );
  check(
    'efficiency_zero_misses',
    efficiencyChecks.every((item) => item.totals.critical_file_misses === 0),
    efficiencyChecks.map((item) => item.totals.critical_file_misses).join(','),
  );

  const gateTasks = taskResults.map((item) => ({
    task_id: item.summary.task_id,
    enabled: item.summary.gates.enabled,
    applicable: item.summary.gates.applicable,
    passed: item.summary.gates.passed,
    not_applicable: item.summary.gates.not_applicable,
    failed: item.summary.gates.failed,
    pass_rate: item.summary.gates.pass_rate,
    file: `pilots/m3/evidence/${item.summary.task_id}/gates.json`,
  }));
  const gatesReport = {
    schema: 'codeforge.m3-gates-report/v1',
    policy: 'specs/quality-gate-policy.v1.json',
    tasks: gateTasks,
    five_gates_declared: ['plan', 'build', 'test', 'security', 'deliver'],
    all_applicable_passed: taskResults.every((item) => item.gates.failed.length === 0),
    not_applicable_explained: {
      'CF-2026-301': ['build', 'test'],
    },
    negative_security: securityNegative,
    at: new Date().toISOString(),
  };
  writeJson(path.join(M3_EVIDENCE, 'gates-summary.json'), gatesReport);

  const failures = checks.filter((item) => !item.passed);
  const report = {
    schema: 'codeforge.m3-pilot-report/v1',
    milestone: 'M3',
    generated_at: new Date().toISOString(),
    environment: {
      host: process.platform,
      node: process.version,
      repository_root: relative(ROOT),
      git_repository: false,
      worktree_mode: 'directory-isolation',
      sandbox_mode: 'policy-v2',
      real_llm_calls: 0,
      runtime_ready: 0,
      hard_limit_config: concurrencyPolicy.layers.hard,
      hard_limit_exercised: false,
      certification_scope: 'local scheduler, not LLM load',
    },
    summary: {
      technical_gate: failures.length === 0 ? 'candidate-pass' : 'candidate-fail',
      G3_T: failures.length === 0 ? 'candidate-pass' : 'candidate-fail',
      G3_R: 'not-claimed',
      runtime_ready: 0,
      checks_total: checks.length,
      checks_passed: checks.length - failures.length,
      checks_failed: failures.length,
      tasks: taskSummaries.length,
      repair_rate: `${repairs.summary.repaired}/${repairs.summary.total}`,
      certified_concurrency: concurrencyPolicy.layers.certified,
      min_saved_pct: Math.min(...efficiencyChecks.map((item) => item.totals.saved_pct)),
      max_saved_pct: Math.max(...efficiencyChecks.map((item) => item.totals.saved_pct)),
      roi_records: roi.summary.total,
      evaluator_all_passed: evaluator.tasks.every((item) => item.passed),
      evaluator_calibration_score: evaluator.calibration.degraded_score,
    },
    policies: {
      quality_gate: 'specs/quality-gate-policy.v1.json',
      auto_repair: 'specs/auto-repair-policy.v1.json',
      evaluator: 'specs/evaluator-policy.v1.json',
      dedupe: 'specs/dedupe-policy.v1.json',
      roi: 'specs/roi-policy.v1.json',
      efficiency: 'specs/efficiency-profile.v1.json',
      concurrency: 'specs/concurrency-policy.v2.json',
      sandbox: 'specs/sandbox-policy.v2.json',
      routing: 'specs/model-routing.v2.json',
    },
    context: {
      index_file: relative(CONTEXT_INDEX_V1_FILE),
      schema: index.schema,
      version: index.version,
      files: index.file_count,
      total_bytes: index.total_bytes,
      generated_at: index.generated_at,
    },
    memory: {
      ...memoryStats,
      entries_file: 'memory/entries.jsonl',
    },
    permissions,
    budget,
    routing,
    dedupe,
    sandbox,
    tasks: taskSummaries,
    gates: gatesReport,
    efficiency: {
      profile: relative(EFFICIENCY_PROFILE),
      threshold: profile.thresholds,
      tasks: efficiencyChecks.map((item) => ({
        task_id: item.task_id,
        saved_pct: item.totals.saved_pct,
        full_corpus_saved_pct: item.totals.full_corpus_saved_pct,
        critical_file_misses: item.totals.critical_file_misses,
        selected_files: item.totals.selected_files,
        baseline_tokens: item.totals.baseline_tokens,
        actual_tokens: item.totals.actual_tokens,
        ok: item.ok,
      })),
      all_ok: allEfficiencyOk,
    },
    repairs: repairs.report,
    evaluator,
    roi,
    pressure,
    observability: {
      ...observability,
      events_file: relative(M3_EVENTS),
    },
    checks: {
      total: checks.length,
      passed: checks.length - failures.length,
      failed: failures.length,
      items: checks,
    },
    artifacts: {
      report: relative(REPORT_FILE),
      state_root: relative(M3_STATE),
      evidence_root: relative(M3_EVIDENCE),
      routing: 'pilots/m3/routing/cases.json',
      dedupe: 'pilots/m3/dedupe/decisions',
      evaluator: 'pilots/m3/evaluator',
      roi: 'pilots/m3/roi',
      repair: 'pilots/m3/repair/cases',
      pressure: relative(PRESSURE_EVIDENCE),
      context_index: relative(CONTEXT_INDEX_V1_FILE),
    },
    limitations: [
      'M3 仍是本地技术骨架，不是真实 LLM 多 Agent 业务交付。',
      'runtime_ready 保持 0；40 个角色尚未在真实运行时健康检查。',
      '并发 8 是本地调度器画像，不是 LLM/API 速率限制证据；hard 12 未实际运行。',
      '沙箱是策略级白名单与审计，不是 OS 级文件/网络隔离。',
      'Token、节省率与 ROI 是合成估算，不代表真实计费。',
      '质量门禁与自动修复基于合成任务和故障注入；G3-R 未宣称通过。',
    ],
    at: new Date().toISOString(),
  };
  writeJson(REPORT_FILE, report);
  console.log(JSON.stringify({
    ok: failures.length === 0,
    report: relative(REPORT_FILE),
    checks: `${checks.length - failures.length}/${checks.length}`,
    failed: failures.map((item) => item.id),
  }, null, 2));
  if (failures.length) process.exit(1);
}

try {
  main();
} catch (error) {
  console.error(error?.stack ?? String(error));
  process.exit(1);
}