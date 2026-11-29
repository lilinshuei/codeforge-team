import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateCard, validateTask, statusTask } from './orchestrator.mjs';
import { validateGraph } from './task-graph.mjs';
import { readEvents, summarizeEvents } from './observability.mjs';
import { effectiveLimits, loadConcurrencyPolicy, schedulerStatus } from './scheduler.mjs';
import { createTokenBudget, recordTokens, canStartNewNode, budgetSummary } from './token-budget.mjs';
import { authorize, readAudit, auditSummary, PERMISSION_HIGH_RISK } from './permission-gate.mjs';
import { createWorkspace, workspaceDiff, mergeWorkspace, cleanupWorkspace } from './worktree.mjs';
import { runSandboxed, readSandboxAudit, SANDBOX_POLICY } from './sandbox.mjs';
import { verifyNodeCheckpoints, recoveryPlan } from './checkpoint.mjs';
import { validateHandoff } from './handoff.mjs';
import {
  loadMemory,
  memorySummary,
  retrievalCases,
  sanitizeMemoryText,
  validateMemoryEntry,
  MEMORY_FILE_PATH,
} from './memory.mjs';
import {
  loadContextIndex,
  searchContext,
  estimateSavings,
  contextForNode,
  CONTEXT_INDEX_FILE,
} from './context-index.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];
const failures = [];
const TASK_IDS = ['CF-2026-201', 'CF-2026-202', 'CF-2026-203'];
const EXPECTED = {
  'CF-2026-201': { tier: 'standard', nodes: 8, soft: 6, hard: 8, observed: 6 },
  'CF-2026-202': { tier: 'standard', nodes: 6, soft: 3, hard: 6, observed: 3 },
  'CF-2026-203': { tier: 'full', nodes: 9, soft: 3, hard: 6, observed: 3 },
};
const STAGES = ['plan', 'build', 'gate', 'review', 'deliver'];
const TEMP = path.join(ROOT, 'state', '_m2-check');

function check(name, ok, detail = '') {
  checks.push({ name, ok });
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
}

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
}

function exists(relative) {
  return fs.existsSync(path.join(ROOT, relative));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function resetTemp() {
  fs.rmSync(TEMP, { recursive: true, force: true });
  fs.mkdirSync(TEMP, { recursive: true });
}

resetTemp();

const report = readJson('pilots/report-m2.json');
const cards = Object.fromEntries(TASK_IDS.map((id) => [id, readJson(`pilots/m2/cards/${id}.json`)]));
const graphs = Object.fromEntries(TASK_IDS.map((id) => [id, readJson(`state/m2/tasks/${id}/task-graph.json`)]));
const states = Object.fromEntries(TASK_IDS.map((id) => [id, readJson(`state/m2/tasks/${id}/state.json`)]));
const policy = loadConcurrencyPolicy();

// 1. M2 specification surface
const concurrency = readJson('specs/concurrency-policy.v1.json');
check('concurrency policy schema', concurrency.schema === 'codeforge.concurrency-policy/v1');
check('concurrency policy milestone', concurrency.milestone === 'M2');
check('concurrency certified 6', concurrency.layers.certified === 6);
check('concurrency soft 6', concurrency.layers.soft === 6);
check('concurrency hard 8', concurrency.layers.hard === 8);
check('concurrency tier lite 2/2/3', concurrency.by_tier.lite.soft === 2 && concurrency.by_tier.lite.hard === 3);
check('concurrency tier standard 6/8', concurrency.by_tier.standard.soft === 6 && concurrency.by_tier.standard.hard === 8);
check('concurrency stage gate 4/6', concurrency.by_stage.gate.soft === 4 && concurrency.by_stage.gate.hard === 6);
check('concurrency hard not target', concurrency.rules.some((rule) => rule.includes('不是调度目标')));
check('concurrency promotion evidence', concurrency.evidence_required_for_promotion.length === 5);
check('concurrency 40 != 40', concurrency.notes.some((note) => note.includes('组织规模与执行并发')));

const sandboxPolicy = readJson('specs/sandbox-policy.v1.json');
check('sandbox policy schema', sandboxPolicy.schema === 'codeforge.sandbox-policy/v1');
check('sandbox only node allowed', JSON.stringify(sandboxPolicy.allowed_commands) === JSON.stringify(['node']));
check('sandbox denies shell', ['bash', 'sh', 'cmd', 'powershell'].every((cmd) => sandboxPolicy.denied_commands.includes(cmd)));
check('sandbox denies network tools', ['curl', 'wget', 'ssh', 'scp'].every((cmd) => sandboxPolicy.denied_commands.includes(cmd)));
check('sandbox max timeout', sandboxPolicy.max_timeout_ms === 5000);
check('sandbox residual risk honest', sandboxPolicy.residual_risks.some((item) => item.includes('OS') && item.includes('隔离')));
check('sandbox audit path', sandboxPolicy.audit_file === 'state/m2/sandbox/audit.jsonl');

const handoffSchema = readJson('specs/handoff.schema.json');
check('handoff schema id', handoffSchema.$id?.includes('handoff') || handoffSchema.title?.includes('Handoff'));
for (const field of ['decision', 'evidence', 'changed_files', 'risks', 'next_action']) {
  check(`handoff schema requires ${field}`, handoffSchema.required.includes(field));
}
check('handoff schema version', handoffSchema.properties?.schema?.const === 'codeforge.handoff/v1');

const memorySchema = readJson('specs/memory-entry.schema.json');
check('memory schema version', memorySchema.properties?.schema?.const === 'codeforge.memory/v1');
check('memory schema scopes', (memorySchema.properties?.scope?.enum ?? []).length === 7);
check('memory schema synthetic', memorySchema.required.includes('synthetic'));

const stateSchema = readJson('specs/state.schema.json');
check('state schema token budget', Boolean(stateSchema.properties.token_budget));
check('state schema handoff', Boolean(stateSchema.$defs.nodeState.properties.handoff));
check('state schema workspace', Boolean(stateSchema.$defs.nodeState.properties.workspace));
check('state schema sandbox runs', Boolean(stateSchema.$defs.nodeState.properties.sandbox_runs));

const cardSchema = readJson('specs/task-card-v2.schema.json');
check('card schema concurrency', Boolean(cardSchema.properties.concurrency));
check('card schema token budget', Boolean(cardSchema.properties.token_budget));
check('card schema handoff', Boolean(cardSchema.properties.handoff));
check('graph schema hard limit', Boolean(readJson('specs/task-graph.schema.json').properties.policy.properties.hard_limit));

// 2. Cards and graphs
for (const taskId of TASK_IDS) {
  const card = cards[taskId];
  const expected = EXPECTED[taskId];
  check(`${taskId} card valid`, validateCard(card).ok);
  check(`${taskId} tier`, card.tier === expected.tier);
  check(`${taskId} concurrency soft`, card.concurrency?.soft_limit === expected.soft);
  check(`${taskId} concurrency hard`, card.concurrency?.hard_limit === expected.hard);
  check(`${taskId} budget stages`, STAGES.every((stage) => Number.isInteger(card.token_budget?.by_stage?.[stage])));
  check(`${taskId} budget sum`, STAGES.reduce((sum, stage) => sum + card.token_budget.by_stage[stage], 0) <= card.token_budget.total);
  check(`${taskId} handoff contract`, card.handoff?.required === true && card.handoff?.schema === 'codeforge.handoff/v1');
  const graph = graphs[taskId];
  check(`${taskId} graph valid`, validateGraph(graph).ok);
  check(`${taskId} graph nodes`, graph.nodes.length === expected.nodes, String(graph.nodes.length));
  const limits = effectiveLimits(graph, card.tier, policy);
  check(`${taskId} effective soft`, limits.soft === expected.soft, String(limits.soft));
  check(`${taskId} effective hard`, limits.hard === expected.hard, String(limits.hard));
  check(`${taskId} graph cap`, graph.policy.max_concurrency === expected.soft);
  check(`${taskId} hard ceiling not promise`, limits.hard === 8 || limits.hard === 6);
}

// 3. Task runtime artifacts
const merged = {};
const taskSummaries = {};
for (const taskId of TASK_IDS) {
  const expected = EXPECTED[taskId];
  const taskDir = path.join(ROOT, 'state/m2/tasks', taskId);
  const taskReport = report.tasks.find((item) => item.task_id === taskId);
  const state = states[taskId];
  const graph = graphs[taskId];
  const card = cards[taskId];

  check(`${taskId} report ok`, taskReport?.ok === true);
  check(`${taskId} status done`, statusTask({ task: taskDir }).status === 'done');
  const validation = validateTask({ task: taskDir });
  check(`${taskId} revalidate`, validation.ok, validation.errors.join('; '));
  check(`${taskId} checkpoints verify`, verifyNodeCheckpoints(taskDir).ok);
  const recovery = recoveryPlan(taskDir);
  check(`${taskId} recovery plan`, recovery.ok && recovery.missing_checkpoints.length === 0);
  check(`${taskId} safe to resume`, state.resume?.safe_to_resume === true);
  check(`${taskId} done nodes`, state.nodes.filter((node) => node.status === 'done').length === expected.nodes);
  check(`${taskId} scheduler limits`, schedulerStatus(taskDir).limits.soft === expected.soft);
  check(`${taskId} scheduler idle`, schedulerStatus(taskDir).running_count === 0);

  const stageByNode = new Map(graph.nodes.map((node) => [node.id, node.stage]));
  const stageTotals = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
  let tokenSum = 0;
  let handoffsValid = true;
  let contextsRecorded = true;
  let memoryRecorded = true;
  let workspacesRecorded = true;
  let mergesValid = true;
  let sandboxEvidence = true;

  for (const stateNode of state.nodes) {
    const nodeId = stateNode.node_id;
    if (stateNode.status !== 'done') continue;
    tokenSum += stateNode.tokens_used ?? 0;
    stageTotals[stageByNode.get(nodeId)] += stateNode.tokens_used ?? 0;
    const handoff = stateNode.handoff;
    handoffsValid &&= Boolean(handoff) && validateHandoff(handoff, { requiredFields: card.handoff.required_fields }).ok;
    const handoffFile = path.join(ROOT, taskReport.evidence_dir, `handoff-${nodeId}.json`);
    if (fs.existsSync(handoffFile)) {
      const payload = JSON.parse(fs.readFileSync(handoffFile, 'utf8'));
      handoffsValid &&= validateHandoff(payload, { requiredFields: card.handoff.required_fields }).ok;
    } else {
      handoffsValid = false;
    }
    contextsRecorded &&= (stateNode.context_files?.length ?? 0) > 0;
    memoryRecorded &&= (stateNode.memory_hits?.length ?? 0) > 0;
    workspacesRecorded &&= typeof stateNode.workspace === 'string' && exists(stateNode.workspace);
    if (stateNode.workspace) {
      const manifestFile = path.join(ROOT, stateNode.workspace, '.codeforge-workspace.json');
      if (!fs.existsSync(manifestFile)) {
        workspacesRecorded = false;
      } else {
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        workspacesRecorded &&= manifest.schema === 'codeforge.workspace/v1' && manifest.isolated === true && manifest.task_id === taskId;
      }
      const diff = workspaceDiff(path.join(ROOT, stateNode.workspace));
      check(`${taskId} ${nodeId} workspace changed`, diff.changed.length > 0);
    }
    const mergeFile = path.join(ROOT, 'state/m2/merge', taskId, `.merge-${nodeId}.json`);
    if (fs.existsSync(mergeFile)) {
      const manifest = JSON.parse(fs.readFileSync(mergeFile, 'utf8'));
      mergesValid &&= manifest.applied.length > 0 && manifest.conflicts.length === 0;
    } else {
      mergesValid = false;
    }
    if (stateNode.sandbox_runs > 0) {
      sandboxEvidence = stateNode.sandbox_runs === (Number.isInteger(stateNode.sandbox_runs) ? stateNode.sandbox_runs : 0);
    }
  }

  check(`${taskId} handoffs valid`, handoffsValid);
  check(`${taskId} contexts recorded`, contextsRecorded);
  check(`${taskId} memory recorded`, memoryRecorded);
  check(`${taskId} workspaces recorded`, workspacesRecorded);
  check(`${taskId} merges recorded`, mergesValid);
  check(`${taskId} sandbox runs counted`, sandboxEvidence);
  check(`${taskId} tokens recorded`, tokenSum > 0 && state.token_budget.used_total === tokenSum, `${tokenSum}/${state.token_budget.used_total}`);
  check(`${taskId} budget recorded`, state.budgets.used_tokens === state.token_budget.used_total);
  check(`${taskId} budget status ok`, state.token_budget.status === 'ok');
  check(`${taskId} budget stage sums`, STAGES.every((stage) => state.token_budget.by_stage[stage].used === stageTotals[stage]));
  check(`${taskId} artifacts hashed`, state.artifacts.every((artifact) => /^[a-f0-9]{64}$/.test(artifact.sha256)));
  check(`${taskId} evidence files`, state.nodes.flatMap((node) => node.artifacts ?? []).every((file) => exists(file)));

  const summaryFile = path.join(ROOT, taskReport.evidence_dir, 'task-summary.json');
  if (fs.existsSync(summaryFile)) {
    taskSummaries[taskId] = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
  }
  const summary = taskSummaries[taskId];
  check(`${taskId} task summary`, summary?.schema === 'codeforge.m2-task-summary/v1' && summary?.synthetic === true);
  check(`${taskId} task summary checks`, Object.values(summary?.checks ?? {}).every(Boolean));
  merged[taskId] = fs
    .readdirSync(path.join(ROOT, 'state/m2/merge', taskId))
    .filter((file) => file.startsWith('.merge-'))
    .length;
  check(`${taskId} merge manifests`, merged[taskId] === expected.nodes, `${merged[taskId]}/${expected.nodes}`);
  check(`${taskId} report observed`, taskReport.observed_concurrency === expected.observed);
}

// 4. Concurrency evidence from events and rejection audit
const events = readEvents(path.join(ROOT, report.events_file));
const eventSummary = summarizeEvents(events);
check('events parse', eventSummary.malformed === 0);
check('events 78', eventSummary.total === 78, String(eventSummary.total));
check('events 3 tasks', eventSummary.tasks === 3);
check('events 23 nodes', eventSummary.nodes === 23);
check('events 0 failures', eventSummary.failures === 0);
check('events by event', JSON.stringify(eventSummary.by_event) === JSON.stringify({
  plan: 3,
  start: 25,
  schedule: 25,
  complete: 23,
  resume: 1,
  requeue: 1,
}));
check('events timestamps', events.every((event) => !Number.isNaN(Date.parse(event.ts))));

function maxActive(taskId) {
  const active = new Set();
  let max = 0;
  for (const event of events.filter((item) => item.task_id === taskId)) {
    if (event.event === 'start' && event.node_id) active.add(event.node_id);
    if (event.event === 'complete' && event.node_id) active.delete(event.node_id);
    max = Math.max(max, active.size);
  }
  return max;
}

for (const taskId of TASK_IDS) {
  const active = maxActive(taskId);
  check(`${taskId} event concurrency <= soft`, active <= EXPECTED[taskId].soft, String(active));
  check(`${taskId} event concurrency observed`, active === EXPECTED[taskId].observed, String(active));
}

const task201 = report.tasks.find((item) => item.task_id === 'CF-2026-201');
check('soft cap rejection recorded', task201.extra?.soft_rejection?.ok === true);
check('soft cap rejection 7th', task201.extra?.soft_rejection?.error?.includes('concurrency cap 6'));
check('initial dispatch 6', task201.extra?.initial_dispatch?.length === 6);
check('limits 6/8', task201.extra?.limits?.soft === 6 && task201.extra?.limits?.hard === 8);
check('report max observed 6', report.concurrency.max_observed === 6);
check('report per task concurrency', report.concurrency.per_task.length === 3);

// 5. Permission gate
const permissionAuditFile = 'state/m2/audit/permission.jsonl';
const permissionEntries = readAudit(permissionAuditFile);
const permissionSummary = auditSummary(permissionEntries);
check('permission audit 8', permissionEntries.length === 8, String(permissionEntries.length));
check('permission audit deny', permissionSummary.by_decision.deny === 4);
check('permission audit approval', permissionSummary.by_decision.requires_approval === 1);
check('permission audit allow', permissionSummary.by_decision.allow === 3);
check('permission report 8/8', report.permissions.cases.length === 8 && report.permissions.cases.every((item) => item.ok));
check('permission report decisions', report.permissions.summary.by_decision.allow === 3 && report.permissions.summary.by_decision.deny === 4);

const tempAudit = path.join(TEMP, 'permission.jsonl');
const allowCase = authorize({ roleId: 'requirement-analyst', tool: 'filesystem.read', card: cards['CF-2026-201'], auditFile: tempAudit });
const deniedByCard = authorize({ roleId: 'requirement-analyst', tool: 'secret.read', card: cards['CF-2026-201'], auditFile: tempAudit });
const needsApproval = authorize({ roleId: 'devops-engineer', tool: 'deployment.production', card: cards['CF-2026-201'], auditFile: tempAudit });
const approved = authorize({ roleId: 'devops-engineer', tool: 'deployment.production', card: cards['CF-2026-201'], approved: true, auditFile: tempAudit });
const unknown = authorize({ roleId: 'requirement-analyst', tool: 'not.a.tool', card: cards['CF-2026-201'], auditFile: tempAudit });
check('permission allow independent', allowCase.decision === 'allow');
check('permission card deny independent', deniedByCard.decision === 'deny');
check('permission high-risk pending', needsApproval.decision === 'requires_approval');
check('permission high-risk approved', approved.decision === 'allow');
check('permission unknown deny', unknown.decision === 'deny');
const tempPermission = readAudit(tempAudit);
check('permission independent audit', tempPermission.length === 5);
check('permission reasons recorded', tempPermission.every((item) => typeof item.reason === 'string' && item.reason.length > 0));
for (const row of Object.values(cards)) {
  check(`${row.task_id} no high-risk allow`, row.permissions.allowed.every((tool) => !PERMISSION_HIGH_RISK.includes(tool)));
}

// 6. Token budget thresholds
const budgetCard = {
  token_budget: {
    total: 100000,
    by_stage: { plan: 20000, build: 20000, gate: 20000, review: 20000, deliver: 20000 },
  },
};
const budget = createTokenBudget(budgetCard);
check('budget created', budget.total === 100000 && budget.used_total === 0 && budget.status === 'ok');
recordTokens(budget, 'plan', 70000);
check('budget 70 warning', budget.status === 'warning' && budget.used_total === 70000 && canStartNewNode(budget).allowed === true);
recordTokens(budget, 'plan', 16000);
check('budget 86 critical', budget.status === 'critical' && budget.used_total === 86000 && canStartNewNode(budget).allowed === true);
recordTokens(budget, 'plan', 14000);
check('budget 100 exhausted', budget.status === 'exhausted' && canStartNewNode(budget).allowed === false);
recordTokens(budget, 'build', 25000);
check('budget stage overrun warning', budget.warnings.some((item) => item.includes('build 阶段 Token 已超支')));
check('budget summary blocked', budgetSummary(budget).blocked === true && budgetSummary(budget).remaining === 0);
check('report budget exhausted', report.budget.final.status === 'exhausted' && report.budget.blocked_start === true);
check('report budget thresholds', report.budget.thresholds.warning === 70 && report.budget.thresholds.critical === 85 && report.budget.thresholds.exhausted === 100);

// 7. Sandbox v1 independent probes
const auditBefore = readSandboxAudit();
check('sandbox audit exists', auditBefore.length >= 6, String(auditBefore.length));
check('sandbox audit deny', auditBefore.some((entry) => entry.decision === 'deny'));
check('sandbox audit timeout', auditBefore.some((entry) => entry.decision === 'timeout'));
check('sandbox report summary', report.sandbox.audit_summary.total === 6 && report.sandbox.audit_summary.allowed === 1);
check('sandbox report denials', Object.keys(report.sandbox.denials).length === 4);
check('sandbox report timeout', report.sandbox.timeout === 'timeout exceeded');

const sandboxWorkspace = createWorkspace({
  taskId: 'VALIDATE-M2',
  nodeId: 'SANDBOX',
  roleId: 'devops-engineer',
});
fs.writeFileSync(
  path.join(sandboxWorkspace.dir, 'probe.js'),
  [
    "import fs from 'node:fs';",
    "const secret = process.env.MY_SECRET ?? 'absent';",
    "fs.writeFileSync('out.txt', `secret=${secret === 'absent' ? 'absent' : 'present'}`);",
    '',
  ].join('\n'),
  'utf8',
);
process.env.MY_SECRET = 'm2-validator-secret';
const allowedRun = runSandboxed({ workspace: sandboxWorkspace.dir, command: 'node', args: ['probe.js'], timeoutMs: 3000 });
delete process.env.MY_SECRET;
const sandboxOutput = fs.existsSync(path.join(sandboxWorkspace.dir, 'out.txt'))
  ? fs.readFileSync(path.join(sandboxWorkspace.dir, 'out.txt'), 'utf8').trim()
  : '';
check('sandbox allowed run', allowedRun.ok === true && allowedRun.status === 0);
check('sandbox env allowlist', sandboxOutput === 'secret=absent', sandboxOutput);
const deniedShell = runSandboxed({ workspace: sandboxWorkspace.dir, command: 'powershell', args: ['-Command', 'echo'], timeoutMs: 1000 });
check('sandbox shell denied', deniedShell.denied === true && deniedShell.reason.includes('command denied'));
const deniedEscape = runSandboxed({ workspace: sandboxWorkspace.dir, command: 'node', args: ['../escape.js'], timeoutMs: 1000 });
check('sandbox escape denied', deniedEscape.denied === true);
const deniedEval = runSandboxed({ workspace: sandboxWorkspace.dir, command: 'node', args: ['-e', '1'], timeoutMs: 1000 });
check('sandbox eval denied', deniedEval.denied === true);
fs.writeFileSync(path.join(sandboxWorkspace.dir, 'hang.js'), 'while (true) {}\n', 'utf8');
const timedOut = runSandboxed({ workspace: sandboxWorkspace.dir, command: 'node', args: ['hang.js'], timeoutMs: 250 });
check('sandbox timeout independent', timedOut.timedOut === true && timedOut.ok === false);
cleanupWorkspace(sandboxWorkspace.dir);
const auditAfter = readSandboxAudit();
check('sandbox audit appended', auditAfter.length >= auditBefore.length + 4, `${auditBefore.length}->${auditAfter.length}`);

// 8. Directory worktree merge gates
const baseFile = 'specs/baseline-v1.json';
const wsA = createWorkspace({ taskId: 'VALIDATE-M2', nodeId: 'WT-A', roleId: 'frontend-engineer', baseFiles: [baseFile] });
const wsB = createWorkspace({ taskId: 'VALIDATE-M2', nodeId: 'WT-B', roleId: 'backend-engineer', baseFiles: [baseFile] });
fs.appendFileSync(path.join(wsA.dir, baseFile), '\n// A\n', 'utf8');
fs.appendFileSync(path.join(wsB.dir, baseFile), '\n// B\n', 'utf8');
const mergeA = mergeWorkspace({ workspace: wsA.dir, targetDir: 'state/_m2-check/merge/conflict' });
const mergeB = mergeWorkspace({ workspace: wsB.dir, targetDir: 'state/_m2-check/merge/conflict' });
check('worktree first merge', mergeA.ok === true && mergeA.applied.length === 1);
check('worktree conflict gate', mergeB.ok === false && mergeB.conflicts.some((item) => item.file === baseFile));
check('worktree conflict no write', mergeB.applied.length === 0);
const wsC = createWorkspace({ taskId: 'VALIDATE-M2', nodeId: 'WT-C', roleId: 'test-automation-engineer' });
const wsD = createWorkspace({ taskId: 'VALIDATE-M2', nodeId: 'WT-D', roleId: 'quality-security-lead' });
fs.writeFileSync(path.join(wsC.dir, 'c.txt'), 'c\n', 'utf8');
fs.writeFileSync(path.join(wsD.dir, 'd.txt'), 'd\n', 'utf8');
const mergeC = mergeWorkspace({ workspace: wsC.dir, targetDir: 'state/_m2-check/merge/clean' });
const mergeD = mergeWorkspace({ workspace: wsD.dir, targetDir: 'state/_m2-check/merge/clean' });
check('worktree clean merge', mergeC.ok === true && mergeD.ok === true);
check('worktree clean files', fs.existsSync(path.join(TEMP, 'merge/clean/c.txt')) && fs.existsSync(path.join(TEMP, 'merge/clean/d.txt')));
check('worktree isolated manifests', [wsA, wsB, wsC, wsD].every((workspace) => JSON.parse(fs.readFileSync(path.join(workspace.dir, '.codeforge-workspace.json'), 'utf8')).isolated === true));
for (const workspace of [wsA, wsB, wsC, wsD]) cleanupWorkspace(workspace.dir);
check('worktree report conflict', report.worktree.conflict.second_ok === false && report.worktree.conflict.conflicts.length === 1);
check('worktree report clean', report.worktree.clean.merged.every(Boolean));
check('worktree directory mode', report.environment.worktree_mode === 'directory-isolation');

// 9. Synthetic memory v1
const memoryEntries = loadMemory();
check('memory file exists', exists(path.relative(ROOT, MEMORY_FILE_PATH).replaceAll('\\', '/')));
check('memory 20 entries', memoryEntries.length === 20, String(memoryEntries.length));
check('memory schema valid', memoryEntries.every((entry) => validateMemoryEntry(entry).ok));
const memoryInfo = memorySummary(memoryEntries);
check('memory all synthetic', memoryInfo.synthetic === true);
check('memory confidence', memoryInfo.min_confidence >= 0.9);
check('memory unique tags', new Set(memoryEntries.flatMap((entry) => entry.tags)).size >= 20);
const retrieval = retrievalCases(memoryEntries);
check('memory retrieval 20/20', retrieval.length === 20 && retrieval.every((item) => item.ok));
const failureHits = memoryEntries.length ? retrievalCases(memoryEntries).filter((item) => item.ok).length : 0;
check('memory retrieval recorded', failureHits === 20);
const redacted = sanitizeMemoryText('password=abc12345 token=abcdefghijklmnop');
check('memory secret redacted', redacted.text.includes('[REDACTED]') && redacted.redactions.length === 2);
const poisoned = {
  ...memoryEntries[0],
  id: 'MEM-X-999',
  title: '密钥泄露检查',
  text: 'password: abc12345',
};
check('memory secret rejected', validateMemoryEntry(poisoned).ok === false && validateMemoryEntry(poisoned).errors.includes('包含疑似密钥或密码'));
check('memory report 20/20', report.memory.retrieval.total === 20 && report.memory.retrieval.passed === 20);
check('memory report synthetic', report.memory.summary.synthetic === true);

// 10. Context index v0
const index = loadContextIndex();
check('context index schema', index.schema === 'codeforge.context-index/v0');
check('context index files', index.file_count >= 400 && index.file_count === index.files.length, String(index.file_count));
check('context index report match', report.context.file_count === index.file_count, `${report.context.file_count}/${index.file_count}`);
const permissionHits = searchContext(index, 'permission matrix', { limit: 5 });
check('context permission hit', permissionHits.some((hit) => hit.path === 'specs/permission-matrix.json'));
const schedulerHits = searchContext(index, 'scheduler concurrency', { limit: 5 });
check('context scheduler hit', schedulerHits.some((hit) => hit.path === 'tools/scheduler.mjs'));
const savings = estimateSavings(index, permissionHits);
check('context savings >90', savings.saved_pct > 90, String(savings.saved_pct));
check('context report savings', report.context.best_savings.saved_pct > 90);
const nodeForContext = graphs['CF-2026-202'].nodes.find((node) => node.id === 'D');
const nodeContext = contextForNode(index, nodeForContext, { limit: 5 });
check('context node selection', nodeContext.selected.length > 0);
check('context exclusions', nodeContext.selected.every((hit) => !/^(pilots|adapters)\//.test(hit.path) && !hit.path.startsWith('specs/context-index')));
check('context index file exists', exists(path.relative(ROOT, CONTEXT_INDEX_FILE).replaceAll('\\', '/')));

// 11. Recovery drill CF-2026-203
const task203 = report.tasks.find((item) => item.task_id === 'CF-2026-203');
const recovery203 = task203.extra?.recovery;
check('recovery 203 recorded', Boolean(recovery203));
check('recovery 203 done before crash', recovery203.done_before_crash === 1);
check('recovery 203 checkpoints before crash', recovery203.checkpoints_before_crash === 1);
check('recovery 203 blocked after resume', recovery203.blocked_after_resume === 2);
check('recovery 203 requeued', JSON.stringify(recovery203.requeued) === JSON.stringify(['B', 'C']));
check('recovery 203 observed', recovery203.observed_concurrency === 3);
check('recovery 203 final nodes', states['CF-2026-203'].nodes.every((node) => node.status === 'done'));
check('recovery 203 final checkpoints', states['CF-2026-203'].checkpoints.filter((item) => item.id.startsWith('node-')).length === 9);
check('recovery 203 recovery plan', task203.recovery.ok && task203.recovery.safe_to_resume === true);
const eventResume = events.find((event) => event.event === 'resume' && event.task_id === 'CF-2026-203');
const eventRequeue = events.find((event) => event.event === 'requeue' && event.task_id === 'CF-2026-203');
check('recovery 203 resume event', eventResume?.forced === true);
check('recovery 203 requeue event', JSON.stringify(eventRequeue?.requeued) === JSON.stringify(['B', 'C']));

// 12. Honesty and M0/M1 regression
check('report schema', report.schema === 'codeforge.m2-pilot-report/v1');
check('report kind', report.kind === 'm2-runtime-pilot');
check('report 3/3 tasks', report.summary.tasks === 3 && report.summary.passed === 3 && report.summary.failed === 0);
check('report 78/78 checks', report.summary.checks_total === 78 && report.summary.checks_passed === 78);
check('report 10/10 negative', report.summary.negative_checks === 10 && report.summary.negative_passed === 10);
check('report 23 nodes', report.summary.nodes === 23);
check('report 23 checkpoints', report.summary.checkpoints === 23);
check('report 23 handoffs', report.summary.handoffs === 23);
check('report memory 20/20', report.summary.memory_retrieval === '20/20');
check('report env not git', report.environment.git_repository === false);
check('report env policy sandbox', report.environment.sandbox_mode === 'policy-v1');
check('report env memory readonly', report.environment.memory_mode === 'readonly-synthetic');
check('report env runtime 0', report.environment.runtime_ready === 0);
check('report limitation not real', report.limitations.some((item) => item.includes('not real LLM')));
check('report limitation not git', report.limitations.some((item) => item.includes('not a git repository')));
check('report limitation policy sandbox', report.limitations.some((item) => item.includes('policy sandbox')));
check('report limitation synthetic tokens', report.limitations.some((item) => item.includes('Token usage is synthetic')));
check('report limitation hard ceiling', report.limitations.some((item) => item.includes('hard configuration ceiling')));
check('report limitation runtime 0', report.limitations.some((item) => item.includes('Runtime_ready remains 0')));

const team = readJson('team.json');
const registry = readJson('specs/agent-registry.v1.json');
check('team still 40', team.members.length === 40);
check('team prompts still 40', fs.readdirSync(path.join(ROOT, 'agents')).filter((file) => file.endsWith('.md')).length === 40);
check('registry runtime 0', registry.summary.runtime_ready === 0);
check('registry draft 10', registry.summary.spec_draft === 10);
check('registry pending 30', registry.summary.spec_pending === 30);
check('registry not claiming runtime', registry.notes.includes('runtime_ready=false'));
check('M0 report exists', exists('M0-EXECUTION-REPORT.md'));
check('M1 report exists', exists('M1-EXECUTION-REPORT.md'));
check('M1 report still green', readJson('pilots/report.json').summary.passed === 5 && readJson('pilots/report.json').summary.failed === 0);
check('M1 validation exists', readJson('M1-VALIDATION.json').ok === true);
check('M2 cards directory', TASK_IDS.every((id) => exists(`pilots/m2/cards/${id}.json`)));
check('M2 evidence directory', TASK_IDS.every((id) => exists(`pilots/m2/evidence/${id}/task-summary.json`)));

const mirror = readJson('adapters/qoder/skills/codeforge-team/references/specs/index.json');
check('mirror still 27 files', mirror.counts.files === 27);
check('mirror no M2 policy', !mirror.files.some((file) => file.path.includes('concurrency-policy')));
for (const file of ['task-card-v2.schema.json', 'task-graph.schema.json', 'state.schema.json']) {
  const source = path.join(ROOT, 'specs', file);
  const target = path.join(ROOT, 'adapters/qoder/skills/codeforge-team/references/specs', file);
  check(`mirror ${file} hash`, fs.existsSync(target) && sha256(fs.readFileSync(source)) === sha256(fs.readFileSync(target)));
}

fs.rmSync(TEMP, { recursive: true, force: true });

const result = {
  ok: failures.length === 0,
  stage: 'M2',
  generated_at: new Date().toISOString(),
  checks: checks.length,
  passed: checks.filter((item) => item.ok).length,
  failed: failures.length,
  failures,
  details: checks.filter((item) => !item.ok),
  m2_summary: {
    tasks: report.summary.tasks,
    passed: report.summary.passed,
    nodes: report.summary.nodes,
    checkpoints: report.summary.checkpoints,
    handoffs: report.summary.handoffs,
    soft_limit: report.summary.soft_limit,
    hard_limit: report.summary.hard_limit,
    max_observed_concurrency: report.summary.max_observed_concurrency,
    memory_retrieval: report.summary.memory_retrieval,
    context_files: index.file_count,
    runtime_ready: report.environment.runtime_ready,
  },
  observability: eventSummary,
  limitations: report.limitations,
  registry: registry.summary,
};

const validationPath = path.join(ROOT, 'M2-VALIDATION.json');
if (fs.existsSync(validationPath)) {
  try {
    const previous = JSON.parse(fs.readFileSync(validationPath, 'utf8'));
    const withoutGeneratedAt = (value) => {
      const copy = { ...value };
      delete copy.generated_at;
      return copy;
    };
    if (previous.ok === true && JSON.stringify(withoutGeneratedAt(previous)) === JSON.stringify(withoutGeneratedAt(result))) {
      result.generated_at = previous.generated_at;
    }
  } catch {
    // A damaged historical report must not supply the timestamp for a new result.
  }
}

fs.writeFileSync(validationPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok: result.ok, checks: result.checks, passed: result.passed, failed: result.failed, failures: result.failures }, null, 2));
if (!result.ok) process.exitCode = 1;