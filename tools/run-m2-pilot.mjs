import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  planTask,
  startNode,
  completeNode,
  resumeTask,
  requeueBlocked,
  statusTask,
  validateTask,
  validateCard,
} from './orchestrator.mjs';
import { detectCycle, validateGraph } from './task-graph.mjs';
import { readEvents, summarizeEvents } from './observability.mjs';
import { buildContextIndex, contextForNode, searchContext, estimateSavings } from './context-index.mjs';
import {
  writeMemory,
  loadMemory,
  retrievalCases,
  searchMemory,
  validateMemoryEntry,
  sanitizeMemoryText,
  memorySummary,
} from './memory.mjs';
import { authorize, readAudit, auditSummary } from './permission-gate.mjs';
import {
  createWorkspace,
  workspaceDiff,
  mergeWorkspace,
  workspacePath,
  workspaceSummary,
} from './worktree.mjs';
import { runSandboxed, readSandboxAudit } from './sandbox.mjs';
import {
  createNodeCheckpoint,
  verifyNodeCheckpoints,
  recoveryPlan,
  strongKillRecovery,
} from './checkpoint.mjs';
import { createHandoff, validateHandoff, handoffSummary } from './handoff.mjs';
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
  budgetSummary,
} from './token-budget.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CARDS_DIR = path.join(ROOT, 'pilots', 'm2', 'cards');
const EVIDENCE_DIR = path.join(ROOT, 'pilots', 'm2', 'evidence');
const RUN_DIR = path.join(ROOT, 'state', 'm2', 'tasks');
const EVENTS_FILE = path.join(ROOT, 'state', 'm2', 'events.jsonl');
const PERMISSION_AUDIT = path.join(ROOT, 'state', 'm2', 'audit', 'permission.jsonl');
const REPORT_FILE = path.join(ROOT, 'pilots', 'report-m2.json');
const TASK_IDS = ['CF-2026-201', 'CF-2026-202', 'CF-2026-203'];
const STAGE_TOKENS = { plan: 30000, build: 50000, gate: 25000, review: 20000, deliver: 20000 };

const checks = [];
const failures = [];

function check(name, ok, detail = '') {
  checks.push({ name, ok });
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function relative(file) {
  return path.relative(ROOT, file).replaceAll('\\', '/');
}

function resetGenerated() {
  fs.rmSync(path.join(ROOT, 'state', 'm2'), { recursive: true, force: true });
  fs.rmSync(EVIDENCE_DIR, { recursive: true, force: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  for (const taskId of TASK_IDS) {
    fs.rmSync(path.join(ROOT, 'state', 'checkpoints', taskId), { recursive: true, force: true });
  }
}

function prepareShared() {
  resetGenerated();
  const memoryFile = writeMemory();
  const memoryEntries = loadMemory(memoryFile);
  const index = buildContextIndex({ write: true });
  return { memoryFile, memoryEntries, index };
}

function runPermissionCases(cards) {
  fs.rmSync(PERMISSION_AUDIT, { force: true });
  const cases = [
    { name: 'role_allow', roleId: 'requirement-analyst', tool: 'filesystem.read', card: cards['CF-2026-201'], expected: 'allow' },
    { name: 'task_denied', roleId: 'requirement-analyst', tool: 'secret.read', card: cards['CF-2026-201'], expected: 'deny' },
    { name: 'role_denied', roleId: 'requirement-analyst', tool: 'database.write', card: cards['CF-2026-202'], expected: 'deny' },
    {
      name: 'high_risk_requires_approval',
      roleId: 'devops-engineer',
      tool: 'deployment.production',
      card: cards['CF-2026-201'],
      expected: 'requires_approval',
    },
    {
      name: 'high_risk_approved',
      roleId: 'devops-engineer',
      tool: 'database.migration',
      card: cards['CF-2026-202'],
      approved: true,
      expected: 'allow',
    },
    { name: 'unknown_tool', roleId: 'requirement-analyst', tool: 'not.a.tool', card: cards['CF-2026-201'], expected: 'deny' },
    { name: 'quality_gate', roleId: 'quality-security-lead', tool: 'quality.gate', card: cards['CF-2026-202'], expected: 'allow' },
    { name: 'out_of_scope', roleId: 'devops-engineer', tool: 'docker', card: cards['CF-2026-201'], expected: 'deny' },
  ];
  const results = cases.map((item) => {
    const result = authorize({ ...item, auditFile: PERMISSION_AUDIT });
    check(`permission ${item.name}`, result.decision === item.expected, `${result.decision}: ${result.reason}`);
    return { name: item.name, decision: result.decision, expected: item.expected, reason: result.reason, ok: result.decision === item.expected };
  });
  const audit = readAudit(PERMISSION_AUDIT);
  check('permission audit count', audit.length === cases.length, String(audit.length));
  return { schema: 'codeforge.permission-tests/v1', cases: results, summary: auditSummary(audit) };
}

function runBudgetCases(card) {
  const budget = createTokenBudget(card);
  check('budget created', Boolean(budget) && budget.total === card.token_budget.total);
  check('budget stages', Object.keys(budget.by_stage).every((stage) => budget.by_stage[stage].limit >= 0));

  const warning = evaluateBudget({ ...budget, used_total: Math.ceil(budget.total * 0.7) });
  const critical = evaluateBudget({ ...budget, used_total: Math.ceil(budget.total * 0.85) });
  const exhausted = evaluateBudget({ ...budget, used_total: budget.total });
  check('budget 70 warning', warning.status === 'warning', warning.status);
  check('budget 85 critical', critical.status === 'critical', critical.status);
  check('budget 100 exhausted', exhausted.status === 'exhausted' && exhausted.blocked === true, exhausted.status);

  const recorded = createTokenBudget(card);
  recordTokens(recorded, 'plan', Math.ceil(card.token_budget.total * 0.7));
  check('budget record warning', recorded.status === 'warning', recorded.status);
  recordTokens(recorded, 'plan', Math.ceil(card.token_budget.total * 0.15));
  check('budget record critical', recorded.status === 'critical', recorded.status);
  recordTokens(recorded, 'plan', Math.ceil(card.token_budget.total * 0.15));
  check('budget record exhausted', recorded.status === 'exhausted', recorded.status);
  check('budget stop new', canStartNewNode(recorded).allowed === false);

  const probeDir = path.join(ROOT, 'state', 'm2', 'budget-probe');
  const probeEvents = path.join(ROOT, 'state', 'm2', 'audit', 'budget-events.jsonl');
  const probe = planTask({
    card: path.join(CARDS_DIR, 'CF-2026-201.json'),
    out: probeDir,
    requireSpec: false,
    eventsFile: probeEvents,
  });
  check('budget probe plan', probe.ok, probe.errors?.join('; '));
  const probeStateFile = path.join(probeDir, 'state.json');
  const probeState = readJson(probeStateFile);
  probeState.token_budget.used_total = probeState.token_budget.total;
  probeState.token_budget.status = 'exhausted';
  writeJson(probeStateFile, probeState);
  const blocked = startNode({ task: probeDir, node: probeState.resume.next_nodes[0], eventsFile: probeEvents });
  check('budget blocks start', blocked.ok === false && blocked.error.includes('预算'), blocked.error ?? 'started');
  fs.rmSync(probeDir, { recursive: true, force: true });

  return {
    schema: 'codeforge.budget-tests/v1',
    total: card.token_budget.total,
    thresholds: { warning: warning.pct, critical: critical.pct, exhausted: exhausted.pct },
    blocked_start: blocked.ok === false,
    final: budgetSummary(recorded),
  };
}

function runSandboxCases() {
  const allowed = createWorkspace({
    taskId: 'CF-2026-202',
    nodeId: 'SANDBOX-ALLOW',
    roleId: 'devops-engineer',
  });
  fs.writeFileSync(
    path.join(allowed.dir, 'probe.js'),
    "const fs=require('node:fs');\nfs.writeFileSync('probe.txt', `secret=${process.env.MY_SECRET ?? 'absent'}`);\n",
    'utf8',
  );
  const previous = process.env.MY_SECRET;
  process.env.MY_SECRET = 'm2-secret-value';
  const allowedRun = runSandboxed({ workspace: allowed.dir, command: 'node', args: ['probe.js'], timeoutMs: 1000 });
  if (previous === undefined) delete process.env.MY_SECRET;
  else process.env.MY_SECRET = previous;
  const probeText = fs.existsSync(path.join(allowed.dir, 'probe.txt'))
    ? fs.readFileSync(path.join(allowed.dir, 'probe.txt'), 'utf8')
    : '';
  check('sandbox allowed run', allowedRun.ok, allowedRun.reason);
  check('sandbox env allowlist', probeText.includes('secret=absent') && !probeText.includes('m2-secret-value'), probeText);

  const deniedCommand = runSandboxed({ workspace: allowed.dir, command: 'powershell', args: ['-Command', 'echo hi'] });
  const deniedEscape = runSandboxed({ workspace: allowed.dir, command: 'node', args: ['../escape.js'] });
  const deniedEval = runSandboxed({ workspace: allowed.dir, command: 'node', args: ['-e', 'console.log(1)'] });
  const deniedOutside = runSandboxed({ workspace: path.join(ROOT, 'specs'), command: 'node', args: ['probe.js'] });
  check('sandbox denies powershell', deniedCommand.denied === true, deniedCommand.reason);
  check('sandbox denies path escape', deniedEscape.denied === true, deniedEscape.reason);
  check('sandbox denies eval', deniedEval.denied === true, deniedEval.reason);
  check('sandbox denies outside workspace', deniedOutside.denied === true, deniedOutside.reason);

  const timeout = createWorkspace({
    taskId: 'CF-2026-202',
    nodeId: 'SANDBOX-TIMEOUT',
    roleId: 'test-automation-engineer',
  });
  fs.writeFileSync(path.join(timeout.dir, 'hang.js'), 'setTimeout(() => {}, 3000);\n', 'utf8');
  const timeoutRun = runSandboxed({ workspace: timeout.dir, command: 'node', args: ['hang.js'], timeoutMs: 200 });
  check('sandbox timeout', timeoutRun.timedOut === true, timeoutRun.reason);

  const audit = readSandboxAudit();
  check('sandbox audit', audit.length >= 6, String(audit.length));
  return {
    schema: 'codeforge.sandbox-tests/v1',
    allowed: allowedRun,
    denials: {
      powershell: deniedCommand.reason,
      path_escape: deniedEscape.reason,
      eval: deniedEval.reason,
      outside_workspace: deniedOutside.reason,
    },
    timeout: timeoutRun.reason,
    audit_summary: {
      total: audit.length,
      allowed: audit.filter((entry) => entry.decision === 'allow').length,
      denied: audit.filter((entry) => entry.decision === 'deny').length,
      timed_out: audit.filter((entry) => entry.decision === 'timeout').length,
    },
  };
}

function runWorktreeCases() {
  const baseFiles = ['package.json'];
  const a = createWorkspace({ taskId: 'CF-2026-202', nodeId: 'WT-A', roleId: 'frontend-engineer', baseFiles });
  const b = createWorkspace({ taskId: 'CF-2026-202', nodeId: 'WT-B', roleId: 'backend-engineer', baseFiles });
  fs.appendFileSync(path.join(a.dir, 'package.json'), '\n// A\n', 'utf8');
  fs.appendFileSync(path.join(b.dir, 'package.json'), '\n// B\n', 'utf8');
  const conflictFirst = mergeWorkspace({ workspace: a.dir, targetDir: 'state/m2/worktree-merge/conflict' });
  const conflictSecond = mergeWorkspace({ workspace: b.dir, targetDir: 'state/m2/worktree-merge/conflict' });
  check('worktree first merge', conflictFirst.ok === true, conflictFirst.conflicts?.map((item) => item.file).join(','));
  check('worktree conflict detected', conflictSecond.ok === false && conflictSecond.conflicts.length > 0);
  check('worktree no cross write', !fs.existsSync(path.join(b.dir, 'package.json.only-a')) && !fs.existsSync(path.join(b.dir, 'a.txt')));

  const c = createWorkspace({ taskId: 'CF-2026-202', nodeId: 'WT-C', roleId: 'test-automation-engineer' });
  const d = createWorkspace({ taskId: 'CF-2026-202', nodeId: 'WT-D', roleId: 'quality-security-lead' });
  fs.writeFileSync(path.join(c.dir, 'c.txt'), 'c\n', 'utf8');
  fs.writeFileSync(path.join(d.dir, 'd.txt'), 'd\n', 'utf8');
  const mergeC = mergeWorkspace({ workspace: c.dir, targetDir: 'state/m2/worktree-merge/clean' });
  const mergeD = mergeWorkspace({ workspace: d.dir, targetDir: 'state/m2/worktree-merge/clean' });
  check('worktree clean merge C', mergeC.ok === true);
  check('worktree clean merge D', mergeD.ok === true);
  check(
    'worktree clean files',
    fs.existsSync(path.join(ROOT, 'state/m2/worktree-merge/clean/c.txt')) &&
      fs.existsSync(path.join(ROOT, 'state/m2/worktree-merge/clean/d.txt')),
  );

  return {
    schema: 'codeforge.worktree-tests/v1',
    conflict: {
      first_ok: conflictFirst.ok,
      second_ok: conflictSecond.ok,
      conflicts: conflictSecond.conflicts,
    },
    clean: { merged: [mergeC.ok, mergeD.ok], files: 2 },
    isolated: { a: workspaceSummary(a.dir), b: workspaceSummary(b.dir) },
  };
}

function runContextCases(index) {
  const queries = [
    { name: 'permission_matrix', query: 'permission matrix', expect: 'permission-matrix' },
    { name: 'scheduler_concurrency', query: 'scheduler concurrency', expect: 'scheduler' },
    { name: 'memory_retrieval', query: 'memory retrieval', expect: 'memory' },
  ];
  const results = [];
  for (const item of queries) {
    const hits = searchContext(index, item.query, { limit: 8, exclude: ['specs/context-index'] });
    const hit = hits.some((entry) => entry.path.includes(item.expect) || entry.path.includes('concurrency-policy'));
    check(`context ${item.name}`, hits.length > 0 && hit, hits.map((entry) => entry.path).join(','));
    results.push({
      name: item.name,
      query: item.query,
      hits: hits.slice(0, 5).map((entry) => ({ path: entry.path, score: entry.score })),
      savings: estimateSavings(index, hits),
      ok: hits.length > 0 && hit,
    });
  }
  const best = results[0].savings;
  check('context index files', index.file_count > 50, String(index.file_count));
  check('context selected smaller', best.selected_bytes < best.total_bytes, `${best.selected_bytes}/${best.total_bytes}`);
  return {
    schema: 'codeforge.context-tests/v1',
    file_count: index.file_count,
    total_bytes: index.total_bytes,
    queries: results,
    best_savings: best,
  };
}

function runMemoryCases(entries) {
  const validations = entries.map((entry) => validateMemoryEntry(entry));
  check('memory entries 20', entries.length === 20, String(entries.length));
  check('memory entries valid', validations.every((item) => item.ok), validations.filter((item) => !item.ok).map((item) => item.errors).flat().join('; '));
  const cases = retrievalCases(entries);
  check('memory retrieval 20/20', cases.every((item) => item.ok), cases.filter((item) => !item.ok).map((item) => item.id).join(','));
  const redacted = sanitizeMemoryText('password=abc123 token=abcdefghijklmnop');
  check('memory secret redacted', redacted.redactions.length >= 2 && !redacted.text.includes('abc123'), redacted.text);
  const bad = structuredClone(entries[0]);
  bad.text = 'api_key=' + ['sk', 'abcdefghijklmnopqrstuvwx'].join('-');
  check('memory secret rejected', validateMemoryEntry(bad).ok === false);
  const failureHits = searchMemory(entries, 'worktree conflict', { scope: 'failure-cases', limit: 3 });
  check('memory scope filter', failureHits.length > 0 && failureHits.every((item) => item.scope === 'failure-cases'));
  return {
    schema: 'codeforge.memory-tests/v1',
    summary: memorySummary(entries),
    retrieval: { total: cases.length, passed: cases.filter((item) => item.ok).length, cases },
    redaction: redacted,
    scope_filter: failureHits.map((item) => item.id),
  };
}

function createNodeWorkspace(taskId, node) {
  const created = createWorkspace({ taskId, nodeId: node.id, roleId: node.owner_role });
  const stageDirectory = { plan: 'plan', build: 'build', gate: 'reports', review: 'review', deliver: 'deliver' }[node.stage];
  const fileName = node.stage === 'gate' ? `${node.owner_role}.json` : `${node.owner_role}.md`;
  let sandboxResult = null;
  let sandboxRuns = 0;

  if (taskId === 'CF-2026-202' && node.owner_role === 'devops-engineer' && node.stage === 'build') {
    fs.writeFileSync(
      path.join(created.dir, 'sandbox-task.js'),
      "const fs=require('node:fs');\nfs.mkdirSync('build',{recursive:true});\nfs.writeFileSync('build/sandbox-result.txt', `sandbox=ok\\nsecret=${process.env.MY_SECRET ?? 'absent'}\\n`);\n",
      'utf8',
    );
    sandboxResult = runSandboxed({ workspace: created.dir, command: 'node', args: ['sandbox-task.js'], timeoutMs: 1200 });
    sandboxRuns = 1;
  }

  const artifact = path.join(created.dir, stageDirectory, fileName);
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  const content =
    node.stage === 'gate'
      ? `${JSON.stringify({ synthetic: true, task_id: taskId, node_id: node.id, role_id: node.owner_role, stage: node.stage, created_at: new Date().toISOString() }, null, 2)}\n`
      : `# ${node.title}\n\n- task: ${taskId}\n- node: ${node.id}\n- role: ${node.owner_role}\n- synthetic: true\n`;
  fs.writeFileSync(artifact, content, 'utf8');
  return {
    workspace: created.dir,
    workspaceRel: relative(created.dir),
    diff: workspaceDiff(created.dir),
    sandboxResult,
    sandboxRuns,
  };
}

function tokensFor(node) {
  return STAGE_TOKENS[node.stage] ?? 20000;
}

function completeNodeWithEvidence(taskId, taskDir, graph, card, node, index, memoryEntries, evidenceRoot) {
  const state = readJson(path.join(taskDir, 'state.json'));
  const stateNode = state.nodes.find((item) => item.node_id === node.id);
  if (!stateNode || stateNode.status !== 'running') {
    throw new Error(`node ${node.id} is not running`);
  }
  const context = contextForNode(index, node, { limit: 5 });
  let memoryHits = searchMemory(memoryEntries, `${node.owner_role} ${node.stage} ${node.title}`, { limit: 3 });
  if (!memoryHits.length) memoryHits = searchMemory(memoryEntries, 'memory', { limit: 3 });
  const workspace = createNodeWorkspace(taskId, node);
  const dependents = graph.nodes.filter((item) => item.depends_on.includes(node.id)).map((item) => item.id);
  const tokensUsed = tokensFor(node);

  const nodeEvidenceRel = relative(path.join(evidenceRoot, `${node.id}.json`));
  const handoffRel = relative(path.join(evidenceRoot, `handoff-${node.id}.json`));
  const handoff = createHandoff({
    node_id: node.id,
    role_id: node.owner_role,
    decision: `完成 ${node.stage} 节点 ${node.id}（${node.title}）`,
    evidence: [nodeEvidenceRel],
    changed_files: workspace.diff.changed,
    risks: [
      'M2 合成证据，不代表真实 LLM 业务交付',
      ...(workspace.sandboxResult && !workspace.sandboxResult.ok ? [`沙箱执行未通过：${workspace.sandboxResult.reason}`] : []),
    ],
    next_action: dependents.length ? `继续 ${dependents.join(', ')}` : '完成并进入结果汇总',
    tokens_used: tokensUsed,
  });
  const handoffValidation = validateHandoff(handoff, {
    requiredFields: card.handoff?.required_fields ?? undefined,
  });
  if (!handoffValidation.ok) throw new Error(`handoff invalid: ${handoffValidation.errors.join('; ')}`);

  const evidence = {
    schema: 'codeforge.m2-node-evidence/v1',
    synthetic: true,
    disclaimer: 'M2 runtime pilot evidence only; not a real agent or business deliverable.',
    task_id: taskId,
    node_id: node.id,
    role_id: node.owner_role,
    stage: node.stage,
    context: {
      query: context.query,
      files: context.selected.map((item) => item.path),
      savings: context.savings,
    },
    memory: memoryHits.map((item) => ({ id: item.id, scope: item.scope, title: item.title, score: item.score })),
    workspace: {
      path: workspace.workspaceRel,
      diff: workspace.diff,
    },
    sandbox: workspace.sandboxResult,
    handoff,
    tokens_used: tokensUsed,
    checks: [
      { name: 'handoff_valid', ok: handoffValidation.ok },
      { name: 'context_selected', ok: context.selected.length > 0 },
      { name: 'memory_hits', ok: memoryHits.length > 0 },
      { name: 'workspace_changed', ok: workspace.diff.changed.length > 0 },
      { name: 'sandbox', ok: !workspace.sandboxResult || workspace.sandboxResult.ok },
    ],
    generated_at: new Date().toISOString(),
  };
  writeJson(path.join(ROOT, nodeEvidenceRel), evidence);
  writeJson(path.join(ROOT, handoffRel), handoff);

  const completed = completeNode({
    task: taskDir,
    node: node.id,
    evidence: [nodeEvidenceRel, handoffRel],
    handoff,
    tokensUsed,
    contextFiles: [...new Set(context.selected.map((item) => item.path))],
    memoryHits: [...new Set(memoryHits.map((item) => item.id))],
    workspace: workspace.workspaceRel,
    sandboxRuns: workspace.sandboxRuns,
    eventsFile: EVENTS_FILE,
  });
  if (!completed.ok) throw new Error(completed.error ?? `complete failed: ${node.id}`);
  const checkpoint = createNodeCheckpoint(taskDir, node.id);
  if (!checkpoint.ok) throw new Error(checkpoint.error ?? `checkpoint failed: ${node.id}`);
  return {
    node_id: node.id,
    role_id: node.owner_role,
    stage: node.stage,
    tokens_used: tokensUsed,
    workspace: workspace.workspaceRel,
    changed_files: workspace.diff.changed,
    sandbox: workspace.sandboxResult,
    handoff,
    checkpoint: checkpoint.path,
  };
}

function driveTask(taskId, taskDir, graph, card, index, memoryEntries, evidenceRoot, observedRef) {
  let guard = 0;
  while (guard < 40) {
    const status = schedulerStatus(taskDir);
    if (status.running_count === 0) {
      if (!status.ready.length) break;
      const dispatch = dispatchNext({ task: taskDir, max: status.limits.soft, eventsFile: EVENTS_FILE });
      observedRef.value = Math.max(observedRef.value, dispatch.running_after, dispatch.dispatched.length);
      if (!dispatch.dispatched.length) break;
      continue;
    }
    for (const nodeId of status.running) {
      const node = graph.nodes.find((item) => item.id === nodeId);
      if (!node) throw new Error(`unknown running node: ${nodeId}`);
      completeNodeWithEvidence(taskId, taskDir, graph, card, node, index, memoryEntries, evidenceRoot);
    }
    const dispatch = dispatchNext({ task: taskDir, max: status.limits.soft, eventsFile: EVENTS_FILE });
    observedRef.value = Math.max(observedRef.value, dispatch.running_after, dispatch.dispatched.length);
    guard += 1;
  }
  if (guard >= 40) throw new Error('scheduler loop guard exceeded');
  return observedRef.value;
}

function mergeTaskWorkspaces(taskId, graph) {
  return graph.nodes.map((node) => {
    const workspace = workspacePath(taskId, node.id);
    const merged = mergeWorkspace({ workspace, targetDir: `state/m2/merge/${taskId}` });
    return { node_id: node.id, ...merged, target: relative(merged.target) };
  });
}

function collectTaskOutcome(taskId, card, plan, observed, extraChecks, extra = {}) {
  const taskDir = path.resolve(ROOT, plan.task_dir);
  const evidenceRoot = path.join(EVIDENCE_DIR, taskId);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const state = readJson(path.join(taskDir, 'state.json'));
  const status = statusTask({ task: taskDir });
  const validation = validateTask({ task: taskDir, requireSpec: false });
  const checkpoints = verifyNodeCheckpoints(taskDir);
  const recovery = recoveryPlan(taskDir);
  const handoffs = state.nodes.filter((node) => node.status === 'done').map((node) => node.handoff).filter(Boolean);
  const merges = mergeTaskWorkspaces(taskId, graph);
  const events = readEvents(EVENTS_FILE).filter((event) => event.task_id === taskId);
  const eventCounts = {};
  for (const event of events) eventCounts[event.event] = (eventCounts[event.event] ?? 0) + 1;

  const taskChecks = {
    plan_ok: plan.ok,
    validation_ok: validation.ok,
    task_done: status.status === 'done',
    all_nodes_done: status.by_status.done === status.nodes,
    node_count: state.nodes.length === card.routing.agents.length,
    concurrency_respected: observed <= effectiveLimits(graph, card.tier).soft,
    concurrency_observed: observed >= Math.min(effectiveLimits(graph, card.tier).soft, graph.nodes.length),
    handoffs_complete: state.nodes.filter((node) => node.status === 'done').every((node) => node.handoff && validateHandoff(node.handoff).ok),
    contexts_recorded: state.nodes.filter((node) => node.status === 'done').every((node) => Array.isArray(node.context_files) && node.context_files.length > 0),
    memory_recorded: state.nodes.filter((node) => node.status === 'done').every((node) => Array.isArray(node.memory_hits) && node.memory_hits.length > 0),
    workspaces_recorded: state.nodes.filter((node) => node.status === 'done').every((node) => typeof node.workspace === 'string' && node.workspace.length > 0),
    tokens_recorded: state.nodes.filter((node) => node.status === 'done').every((node) => Number.isInteger(node.tokens_used) && node.tokens_used > 0),
    budget_recorded: Boolean(state.token_budget) && state.token_budget.used_total > 0,
    checkpoints_ok: checkpoints.ok,
    merges_ok: merges.every((item) => item.ok === true),
    events_plan: eventCounts.plan === 1,
    events_start: (eventCounts.start ?? 0) >= state.nodes.length,
    events_complete: (eventCounts.complete ?? 0) >= state.nodes.length,
    events_schedule: (eventCounts.schedule ?? 0) >= state.nodes.length,
    no_failures: (eventCounts.fail ?? 0) === 0,
    artifact_hashes: state.artifacts.every((artifact) => /^[a-f0-9]{64}$/.test(artifact.sha256)),
    ...extraChecks,
  };
  for (const [name, ok] of Object.entries(taskChecks)) {
    check(`${taskId} ${name}`, ok);
  }

  const summary = {
    schema: 'codeforge.m2-task-summary/v1',
    synthetic: true,
    task_id: taskId,
    tier: card.tier,
    plan,
    status,
    validation,
    checkpoints,
    recovery,
    handoffs: handoffSummary(handoffs),
    merges,
    token_budget: budgetSummary(state.token_budget),
    observed_concurrency: observed,
    event_counts: eventCounts,
    checks: taskChecks,
    extra,
    generated_at: new Date().toISOString(),
  };
  writeJson(path.join(evidenceRoot, 'task-summary.json'), summary);

  return {
    task_id: taskId,
    tier: card.tier,
    title: card.title,
    ok: Object.values(taskChecks).every(Boolean),
    nodes: state.nodes.length,
    edges: graph.edges.length,
    stages: [...new Set(graph.nodes.map((node) => node.stage))],
    max_concurrency: graph.policy.max_concurrency,
    hard_limit: graph.policy.hard_limit,
    observed_concurrency: observed,
    task_dir: relative(taskDir),
    evidence_dir: relative(evidenceRoot),
    checks: taskChecks,
    token_budget: budgetSummary(state.token_budget),
    checkpoints: checkpoints.done_nodes,
    recovery,
    handoffs: handoffSummary(handoffs),
    event_counts: eventCounts,
    extra,
  };
}

function runTask(taskId, card, index, memoryEntries) {
  const evidenceRoot = path.join(EVIDENCE_DIR, taskId);
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const taskDir = path.join(RUN_DIR, taskId);
  const plan = planTask({
    card: path.join(CARDS_DIR, `${taskId}.json`),
    out: taskDir,
    requireSpec: false,
    eventsFile: EVENTS_FILE,
  });
  check(`${taskId} plan`, plan.ok, plan.errors?.join('; '));
  if (!plan.ok) throw new Error(`${taskId} plan failed: ${plan.errors?.join('; ')}`);
  let graph = readJson(path.join(taskDir, 'task-graph.json'));
  const limits = effectiveLimits(graph, card.tier);
  check(`${taskId} soft limit`, graph.policy.max_concurrency === limits.soft, String(graph.policy.max_concurrency));
  check(`${taskId} hard limit`, graph.policy.hard_limit >= limits.soft, String(graph.policy.hard_limit));

  const initial = dispatchNext({ task: taskDir, max: limits.soft, eventsFile: EVENTS_FILE });
  const observedRef = { value: Math.max(initial.running_after, initial.dispatched.length) };
  check(`${taskId} initial dispatch`, initial.dispatched.length === limits.soft, String(initial.dispatched.length));
  const extra = { initial_dispatch: initial.dispatched, limits };

  if (taskId === 'CF-2026-201') {
    const status = schedulerStatus(taskDir);
    const extraNode = status.ready[0];
    const seventh = extraNode
      ? startNode({ task: taskDir, node: extraNode, eventsFile: EVENTS_FILE })
      : { ok: false, error: 'no ready node for soft-limit probe' };
    check('CF-2026-201 soft rejection', seventh.ok === false && seventh.error.includes('concurrency cap'), seventh.error ?? 'started');
    extra.soft_rejection = { ok: seventh.ok === false, error: seventh.error, ready_at_probe: status.ready };
  }

  const observed = driveTask(taskId, taskDir, graph, card, index, memoryEntries, evidenceRoot, observedRef);
  graph = readJson(path.join(taskDir, 'task-graph.json'));

  const sandboxEvidence = (() => {
    if (taskId !== 'CF-2026-202') return null;
    const state = readJson(path.join(taskDir, 'state.json'));
    const node = state.nodes.find((item) => item.handoff?.role_id === 'devops-engineer' || item.node_id === 'D');
    const devopsState = state.nodes.find((item) => item.workspace && readJson(path.join(taskDir, 'task-graph.json')).nodes.find((g) => g.id === item.node_id)?.owner_role === 'devops-engineer');
    const workspace = devopsState ? path.resolve(ROOT, devopsState.workspace) : null;
    const file = workspace ? path.join(workspace, 'build', 'sandbox-result.txt') : null;
    return {
      node: devopsState?.node_id ?? null,
      sandbox_runs: devopsState?.sandbox_runs ?? 0,
      file: file ? relative(file) : null,
      content: file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null,
      ok: Boolean(file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('secret=absent')),
    };
  })();

  const extraChecks = {};
  if (taskId === 'CF-2026-202') extraChecks.sandbox_evidence = sandboxEvidence?.ok === true;
  if (taskId === 'CF-2026-201') extraChecks.soft_rejected = extra.soft_rejection?.ok === true;

  return collectTaskOutcome(taskId, card, plan, observed, extraChecks, { ...extra, sandbox_evidence: sandboxEvidence });
}

function runTask203(card, index, memoryEntries) {
  const taskId = 'CF-2026-203';
  const evidenceRoot = path.join(EVIDENCE_DIR, taskId);
  fs.mkdirSync(evidenceRoot, { recursive: true });
  const taskDir = path.join(RUN_DIR, taskId);
  const plan = planTask({
    card: path.join(CARDS_DIR, `${taskId}.json`),
    out: taskDir,
    requireSpec: false,
    eventsFile: EVENTS_FILE,
  });
  check(`${taskId} plan`, plan.ok, plan.errors?.join('; '));
  if (!plan.ok) throw new Error(`${taskId} plan failed: ${plan.errors?.join('; ')}`);
  let graph = readJson(path.join(taskDir, 'task-graph.json'));
  const limits = effectiveLimits(graph, card.tier);
  check(`${taskId} soft limit`, graph.policy.max_concurrency === limits.soft, String(graph.policy.max_concurrency));
  check(`${taskId} hard limit`, graph.policy.hard_limit >= limits.soft, String(graph.policy.hard_limit));

  const initial = dispatchNext({ task: taskDir, max: limits.soft, eventsFile: EVENTS_FILE });
  const observedRef = { value: Math.max(initial.running_after, initial.dispatched.length) };
  check(`${taskId} initial dispatch`, initial.dispatched.length === limits.soft, String(initial.dispatched.length));

  const runningBefore = schedulerStatus(taskDir).running;
  const first = runningBefore[0];
  completeNodeWithEvidence(taskId, taskDir, graph, card, graph.nodes.find((node) => node.id === first), index, memoryEntries, evidenceRoot);
  const crashTarget = runningBefore[1];
  const kill = strongKillRecovery(taskDir, crashTarget);
  const beforeResume = readJson(path.join(taskDir, 'state.json'));
  const resume = resumeTask({ task: taskDir, force: true, eventsFile: EVENTS_FILE });
  const afterResume = statusTask({ task: taskDir });
  const requeue = requeueBlocked({ task: taskDir, eventsFile: EVENTS_FILE, reason: 'M2 hard-kill recovery requeue' });
  const afterRequeue = statusTask({ task: taskDir });
  check('CF-2026-203 kill simulated', kill.ok === true);
  check('CF-2026-203 resume refuses orphan', resume.ok === true && afterResume.by_status.blocked === 2, JSON.stringify(afterResume.by_status));
  check('CF-2026-203 requeue', requeue.ok === true && afterRequeue.by_status.blocked === 0, JSON.stringify(afterRequeue.by_status));

  const observed = driveTask(taskId, taskDir, graph, card, index, memoryEntries, evidenceRoot, observedRef);
  graph = readJson(path.join(taskDir, 'task-graph.json'));

  const recovery = {
    crash_node: crashTarget,
    done_before_crash: beforeResume.nodes.filter((node) => node.status === 'done').length,
    checkpoints_before_crash: beforeResume.checkpoints.filter((item) => item.id?.startsWith('node-')).length,
    blocked_after_resume: afterResume.by_status.blocked,
    requeued: requeue.requeued,
    next_after_requeue: requeue.next_nodes,
    observed_concurrency: observed,
  };
  return collectTaskOutcome(taskId, card, plan, observed, {
    recovery_kill: kill.ok === true,
    recovery_blocked: afterResume.by_status.blocked === 2,
    recovery_requeued: requeue.ok === true && (afterRequeue.by_status.blocked ?? 0) === 0,
  }, { limits, initial_dispatch: initial.dispatched, recovery });
}

function main() {
  const shared = prepareShared();
  const cards = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(path.join(CARDS_DIR, `${taskId}.json`))]));
  for (const taskId of TASK_IDS) {
    const validation = validateCard(cards[taskId], { requireSpec: false });
    check(`${taskId} card valid`, validation.ok, validation.errors.join('; '));
  }

  const permission = runPermissionCases(cards);
  const budget = runBudgetCases(cards['CF-2026-201']);
  const sandbox = runSandboxCases();
  const worktree = runWorktreeCases();
  const context = runContextCases(shared.index);
  const memory = runMemoryCases(shared.memoryEntries);

  const tasks = [];
  for (const taskId of ['CF-2026-201', 'CF-2026-202']) {
    tasks.push(runTask(taskId, cards[taskId], shared.index, shared.memoryEntries));
  }
  tasks.push(runTask203(cards['CF-2026-203'], shared.index, shared.memoryEntries));

  const cycleGraph = structuredClone(readJson(path.join(RUN_DIR, 'CF-2026-203', 'task-graph.json')));
  cycleGraph.edges.push({ from: cycleGraph.nodes.at(-1).id, to: cycleGraph.nodes[0].id, type: 'finish-to-start' });
  const cycle = detectCycle(cycleGraph);
  check('negative cycle detection', Boolean(cycle));
  const negativeChecks = [
    {
      name: 'concurrency_soft_rejected',
      ok: tasks.find((task) => task.task_id === 'CF-2026-201')?.extra?.soft_rejection?.ok === true,
      detail: tasks.find((task) => task.task_id === 'CF-2026-201')?.extra?.soft_rejection?.error ?? '',
    },
    { name: 'budget_exhausted_blocks_start', ok: budget.blocked_start === true, detail: '100% budget start refused' },
    {
      name: 'permission_denied_audited',
      ok: permission.cases.some((item) => item.name === 'task_denied' && item.ok) && permission.summary.total >= 8,
      detail: `audit ${permission.summary.total}`,
    },
    { name: 'high_risk_requires_approval', ok: permission.cases.some((item) => item.name === 'high_risk_requires_approval' && item.ok) },
    { name: 'sandbox_powershell_denied', ok: sandbox.denials.powershell !== undefined, detail: sandbox.denials.powershell },
    { name: 'sandbox_path_escape_denied', ok: sandbox.denials.path_escape !== undefined, detail: sandbox.denials.path_escape },
    { name: 'sandbox_timeout', ok: sandbox.timeout === 'timeout exceeded', detail: sandbox.timeout },
    { name: 'worktree_conflict_detected', ok: worktree.conflict.second_ok === false && worktree.conflict.conflicts.length > 0 },
    { name: 'memory_secret_redacted', ok: memory.redaction.redactions.length >= 2 },
    { name: 'cycle_detection', ok: Boolean(cycle), detail: cycle ? cycle.join(' -> ') : 'no cycle' },
  ];
  for (const item of negativeChecks) check(`negative ${item.name}`, item.ok, item.detail);

  const allEvents = readEvents(EVENTS_FILE).filter((event) => TASK_IDS.includes(event.task_id));
  const taskChecks = tasks.flatMap((task) => Object.entries(task.checks).map(([name, ok]) => ({ task: task.task_id, name, ok })));
  const checksTotal = taskChecks.length + negativeChecks.length;
  const checksPassed = taskChecks.filter((item) => item.ok).length + negativeChecks.filter((item) => item.ok).length;
  const report = {
    schema: 'codeforge.m2-pilot-report/v1',
    version: '1.0.0',
    kind: 'm2-runtime-pilot',
    generated_at: new Date().toISOString(),
    environment: {
      git_repository: false,
      worktree_mode: 'directory-isolation',
      sandbox_mode: 'policy-v1',
      memory_mode: 'readonly-synthetic',
      context_index: 'v0',
      runtime_ready: 0,
    },
    limitations: [
      'This is an M2 technical runtime skeleton, not real LLM multi-agent business delivery.',
      'Evidence is synthetic fixtures that verify scheduling, permissions, isolation, memory and checkpoints.',
      'The repo is not a git repository; worktree isolation is directory-based with manifests, diffs and merge gates.',
      'Sandbox v1 is a policy sandbox: it blocks disallowed commands, path escapes, eval flags and env leakage, but does not provide OS-level filesystem or network isolation.',
      'Token usage is synthetic; real token cost, latency, API quota and P95 remain unmeasured.',
      'Concurrency 6 is observed locally; 8 is a hard configuration ceiling, not a 2.0 promise.',
      'Runtime_ready remains 0 until real agent runtimes and health checks exist.',
    ],
    tasks,
    negative_checks: negativeChecks,
    concurrency: {
      policy: loadConcurrencyPolicy(),
      max_observed: Math.max(...tasks.map((task) => task.observed_concurrency)),
      per_task: tasks.map((task) => ({ task_id: task.task_id, soft: task.max_concurrency, hard: task.hard_limit, observed: task.observed_concurrency })),
    },
    permissions: permission,
    budget,
    sandbox,
    worktree,
    context,
    memory,
    observability: summarizeEvents(allEvents),
    events_file: relative(EVENTS_FILE),
    summary: {
      tasks: tasks.length,
      passed: tasks.filter((task) => task.ok).length,
      failed: tasks.filter((task) => !task.ok).length,
      checks_total: checksTotal,
      checks_passed: checksPassed,
      negative_checks: negativeChecks.length,
      negative_passed: negativeChecks.filter((item) => item.ok).length,
      nodes: tasks.reduce((sum, task) => sum + task.nodes, 0),
      checkpoints: tasks.reduce((sum, task) => sum + task.checkpoints, 0),
      handoffs: tasks.reduce((sum, task) => sum + task.handoffs.count, 0),
      soft_limit: loadConcurrencyPolicy().layers.soft,
      hard_limit: loadConcurrencyPolicy().layers.hard,
      max_observed_concurrency: Math.max(...tasks.map((task) => task.observed_concurrency)),
      memory_retrieval: `${memory.retrieval.passed}/${memory.retrieval.total}`,
      context_files: context.file_count,
    },
  };

  writeJson(REPORT_FILE, report);
  const ok =
    report.summary.failed === 0 &&
    report.summary.checks_passed === report.summary.checks_total &&
    report.summary.negative_passed === report.summary.negative_checks;
  if (!ok) process.exitCode = 1;
  console.log(JSON.stringify(report, null, 2));
}

main();