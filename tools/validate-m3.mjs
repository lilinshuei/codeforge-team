import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateCard, validateTask, statusTask } from './orchestrator.mjs';
import { validateGraph } from './task-graph.mjs';
import { readEvents, summarizeEvents } from './observability.mjs';
import { effectiveLimits, loadConcurrencyPolicy, schedulerStatus } from './scheduler.mjs';
import { createTokenBudget, recordTokens, canStartNewNode, contextLimitForBudget, budgetSummary } from './token-budget.mjs';
import { authorize, readAudit, auditSummary } from './permission-gate.mjs';
import { verifyNodeCheckpoints, recoveryPlan } from './checkpoint.mjs';
import { validateHandoff } from './handoff.mjs';
import { workspaceDiff } from './worktree.mjs';
import {
  loadContextIndex,
  CONTEXT_INDEX_V0_FILE,
  CONTEXT_INDEX_V1_FILE,
} from './context-index.mjs';
import {
  loadQualityGatePolicy,
  loadTaskContext,
  runGate,
  validateGateReport,
  scanTextForSecrets,
} from './quality-gate.mjs';
import { loadDedupePolicy, dedupePair, validateDedupeResult } from './dedupe.mjs';
import { loadRouting, routeRoleDynamic } from './model-router.mjs';
import { loadEvaluatorPolicy, scoreTask, validateEvaluation } from './evaluator.mjs';
import { loadAutoRepairPolicy, FAULT_IDS } from './auto-repair.mjs';
import { readSandboxAudit, loadSandboxPolicy } from './sandbox.mjs';
import { loadRoiPolicy, validateRoiRecord, summarizeRoi } from './roi.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const STAGES = ['plan', 'build', 'review', 'gate', 'deliver'];
const GATE_IDS = ['plan', 'build', 'test', 'security', 'deliver'];
const TASK_IDS = ['CF-2026-301', 'CF-2026-302', 'CF-2026-303'];
const EXPECT = {
  'CF-2026-301': {
    title: 'M3 八并发认证与预算执行',
    tier: 'full',
    nodes: 9,
    stages: { plan: 9, build: 0, review: 0, gate: 0, deliver: 0 },
    soft: 8,
    hard: 8,
    certified: 8,
    dispatch: 8,
    maxRunning: 8,
    gatesApplicable: 3,
    notApplicable: ['build', 'test'],
    baseline: 270000,
  },
  'CF-2026-302': {
    title: 'M3 五类门禁、自愈与评估',
    tier: 'full',
    nodes: 9,
    stages: { plan: 3, build: 3, review: 0, gate: 2, deliver: 1 },
    soft: 3,
    hard: 8,
    certified: 8,
    dispatch: 3,
    maxRunning: 3,
    gatesApplicable: 5,
    notApplicable: [],
    baseline: 310000,
  },
  'CF-2026-303': {
    title: 'M3 路由回退、去重与效率',
    tier: 'standard',
    nodes: 8,
    stages: { plan: 3, build: 2, review: 0, gate: 2, deliver: 1 },
    soft: 3,
    hard: 8,
    certified: 8,
    dispatch: 3,
    maxRunning: 3,
    gatesApplicable: 5,
    notApplicable: [],
    baseline: 260000,
  },
};
const LIMITATIONS = [
  'M3 仍是本地技术骨架，不是真实 LLM 多 Agent 业务交付。',
  'runtime_ready 保持 0；40 个角色尚未在真实运行时健康检查。',
  '并发 8 是本地调度器画像，不是 LLM/API 速率限制证据；hard 12 未实际运行。',
  '沙箱是策略级白名单与审计，不是 OS 级文件/网络隔离。',
  'Token、节省率与 ROI 是合成估算，不代表真实计费。',
  '质量门禁与自动修复基于合成任务和故障注入；G3-R 未宣称通过。',
];

const checks = [];
const failures = [];
let category = 'general';

function section(name) {
  category = name;
}

function check(name, ok, detail = '') {
  const text = String(detail).slice(0, 400);
  checks.push({ category, name, ok: Boolean(ok), detail: text });
  if (!ok) failures.push(`[${category}] ${name}${text ? ` :: ${text}` : ''}`);
}

function readJson(input) {
  const file = path.isAbsolute(input) ? input : path.join(ROOT, input);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function readText(input) {
  const file = path.isAbsolute(input) ? input : path.join(ROOT, input);
  return fs.readFileSync(file, 'utf8');
}

function exists(input) {
  return fs.existsSync(path.isAbsolute(input) ? input : path.join(ROOT, input));
}

function abs(input) {
  return path.isAbsolute(input) ? input : path.join(ROOT, input);
}

function sha256(input) {
  const file = path.isAbsolute(input) ? input : path.join(ROOT, input);
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function approx(left, right, tolerance = 0.011) {
  return Math.abs(Number(left) - Number(right)) <= tolerance;
}

function sum(list) {
  return list.reduce((total, value) => total + value, 0);
}

function countBy(list, key) {
  return list.reduce((counts, item) => {
    const value = typeof key === 'function' ? key(item) : item[key];
    counts[value] = (counts[value] ?? 0) + 1;
    return counts;
  }, {});
}

function stageCounts(graph) {
  return Object.fromEntries(STAGES.map((stage) => [stage, graph.nodes.filter((node) => node.stage === stage).length]));
}

function maxActive(events, taskId) {
  const active = new Set();
  let max = 0;
  for (const event of events.filter((item) => item.task_id === taskId)) {
    if (event.event === 'start' && event.node_id) active.add(event.node_id);
    if (event.event === 'complete' && event.node_id) active.delete(event.node_id);
    max = Math.max(max, active.size);
  }
  return max;
}

// ---------------------------------------------------------------------------
// 1. Report and claims
// ---------------------------------------------------------------------------
section('report');
const report = readJson('pilots/report-m3.json');
const reportChecks = report.checks?.items ?? [];
check('report schema', report.schema === 'codeforge.m3-pilot-report/v1', report.schema);
check('report milestone', report.milestone === 'M3', report.milestone);
check('report generated_at', !Number.isNaN(Date.parse(report.generated_at)), report.generated_at);
check('report technical gate', report.summary?.technical_gate === 'candidate-pass', report.summary?.technical_gate);
check('report G3-T candidate only', report.summary?.G3_T === 'candidate-pass', report.summary?.G3_T);
check('report G3-R not claimed', report.summary?.G3_R === 'not-claimed', report.summary?.G3_R);
check('report runtime_ready 0', report.summary?.runtime_ready === 0, report.summary?.runtime_ready);
check('report checks total', report.checks?.total === reportChecks.length, `${report.checks?.total}/${reportChecks.length}`);
check('report checks passed', report.checks?.passed === reportChecks.filter((item) => item.passed).length);
check('report checks failed count', report.checks?.failed === reportChecks.filter((item) => !item.passed).length);
check('report zero failed checks', report.checks?.failed === 0, String(report.checks?.failed));
check('report checks all passed', reportChecks.every((item) => item.passed === true));
check('report check ids unique', new Set(reportChecks.map((item) => item.id)).size === reportChecks.length);
check('report check ids present', reportChecks.every((item) => typeof item.id === 'string' && item.id.length > 0));
check('report summary check count', report.summary?.checks_total === report.checks?.total);
check('report summary passed count', report.summary?.checks_passed === report.checks?.passed);
check('report summary failed count', report.summary?.checks_failed === 0);
check('report task count', report.summary?.tasks === TASK_IDS.length, String(report.summary?.tasks));
check('report repair rate', report.summary?.repair_rate === '10/10', report.summary?.repair_rate);
check('report certified concurrency', report.summary?.certified_concurrency === 8, String(report.summary?.certified_concurrency));
check('report evaluator passed', report.summary?.evaluator_all_passed === true);
check('report evaluator calibration', report.summary?.evaluator_calibration_score < 75, String(report.summary?.evaluator_calibration_score));
check('report limitations present', Array.isArray(report.limitations) && report.limitations.length === LIMITATIONS.length);
check('report limitations honest', LIMITATIONS.every((item) => report.limitations.includes(item)));
check('report no real LLM calls', report.environment?.real_llm_calls === 0, String(report.environment?.real_llm_calls));
check('report runtime_ready env', report.environment?.runtime_ready === 0);
check('report sandbox policy v2', report.environment?.sandbox_mode === 'policy-v2');
check('report worktree directory mode', report.environment?.worktree_mode === 'directory-isolation');
check('report hard config 12', report.environment?.hard_limit_config === 12);
check('report hard not exercised', report.environment?.hard_limit_exercised === false);
check('report certification scope honest', String(report.environment?.certification_scope).includes('not LLM'));
check('report node version recorded', /^v\d+\./.test(String(report.environment?.node)), report.environment?.node);
check('report at timestamp', !Number.isNaN(Date.parse(report.at)), report.at);

// ---------------------------------------------------------------------------
// 2. Preservation and organization
// ---------------------------------------------------------------------------
section('preservation');
const team = readJson('team.json');
const roleIds = team.members.map((member) => member.id);
const registry = readJson('specs/agent-registry.v1.json');
const registryEntries = registry.agents ?? registry.entries ?? [];
check('team 40 roles', roleIds.length === 40, String(roleIds.length));
check('team unique role ids', new Set(roleIds).size === 40, String(new Set(roleIds).size));
check('team four groups', team.groups.length === 4, String(team.groups.length));
check('team one lead', team.members.filter((member) => member.id === team.lead).length === 1, team.lead);
check('registry 40 entries', registryEntries.length === 40, String(registryEntries.length));
check('registry runtime_ready 0', registryEntries.every((entry) => entry.runtime_ready === false), String(registryEntries.filter((entry) => entry.runtime_ready).length));
check('role prompts 40', fs.readdirSync(path.join(ROOT, 'agents')).filter((file) => file.endsWith('.md')).length === 40);
check('M2 validation preserved', readJson('M2-VALIDATION.json').checks === 307 && readJson('M2-VALIDATION.json').failed === 0);
check('M1 validation preserved', readJson('M1-VALIDATION.json').checks === 1146 && readJson('M1-VALIDATION.json').failed === 0);
check('M2 report preserved', readJson('pilots/report-m2.json').schema === 'codeforge.m2-pilot-report/v1');
check('M2 report has no M3 tasks', readJson('pilots/report-m2.json').tasks.every((item) => !TASK_IDS.includes(item.task_id)));
check('M2 execution report exists', exists('M2-EXECUTION-REPORT.md'));
check('M1 execution report exists', exists('M1-EXECUTION-REPORT.md'));
check('M3 state namespace distinct', exists('state/m3') && exists('state/m2'));
check('M3 evidence namespace distinct', exists('pilots/m3/evidence') && exists('pilots/m2/evidence'));
check('M2 task states exist', TASK_IDS.every((taskId) => exists(`state/m2/tasks/${taskId.replace('301', '201').replace('302', '202').replace('303', '203')}/state.json`)));
check('M2 context index v0 preserved', exists('specs/context-index.v0.json'));
check('M3 context index v1 distinct', abs(CONTEXT_INDEX_V0_FILE) !== abs(CONTEXT_INDEX_V1_FILE));
check('M3 does not edit team.json', team.schema === 'codeforge.agent-team/v1');
check('M3 roles remain 40', readJson('specs/agent-registry.v1.json').agents?.length === 40 || registryEntries.length === 40);

// ---------------------------------------------------------------------------
// 3. Policies
// ---------------------------------------------------------------------------
section('policy');
const gatePolicy = loadQualityGatePolicy();
check('gate policy schema', gatePolicy.schema === 'codeforge.quality-gate-policy/v1', gatePolicy.schema);
check('gate policy milestone M3', gatePolicy.milestone === 'M3');
check('gate policy five gates', JSON.stringify(gatePolicy.gates.map((gate) => gate.id)) === JSON.stringify(GATE_IDS));
check('gate policy auto repair enabled', gatePolicy.auto_repair?.enabled === true);
check('gate policy max rounds 3', gatePolicy.auto_repair?.max_rounds === 3);
check('gate policy repairable build/test', JSON.stringify(gatePolicy.auto_repair?.repairable_gates) === JSON.stringify(['build', 'test']));
check('gate policy security never repairs', gatePolicy.auto_repair?.never_auto_repair?.includes('security'));
check('gate policy no auto high-risk approval', gatePolicy.auto_repair?.never_auto_approve_high_risk === true);
check('gate policy security blocks', gatePolicy.gates.find((gate) => gate.id === 'security')?.failure_action === 'block');
check('gate policy deliver blocks', gatePolicy.gates.find((gate) => gate.id === 'deliver')?.failure_action === 'block');

const repairPolicy = loadAutoRepairPolicy();
check('repair policy schema', repairPolicy.schema === 'codeforge.auto-repair-policy/v1');
check('repair policy milestone M3', repairPolicy.milestone === 'M3');
check('repair policy 10 faults', repairPolicy.faults.length === 10, String(repairPolicy.faults.length));
check('repair fault ids unique', new Set(repairPolicy.faults.map((fault) => fault.id)).size === 10);
check('repair fault ids match engine', JSON.stringify(repairPolicy.faults.map((fault) => fault.id)) === JSON.stringify(FAULT_IDS));
check('repair faults have strategy', repairPolicy.faults.every((fault) => typeof fault.strategy === 'string' && fault.strategy.length > 0));
check('repair faults automatic', repairPolicy.faults.every((fault) => fault.automatic === true));
check('repair escalation human required', repairPolicy.escalation?.human_required?.includes('permission_change'));
check('repair cannot grant permissions', repairPolicy.rules.some((rule) => rule.includes('不能授予新权限')));
check('repair cannot bypass approvals', repairPolicy.rules.some((rule) => rule.includes('不能绕过安全门禁或人工审批')));
check('repair keeps before/after evidence', repairPolicy.rules.some((rule) => rule.includes('before/after')));

const evaluatorPolicy = loadEvaluatorPolicy();
const weightTotal = sum(Object.values(evaluatorPolicy.weights));
check('evaluator policy schema', evaluatorPolicy.schema === 'codeforge.evaluator-policy/v1');
check('evaluator policy milestone M3', evaluatorPolicy.milestone === 'M3');
check('evaluator weights sum 100', weightTotal === 100, String(weightTotal));
check('evaluator pass 75', evaluatorPolicy.pass_score === 75);
check('evaluator inactive null', evaluatorPolicy.role_scoring?.inactive_score === null);
check('evaluator grades ordered', evaluatorPolicy.grades[0].min >= evaluatorPolicy.grades[1].min && evaluatorPolicy.grades.at(-1).grade === 'D');
check('evaluator 5 dimensions', Object.keys(evaluatorPolicy.weights).length === 5);

const dedupePolicy = loadDedupePolicy();
check('dedupe policy schema', dedupePolicy.schema === 'codeforge.dedupe-policy/v1');
check('dedupe policy milestone M3', dedupePolicy.milestone === 'M3');
check('dedupe merge 0.85', dedupePolicy.thresholds.merge === 0.85);
check('dedupe split 0.65', dedupePolicy.thresholds.split === 0.65);
check('dedupe weights sum 1', approx(sum(Object.values(dedupePolicy.weights)), 1, 0.0001));
check('dedupe keeps original evidence', dedupePolicy.rules.some((rule) => rule.includes('原始证据')));
check('dedupe budget recalculated', dedupePolicy.rules.some((rule) => rule.includes('按合并范围重算')));
check('dedupe permission intersection', dedupePolicy.rules.some((rule) => rule.includes('交集')));

const roiPolicy = loadRoiPolicy();
check('roi policy schema', roiPolicy.schema === 'codeforge.roi-policy/v1');
check('roi policy milestone M3', roiPolicy.milestone === 'M3');
check('roi min records 20', roiPolicy.min_records_m3 === 20);
check('roi min confidence 0.7', roiPolicy.min_confidence === 0.7);
check('roi decision values', JSON.stringify(roiPolicy.decision_values) === JSON.stringify(['keep', 'review', 'reject']));
check('roi required fields', ['id', 'task_id', 'agent_id', 'estimated_tokens', 'actual_tokens', 'decision', 'basis', 'synthetic'].every((field) => roiPolicy.required_fields.includes(field)));
check('roi synthetic rule', roiPolicy.rules.some((rule) => rule.includes('synthetic=true')));

const efficiencyPolicy = readJson('specs/efficiency-profile.v1.json');
check('efficiency policy schema', efficiencyPolicy.schema === 'codeforge.efficiency-profile/v1');
check('efficiency policy milestone M3', efficiencyPolicy.milestone === 'M3');
check('efficiency bytes per token 4', efficiencyPolicy.baseline?.bytes_per_token === 4);
check('efficiency stage baselines', JSON.stringify(efficiencyPolicy.baseline?.m2_stage_baseline_tokens) === JSON.stringify({ plan: 30000, build: 50000, gate: 25000, review: 20000, deliver: 20000 }));
check('efficiency min saved 40', efficiencyPolicy.thresholds?.min_saved_pct === 40);
check('efficiency zero misses', efficiencyPolicy.thresholds?.critical_file_misses === 0);
check('efficiency search hits 5', efficiencyPolicy.limits?.search_hits === 5);
check('efficiency shrink hits 3', efficiencyPolicy.limits?.shrink_hits === 3);
check('efficiency max selected 10', efficiencyPolicy.limits?.max_selected_files === 10);
check('efficiency mandatory exist', Object.values(efficiencyPolicy.mandatory_by_stage ?? {}).flat().every((file) => exists(file)));
check('efficiency critical files not evicted', efficiencyPolicy.rules.some((rule) => rule.includes('强制关键文件不参与相关性淘汰')));
check('efficiency no gate downgrade', efficiencyPolicy.rules.some((rule) => rule.includes('不用节省指标换门禁降档')));

const concurrencyPolicy = loadConcurrencyPolicy();
const concurrencyV2 = readJson('specs/concurrency-policy.v2.json');
check('concurrency v2 schema', concurrencyV2.schema === 'codeforge.concurrency-policy/v2');
check('concurrency v2 certified 8', concurrencyV2.layers?.certified === 8);
check('concurrency v2 soft 8', concurrencyV2.layers?.soft === 8);
check('concurrency v2 hard 12', concurrencyV2.layers?.hard === 12);
check('concurrency card hard cap 8', concurrencyV2.rules.some((rule) => rule.includes('任务卡与任务图的 hard 仍封顶 8')));
check('concurrency hard not target', concurrencyV2.rules.some((rule) => rule.includes('不是调度目标')));
check('concurrency promotion evidence', concurrencyV2.evidence_required_for_promotion?.length === 5);
check('concurrency runtime evidence honest', concurrencyV2.notes?.some((note) => note.includes('不等于真实 LLM')));
check('concurrency 40 != 40', concurrencyV2.notes?.some((note) => note.includes('组织规模与执行并发')));
check('concurrency v1 preserved', readJson('specs/concurrency-policy.v1.json').layers?.certified === 6);
check('scheduler v2 policy accepted', concurrencyPolicy.layers?.hard === 8 || concurrencyPolicy.layers?.hard === 12);

const sandboxPolicy = loadSandboxPolicy(path.join(ROOT, 'specs/sandbox-policy.v2.json'));
check('sandbox v2 schema', sandboxPolicy.schema === 'codeforge.sandbox-policy/v2');
check('sandbox v2 milestone M3', sandboxPolicy.milestone === 'M3');
check('sandbox only node', JSON.stringify(sandboxPolicy.allowed_commands) === JSON.stringify(['node']));
check('sandbox denies shell', ['bash', 'sh', 'cmd', 'powershell'].every((command) => sandboxPolicy.denied_commands.includes(command)));
check('sandbox denies network tools', ['curl', 'wget', 'ssh', 'scp'].every((command) => sandboxPolicy.denied_commands.includes(command)));
check('sandbox max timeout 5000', sandboxPolicy.max_timeout_ms === 5000);
check('sandbox workspace root', sandboxPolicy.workspace_root === 'state/m3/workspaces');
check('sandbox audit file', sandboxPolicy.audit_file === 'state/m3/audit/sandbox.jsonl');
check('sandbox residual risks honest', sandboxPolicy.residual_risks?.length === 4 && sandboxPolicy.residual_risks.some((item) => item.includes('OS 隔离')));
check('sandbox no OS claim', String(sandboxPolicy.description).includes('不提供 OS 级'));

const routingPolicy = loadRouting(path.join(ROOT, 'specs/model-routing.v2.json'));
const routeEntries = Object.entries(routingPolicy.role_routes ?? {});
check('routing v2 schema', routingPolicy.schema === 'codeforge.model-routing/v2');
check('routing 40 role routes', routeEntries.length === 40, String(routeEntries.length));
check('routing dynamic enabled', routingPolicy.dynamic?.enabled !== false);
check('routing health threshold 2', routingPolicy.dynamic?.health_failure_threshold === 2);
check('routing critical approval required', routingPolicy.dynamic?.critical_requires_approval === true);
check('routing critical roles include quality lead', routingPolicy.dynamic?.never_downgrade_roles?.includes('quality-security-lead'));
check('routing rank order', routingPolicy.dynamic?.rank?.fast === 1 && routingPolicy.dynamic?.rank?.reasoning === 5);
check('routing fallbacks present', routeEntries.every(([, route]) => Array.isArray(route.fallbacks) && route.fallbacks.length > 0));
check('routing model classes valid', routeEntries.every(([, route]) => [route.primary, ...route.fallbacks].every((model) => routingPolicy.classes?.[model])));
check('routing v1 preserved', readJson('specs/model-routing.v1.json').schema === 'codeforge.model-routing/v1');

// ---------------------------------------------------------------------------
// 4. Cards, graphs, and task evidence
// ---------------------------------------------------------------------------
section('tasks');
const cards = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(`pilots/m3/cards/${taskId}.json`)]));
const card304 = readJson('pilots/m3/dedupe/CF-2026-304.json');
const card390 = readJson('pilots/m3/repair/lab-card.json');
const graphs = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(`state/m3/tasks/${taskId}/task-graph.json`)]));
const states = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(`state/m3/tasks/${taskId}/state.json`)]));
const taskSummaries = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(`pilots/m3/evidence/${taskId}/task-summary.json`)]));
const gateReports = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(`pilots/m3/evidence/${taskId}/gates.json`)]));
const efficiencyReports = Object.fromEntries(TASK_IDS.map((taskId) => [taskId, readJson(`pilots/m3/evidence/${taskId}/efficiency.json`)]));
const taskReportById = Object.fromEntries(report.tasks.map((task) => [task.task_id, task]));

for (const card of [cards['CF-2026-301'], cards['CF-2026-302'], cards['CF-2026-303'], card304]) {
  check(`${card.task_id} card schema`, card.schema === 'codeforge.task-card/v2');
  check(`${card.task_id} card valid`, validateCard(card).ok, validateCard(card).errors.join('; '));
  check(`${card.task_id} approval approved`, card.approval?.required === true && card.approval?.status === 'approved');
  check(`${card.task_id} five gates`, JSON.stringify(card.gates) === JSON.stringify(GATE_IDS));
  check(`${card.task_id} handoff contract`, card.handoff?.required === true && card.handoff?.schema === 'codeforge.handoff/v1');
  check(
    `${card.task_id} handoff fields`,
    JSON.stringify(card.handoff?.required_fields) === JSON.stringify(['decision', 'evidence', 'changed_files', 'risks', 'next_action']),
  );
  check(`${card.task_id} hard cap <= 8`, card.concurrency?.hard_limit <= 8, String(card.concurrency?.hard_limit));
  check(`${card.task_id} no high-risk direct allow`, card.permissions.allowed.every((tool) => !card.permissions.requires_approval.includes(tool)));
  check(`${card.task_id} denied/approval disjoint`, card.permissions.denied.every((tool) => !card.permissions.requires_approval.includes(tool)));
  check(`${card.task_id} budget stage sum`, STAGES.every((stage) => Number.isInteger(card.token_budget?.by_stage?.[stage])) && sum(Object.values(card.token_budget.by_stage)) === card.token_budget.total);
  check(`${card.task_id} budget positive`, card.token_budget.total > 0);
}

check('CF-2026-390 card schema', card390.schema === 'codeforge.task-card/v2');
check('CF-2026-390 card valid', validateCard(card390).ok, validateCard(card390).errors.join('; '));
check('CF-2026-390 approval not required', card390.approval?.required === false && card390.approval?.status === 'not-required');
check('CF-2026-390 three gates', JSON.stringify(card390.gates) === JSON.stringify(['plan', 'build', 'test']), JSON.stringify(card390.gates));
check('CF-2026-390 handoff contract', card390.handoff?.required === true && card390.handoff?.schema === 'codeforge.handoff/v1');
check('CF-2026-390 hard cap <= 8', card390.concurrency?.hard_limit <= 8, String(card390.concurrency?.hard_limit));
check('CF-2026-390 budget stage sum', STAGES.every((stage) => Number.isInteger(card390.token_budget?.by_stage?.[stage])) && sum(Object.values(card390.token_budget.by_stage)) === card390.token_budget.total);

for (const taskId of TASK_IDS) {
  const expected = EXPECT[taskId];
  const card = cards[taskId];
  const graph = graphs[taskId];
  const state = states[taskId];
  const summary = taskSummaries[taskId];
  const taskDir = `state/m3/tasks/${taskId}`;
  const reportTask = taskReportById[taskId];

  check(`${taskId} title`, card.title === expected.title, card.title);
  check(`${taskId} tier`, card.tier === expected.tier, card.tier);
  check(`${taskId} graph schema`, graph.schema === 'codeforge.task-graph/v2');
  check(`${taskId} graph task id`, graph.task_id === taskId);
  check(`${taskId} graph valid`, validateGraph(graph).ok, validateGraph(graph).errors.join('; '));
  check(`${taskId} graph node count`, graph.nodes.length === expected.nodes, String(graph.nodes.length));
  check(`${taskId} stage counts`, JSON.stringify(stageCounts(graph)) === JSON.stringify({ ...expected.stages, review: 0 }), JSON.stringify(stageCounts(graph)));
  check(`${taskId} graph max <= 8`, graph.policy?.max_concurrency <= 8 && graph.policy?.hard_limit <= 8);
  check(`${taskId} graph owners valid`, graph.nodes.every((node) => roleIds.includes(node.owner_role)));
  check(`${taskId} graph deps valid`, graph.nodes.every((node) => node.depends_on.every((dep) => graph.nodes.some((other) => other.id === dep))));
  check(`${taskId} state schema`, state.schema === 'codeforge.state/v2');
  check(`${taskId} state task id`, state.task_id === taskId);
  check(`${taskId} all nodes done`, state.nodes.length === expected.nodes && state.nodes.every((node) => node.status === 'done'));
  check(`${taskId} validateTask`, validateTask({ task: taskDir }).ok, validateTask({ task: taskDir }).errors.join('; '));
  check(`${taskId} statusTask done`, statusTask({ task: taskDir }).status === 'done');
  check(`${taskId} scheduler idle`, schedulerStatus(taskDir).running_count === 0);
  const limits = effectiveLimits(graph, card.tier, concurrencyV2);
  check(`${taskId} effective soft`, limits.soft === expected.soft, `${limits.soft}/${expected.soft}`);
  check(`${taskId} effective hard`, limits.hard === expected.hard, `${limits.hard}/${expected.hard}`);
  check(`${taskId} effective certified`, limits.certified === expected.certified, `${limits.certified}/${expected.certified}`);
  check(`${taskId} no node above soft`, graph.policy.max_concurrency <= limits.soft, `${graph.policy.max_concurrency}/${limits.soft}`);
  const checkpointResult = verifyNodeCheckpoints(taskDir);
  check(`${taskId} checkpoints verified`, checkpointResult.ok, `${checkpointResult.checks.filter((row) => row.checkpoint && row.hashes).length}/${checkpointResult.done_nodes}`);
  check(`${taskId} checkpoint count`, state.checkpoints.filter((checkpoint) => checkpoint.id.startsWith('node-')).length === expected.nodes);
  const recovery = recoveryPlan(taskDir);
  check(`${taskId} recovery plan`, recovery.ok && recovery.missing_checkpoints.length === 0);
  check(`${taskId} safe resume`, state.resume?.safe_to_resume === true);
  check(`${taskId} summary schema`, summary.schema === 'codeforge.m3-task-summary/v1');
  check(`${taskId} report task present`, Boolean(reportTask));
  check(`${taskId} report task done`, reportTask?.status === 'done');
  check(`${taskId} summary task dir`, summary.task_dir === taskDir);
  check(`${taskId} summary nodes`, summary.planned_nodes === expected.nodes);
  check(`${taskId} initial dispatch count`, reportTask?.initial_dispatch?.count === expected.dispatch, `${reportTask?.initial_dispatch?.count}/${expected.dispatch}`);
  check(`${taskId} initial dispatch under soft`, summary.initial_dispatch.count <= limits.soft);
  check(`${taskId} max running`, reportTask?.max_running === expected.maxRunning, `${reportTask?.max_running}/${expected.maxRunning}`);
  check(`${taskId} no running left`, state.nodes.every((node) => node.status !== 'running'));
  check(`${taskId} report budget schema`, summary.budget?.status === 'ok' || summary.budget?.status === 'warning', summary.budget?.status);

  const events = readEvents(path.join(ROOT, 'state/m3/events.jsonl'));
  check(`${taskId} event concurrency`, maxActive(events, taskId) === expected.maxRunning, `${maxActive(events, taskId)}/${expected.maxRunning}`);
  check(`${taskId} event concurrency <= soft`, maxActive(events, taskId) <= limits.soft);

  const gates = gateReports[taskId];
  const gateValidation = validateGateReport(gates);
  check(`${taskId} gate report schema`, gates.schema === 'codeforge.gate-report/v1');
  check(`${taskId} gate report valid`, gateValidation.ok, gateValidation.errors.join('; '));
  check(`${taskId} gate report five enabled`, JSON.stringify(gates.enabled) === JSON.stringify(GATE_IDS));
  check(`${taskId} gate applicable count`, gates.applicable.length === expected.gatesApplicable, String(gates.applicable.length));
  check(`${taskId} gate passed count`, gates.passed.length === expected.gatesApplicable, String(gates.passed.length));
  check(`${taskId} gate failures empty`, gates.failed.length === 0, gates.failed.join(','));
  check(`${taskId} gate pass rate`, gates.pass_rate === 1, String(gates.pass_rate));
  check(`${taskId} gate results five`, gates.results.length === 5);
  check(
    `${taskId} gate statuses`,
    gates.results.every((result) =>
      result.status === 'pass' || result.status === 'not_applicable' || result.status === 'disabled',
    ),
  );
  check(`${taskId} security gate pass`, gates.results.find((result) => result.gate_id === 'security')?.status === 'pass');
  check(`${taskId} security no secret hits`, (gates.results.find((result) => result.gate_id === 'security')?.secret_hits ?? []).length === 0);
  check(`${taskId} deliver gate pass`, gates.results.find((result) => result.gate_id === 'deliver')?.status === 'pass');
  check(`${taskId} not_applicable expected`, JSON.stringify(gates.not_applicable) === JSON.stringify(expected.notApplicable));
  check(`${taskId} build gate N/A reason`, expected.notApplicable.includes('build') ? gates.results.find((result) => result.gate_id === 'build')?.reason.includes('no build stage') : true);
  check(`${taskId} test gate N/A reason`, expected.notApplicable.includes('test') ? gates.results.find((result) => result.gate_id === 'test')?.reason.includes('no gate stage') : true);
  check(`${taskId} report gates passed`, reportTask?.gates?.passed?.length === expected.gatesApplicable);
  check(`${taskId} report gates failed empty`, (reportTask?.gates?.failed ?? []).length === 0);

  const stageTotals = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
  let tokenSum = 0;
  let handoffsValid = true;
  let handoffFilesValid = true;
  let checkpointsValid = true;
  let evidenceExists = true;
  let workspacesValid = true;
  let mergesValid = true;
  let contextRecorded = true;
  let contextWithinLimit = true;
  let mandatoryPresent = true;

  for (const node of graph.nodes) {
    const stateNode = state.nodes.find((item) => item.node_id === node.id);
    check(`${taskId} ${node.id} state exists`, Boolean(stateNode));
    if (!stateNode) continue;
    check(`${taskId} ${node.id} done`, stateNode.status === 'done');
    check(`${taskId} ${node.id} role`, stateNode.agent_id === node.owner_role, `${stateNode.agent_id}/${node.owner_role}`);
    check(`${taskId} ${node.id} attempts >= 1`, stateNode.attempts >= 1);
    check(`${taskId} ${node.id} tokens positive`, stateNode.tokens_used > 0, String(stateNode.tokens_used));
    tokenSum += stateNode.tokens_used ?? 0;
    stageTotals[node.stage] += stateNode.tokens_used ?? 0;
    const handoffResult = validateHandoff(stateNode.handoff);
    handoffsValid &&= handoffResult.ok;
    check(`${taskId} ${node.id} handoff valid`, handoffResult.ok, handoffResult.errors.join('; '));
    check(`${taskId} ${node.id} handoff tokens`, stateNode.handoff?.tokens_used === stateNode.tokens_used);
    check(`${taskId} ${node.id} handoff files changed`, (stateNode.handoff?.changed_files ?? []).length > 0);
    const handoffFile = `pilots/m3/evidence/${taskId}/${node.id}-handoff.json`;
    const handoffPayload = exists(handoffFile) ? readJson(handoffFile) : null;
    const handoffFileResult = validateHandoff(handoffPayload);
    handoffFilesValid &&= handoffFileResult.ok;
    check(`${taskId} ${node.id} handoff evidence`, handoffFileResult.ok, handoffFileResult.errors.join('; '));
    check(`${taskId} ${node.id} evidence files`, (stateNode.artifacts ?? []).length >= 2 && stateNode.artifacts.every((file) => exists(file)));
    evidenceExists &&= (stateNode.artifacts ?? []).length >= 2 && stateNode.artifacts.every((file) => exists(file));
    const checkpointPath = stateNode.checkpoint_path;
    check(`${taskId} ${node.id} checkpoint path`, Boolean(checkpointPath) && exists(checkpointPath), checkpointPath);
    if (checkpointPath && exists(checkpointPath)) {
      const checkpoint = readJson(checkpointPath);
      const hashOk = (checkpoint.artifacts ?? []).every((artifact) => {
        if (!artifact.exists) return false;
        return exists(artifact.path) && sha256(artifact.path) === artifact.sha256;
      });
      check(`${taskId} ${node.id} checkpoint hashes`, hashOk);
      check(`${taskId} ${node.id} checkpoint handoff`, checkpoint.handoff?.node_id === node.id);
      check(`${taskId} ${node.id} checkpoint tokens`, checkpoint.tokens_used === stateNode.tokens_used);
    } else {
      check(`${taskId} ${node.id} checkpoint hashes`, false, 'checkpoint missing');
    }
    check(`${taskId} ${node.id} workspace present`, Boolean(stateNode.workspace) && exists(stateNode.workspace));
    if (stateNode.workspace && exists(stateNode.workspace)) {
      const manifestFile = path.join(ROOT, stateNode.workspace, '.codeforge-workspace.json');
      const manifest = exists(manifestFile) ? readJson(manifestFile) : null;
      const workspaceOk = manifest?.isolated === true && manifest?.task_id === taskId;
      workspacesValid &&= workspaceOk;
      check(`${taskId} ${node.id} workspace isolated`, workspaceOk);
      const diff = workspaceDiff(path.join(ROOT, stateNode.workspace));
      check(`${taskId} ${node.id} workspace diff`, diff.changed.length > 0, String(diff.changed.length));
    } else {
      check(`${taskId} ${node.id} workspace isolated`, false, 'workspace missing');
      check(`${taskId} ${node.id} workspace diff`, false, 'workspace missing');
    }
    const mergeFile = `state/m3/merge/${taskId}/.merge-${node.id}.json`;
    const merge = exists(mergeFile) ? readJson(mergeFile) : null;
    const mergeOk = merge?.applied?.length > 0 && merge?.conflicts?.length === 0;
    mergesValid &&= mergeOk;
    check(`${taskId} ${node.id} merge applied`, mergeOk, `${merge?.applied?.length ?? 0} applied, ${merge?.conflicts?.length ?? 0} conflicts`);
    contextRecorded &&= (stateNode.context_files?.length ?? 0) > 0;
    check(`${taskId} ${node.id} context recorded`, (stateNode.context_files?.length ?? 0) > 0);
    check(`${taskId} ${node.id} context limit`, (stateNode.context_files?.length ?? 0) <= efficiencyPolicy.limits.max_selected_files);
    contextWithinLimit &&= (stateNode.context_files?.length ?? 0) <= efficiencyPolicy.limits.max_selected_files;
    const mandatory = efficiencyPolicy.mandatory_by_stage[node.stage] ?? [];
    const missing = mandatory.filter((file) => !(stateNode.context_files ?? []).includes(file));
    mandatoryPresent &&= missing.length === 0;
    check(`${taskId} ${node.id} mandatory context`, missing.length === 0, missing.join(', '));
  }

  check(`${taskId} token sum`, tokenSum === state.token_budget.used_total, `${tokenSum}/${state.token_budget.used_total}`);
  check(`${taskId} summary tokens`, summary.budget?.used_total === tokenSum, `${summary.budget?.used_total}/${tokenSum}`);
  check(`${taskId} stage token totals`, summary.budget?.by_stage && STAGES.filter((stage) => stage !== 'review' || card.token_budget.by_stage.review > 0).every((stage) => (summary.budget.by_stage[stage]?.used ?? 0) === stageTotals[stage]));
  check(`${taskId} handoffs aggregate`, handoffsValid);
  check(`${taskId} handoff files aggregate`, handoffFilesValid);
  check(`${taskId} evidence aggregate`, evidenceExists);
  check(`${taskId} workspaces aggregate`, workspacesValid);
  check(`${taskId} merges aggregate`, mergesValid);
  check(`${taskId} context aggregate`, contextRecorded && mandatoryPresent && contextWithinLimit);
  check(`${taskId} latest checkpoint`, state.checkpoints.length >= expected.nodes);
  check(`${taskId} report checkpoints`, reportTask?.checkpoints?.ok === true && reportTask?.checkpoints?.checked === expected.nodes);
  check(`${taskId} report merges`, reportTask?.merges?.merged_nodes === expected.nodes && reportTask?.merges?.conflicts === 0);
  check(`${taskId} summary checkpoints`, summary.checkpoints?.ok === true && summary.checkpoints?.checked === expected.nodes);
  check(`${taskId} summary merges`, summary.merges?.merged_nodes === expected.nodes && summary.merges?.conflicts === 0);
  check(`${taskId} validation ok`, summary.validation?.ok === true);

  if (taskId === 'CF-2026-301') {
    check(`${taskId} ninth rejected`, reportTask?.ninth_start_rejected?.ok === false);
    check(`${taskId} ninth cap message`, String(reportTask?.ninth_start_rejected?.error).includes('concurrency cap 8'));
    check(`${taskId} eighth starts only`, reportTask?.initial_dispatch?.dispatched?.length === 8);
    check(`${taskId} no gate stage`, graph.nodes.every((node) => node.stage !== 'gate'));
  } else {
    check(`${taskId} test result exists`, exists(`state/m3/tasks/${taskId}/quality/test-result.json`));
    const testResult = exists(`state/m3/tasks/${taskId}/quality/test-result.json`)
      ? readJson(`state/m3/tasks/${taskId}/quality/test-result.json`)
      : null;
    check(`${taskId} test sandbox runner`, testResult?.runner === 'sandbox');
    check(`${taskId} test ok`, testResult?.ok === true);
    check(`${taskId} test synthetic marker`, typeof testResult?.synthetic === 'boolean');
    check(`${taskId} report test ok`, reportTask?.test_result?.ok === true);
  }
}

// 390 repair lab must also be a real planned graph.
const graph390 = readJson('state/m3/tasks/CF-2026-390/task-graph.json');
const state390 = readJson('state/m3/tasks/CF-2026-390/state.json');
check('CF-2026-390 graph valid', validateGraph(graph390).ok);
check('CF-2026-390 nodes 5', graph390.nodes.length === 5, String(graph390.nodes.length));
check('CF-2026-390 done', state390.nodes.every((node) => node.status === 'done'));
check('CF-2026-390 checkpoints', verifyNodeCheckpoints('state/m3/tasks/CF-2026-390').ok);
check('CF-2026-390 baseline task exists', exists('state/m3/repair-baseline/task/state.json'));
check('CF-2026-390 baseline done', readJson('state/m3/repair-baseline/task/state.json').status === 'done');
const repairLabReport = readJson('pilots/m3/evidence/repairs.json');
check('repair report schema', repairLabReport.schema === 'codeforge.repair-report/v1', repairLabReport.schema);
check('repair report task', repairLabReport.task_id === 'CF-2026-390');
check('repair report 10 cases', (repairLabReport.cases ?? []).length === 10);
check('repair report meets requirement', repairLabReport.meets_requirement === true);
check('repair report all repaired', repairLabReport.repaired === 10 && repairLabReport.total === 10);
check('repair lab baseline restored', verifyNodeCheckpoints('state/m3/repair-baseline/task').ok || verifyNodeCheckpoints('state/m3/tasks/CF-2026-390').ok);

// ---------------------------------------------------------------------------
// 5. Context index, efficiency, and Token arithmetic
// ---------------------------------------------------------------------------
section('efficiency');
const indexV1 = loadContextIndex(CONTEXT_INDEX_V1_FILE);
const indexV0 = loadContextIndex(CONTEXT_INDEX_V0_FILE);
check('context v1 schema', indexV1.schema === 'codeforge.context-index/v1');
check('context v1 version', indexV1.version === '1.0.0');
check('context v0 schema preserved', indexV0.schema === 'codeforge.context-index/v0');
check('context v1 files count', indexV1.file_count === indexV1.files.length, `${indexV1.file_count}/${indexV1.files.length}`);
check('context v1 total bytes', indexV1.total_bytes === sum(indexV1.files.map((file) => file.bytes)));
check('context v1 files unique', new Set(indexV1.files.map((file) => file.path)).size === indexV1.files.length);
check('context v1 hashes', indexV1.files.every((file) => /^[a-f0-9]{64}$/.test(file.sha256)));
check('context v1 excludes itself', indexV1.files.every((file) => !/^specs\/context-index\.v\d+\.json$/.test(file.path)));
check('context v1 mandatory present', Object.values(efficiencyPolicy.mandatory_by_stage).flat().every((file) => indexV1.files.some((entry) => entry.path === file)));
check('context report match', report.context?.schema === indexV1.schema && report.context?.files === indexV1.file_count && report.context?.total_bytes === indexV1.total_bytes);
check('context v1 generated after M2', Date.parse(indexV1.generated_at) >= Date.parse(readJson('pilots/report-m2.json').generated_at));
check('context v1 full corpus token estimate', indexV1.tokens_full_corpus === undefined || indexV1.tokens_full_corpus === Math.ceil(indexV1.total_bytes / 4));

const indexByPath = new Map(indexV1.files.map((file) => [file.path, file]));
const perTaskEfficiency = {};
for (const taskId of TASK_IDS) {
  const expected = EXPECT[taskId];
  const graph = graphs[taskId];
  const state = states[taskId];
  const efficiency = efficiencyReports[taskId];
  const summary = taskSummaries[taskId];
  check(`${taskId} efficiency schema`, efficiency.schema === 'codeforge.m3-efficiency-report/v1');
  check(`${taskId} efficiency index source`, efficiency.source === 'specs/context-index.v1.json');
  check(`${taskId} efficiency node count`, efficiency.nodes.length === expected.nodes);
  let nodeBytes = 0;
  let nodeActual = 0;
  let nodeBaseline = 0;
  let nodeMisses = 0;
  let nodeFiles = 0;
  const taskReportEfficiency = report.efficiency?.tasks?.find((item) => item.task_id === taskId);
  for (const node of efficiency.nodes) {
    const stateNode = state.nodes.find((item) => item.node_id === node.node_id);
    const stage = graph.nodes.find((item) => item.id === node.node_id)?.stage;
    const mandatory = efficiencyPolicy.mandatory_by_stage[stage] ?? [];
    const selected = stateNode?.context_files ?? [];
    const selectedBytes = selected.reduce((total, file) => total + (indexByPath.get(file)?.bytes ?? 0), 0);
    const expectedActual = Math.ceil(selectedBytes / efficiencyPolicy.baseline.bytes_per_token) + efficiencyPolicy.limits.node_overhead_tokens;
    nodeBytes += selectedBytes;
    nodeActual += expectedActual;
    nodeBaseline += efficiencyPolicy.baseline.m2_stage_baseline_tokens[stage];
    nodeMisses += mandatory.filter((file) => !selected.includes(file)).length;
    nodeFiles += selected.length;
    check(`${taskId} ${node.node_id} selected bytes`, node.selected_bytes === selectedBytes, `${node.selected_bytes}/${selectedBytes}`);
    check(`${taskId} ${node.node_id} selected files`, node.selected_files === selected.length, `${node.selected_files}/${selected.length}`);
    check(`${taskId} ${node.node_id} actual tokens`, node.actual_tokens === expectedActual, `${node.actual_tokens}/${expectedActual}`);
    check(`${taskId} ${node.node_id} baseline`, node.baseline_tokens === efficiencyPolicy.baseline.m2_stage_baseline_tokens[stage]);
    check(`${taskId} ${node.node_id} misses zero`, node.mandatory_misses === 0);
    check(`${taskId} ${node.node_id} savings recomputable`, approx(node.saved_pct, (1 - node.actual_tokens / node.baseline_tokens) * 100, 0.02));
    check(`${taskId} ${node.node_id} selected indexable`, selected.every((file) => indexByPath.has(file)), selected.filter((file) => !indexByPath.has(file)).join(','));
    check(`${taskId} ${node.node_id} mandatory selected`, mandatory.every((file) => selected.includes(file)));
  }
  check(`${taskId} efficiency bytes total`, efficiency.totals.selected_bytes === nodeBytes, `${efficiency.totals.selected_bytes}/${nodeBytes}`);
  check(`${taskId} efficiency files total`, efficiency.totals.selected_files === nodeFiles, `${efficiency.totals.selected_files}/${nodeFiles}`);
  check(`${taskId} efficiency actual total`, efficiency.totals.actual_tokens === nodeActual, `${efficiency.totals.actual_tokens}/${nodeActual}`);
  check(`${taskId} efficiency baseline total`, efficiency.totals.baseline_tokens === nodeBaseline, `${efficiency.totals.baseline_tokens}/${nodeBaseline}`);
  check(`${taskId} efficiency baseline expected`, efficiency.totals.baseline_tokens === expected.baseline);
  check(`${taskId} efficiency saved recomputed`, approx(efficiency.totals.saved_pct, (1 - efficiency.totals.actual_tokens / efficiency.totals.baseline_tokens) * 100, 0.02), `${efficiency.totals.saved_pct}`);
  check(`${taskId} efficiency report task match`, taskReportEfficiency?.saved_pct === efficiency.totals.saved_pct && taskReportEfficiency?.actual_tokens === efficiency.totals.actual_tokens && taskReportEfficiency?.critical_file_misses === 0);
  check(`${taskId} efficiency threshold 40`, efficiency.totals.saved_pct >= 40, String(efficiency.totals.saved_pct));
  check(`${taskId} efficiency zero misses`, efficiency.totals.critical_file_misses === 0 && nodeMisses === 0);
  check(`${taskId} efficiency ok`, efficiency.ok === true);
  check(`${taskId} efficiency summary`, summary.efficiency?.saved_pct === efficiency.totals.saved_pct && summary.efficiency?.critical_file_misses === 0);
  const fullCorpus = expected.nodes * Math.ceil(indexV1.total_bytes / efficiencyPolicy.baseline.bytes_per_token);
  check(`${taskId} full corpus baseline`, efficiency.totals.full_corpus_baseline_tokens === fullCorpus, `${efficiency.totals.full_corpus_baseline_tokens}/${fullCorpus}`);
  check(`${taskId} full corpus savings`, approx(efficiency.totals.full_corpus_saved_pct, (1 - efficiency.totals.actual_tokens / fullCorpus) * 100, 0.02));
  perTaskEfficiency[taskId] = efficiency.totals;
}
check('efficiency all tasks threshold', Object.values(perTaskEfficiency).every((item) => item.saved_pct >= 40));
check('efficiency all misses zero', Object.values(perTaskEfficiency).every((item) => item.critical_file_misses === 0));
check('efficiency report all ok', report.efficiency?.all_ok === true);
check('efficiency report tasks 3', report.efficiency?.tasks?.length === 3);
check('efficiency report min saved', approx(report.summary?.min_saved_pct, Math.min(...Object.values(perTaskEfficiency).map((item) => item.saved_pct)), 0.02));
check('efficiency report max saved', approx(report.summary?.max_saved_pct, Math.max(...Object.values(perTaskEfficiency).map((item) => item.saved_pct)), 0.02));

// ---------------------------------------------------------------------------
// 6. Dynamic model routing
// ---------------------------------------------------------------------------
section('routing');
const routingReport = report.routing;
check('routing report schema', routingReport.schema === 'codeforge.m3-routing-report/v1');
check('routing report source', routingReport.source === 'specs/model-routing.v2.json');
check('routing report health threshold', routingReport.health_failure_threshold === 2);
check('routing report critical approval', routingReport.critical_requires_approval === true);
check('routing report 7 cases', routingReport.cases.length === 7, String(routingReport.cases.length));
check('routing case ids unique', new Set(routingReport.cases.map((item) => item.id)).size === 7);
check('routing evidence file', exists('pilots/m3/routing/cases.json'));
if (exists('pilots/m3/routing/cases.json')) {
  const routingEvidence = readJson('pilots/m3/routing/cases.json');
  check('routing evidence schema', routingEvidence.schema === routingReport.schema);
  check('routing evidence cases', routingEvidence.cases?.length === routingReport.cases.length);
}
for (const testCase of routingReport.cases) {
  const decision = testCase.decision;
  const rerun = routeRoleDynamic(routingPolicy, testCase.role_id, decision.tier ?? 'full', testCase.options ?? {});
  check(`routing ${testCase.id} role stable`, decision.role_id === testCase.role_id);
  check(`routing ${testCase.id} status`, decision.status === rerun.status, `${decision.status}/${rerun.status}`);
  check(`routing ${testCase.id} selected`, decision.selected === rerun.selected, `${decision.selected}/${rerun.selected}`);
  check(`routing ${testCase.id} blocked`, decision.blocked === rerun.blocked);
  check(`routing ${testCase.id} approval`, decision.requires_approval === rerun.requires_approval);
  check(`routing ${testCase.id} fallback reason`, decision.fallback_reason === rerun.fallback_reason, decision.fallback_reason ?? 'none');
  check(`routing ${testCase.id} no role mutation`, decision.role_id === testCase.role_id && decision.primary === rerun.primary);
  check(`routing ${testCase.id} dynamic marker`, decision.dynamic === true);
}
const routeById = Object.fromEntries(routingReport.cases.map((item) => [item.id, item.decision]));
check('routing healthy primary', routeById.healthy_primary?.status === 'healthy' && routeById.healthy_primary?.selected === 'reasoning');
check('routing noncritical fallback', routeById.fallback_noncritical?.status === 'fallback' && routeById.fallback_noncritical?.selected === 'reasoning');
check('routing noncritical reason written', String(routeById.fallback_noncritical?.fallback_reason).includes('coding unavailable'));
check('routing critical needs approval', routeById.critical_low_fallback_needs_approval?.status === 'needs_approval' && routeById.critical_low_fallback_needs_approval?.requires_approval === true && routeById.critical_low_fallback_needs_approval?.blocked === true);
check('routing critical approved fallback', routeById.critical_low_fallback_approved?.status === 'fallback' && routeById.critical_low_fallback_approved?.requires_approval === true && routeById.critical_low_fallback_approved?.blocked === false);
check('routing all unavailable blocked', routeById.all_unavailable?.status === 'blocked' && routeById.all_unavailable?.selected === null);
check('routing health one failure healthy', routeById.health_one_failure?.status === 'healthy' && routeById.health_one_failure?.selected === 'coding');
check('routing health threshold fallback', routeById.health_threshold_failure?.status === 'fallback' && routeById.health_threshold_failure?.selected === 'reasoning');
check('routing critical role protected', routeById.critical_low_fallback_needs_approval?.critical_role === true);

// ---------------------------------------------------------------------------
// 7. Dedupe
// ---------------------------------------------------------------------------
section('dedupe');
const card303 = cards['CF-2026-303'];
const pair = dedupePair(card303, card304, { policy: dedupePolicy });
const independent = dedupePair(cards['CF-2026-301'], cards['CF-2026-302'], { policy: dedupePolicy });
const dedupeReport = report.dedupe;
check('dedupe report schema', dedupeReport.schema === 'codeforge.m3-dedupe-report/v1');
check('dedupe report policy', dedupeReport.policy === 'specs/dedupe-policy.v1.json');
check('dedupe recompute score', approx(pair.score, 0.9571, 0.0001), String(pair.score));
check('dedupe recompute merge', pair.action === 'merge', pair.action);
check('dedupe reported score', approx(dedupeReport.duplicate?.score, pair.score, 0.0001), `${dedupeReport.duplicate?.score}/${pair.score}`);
check('dedupe reported merge', dedupeReport.duplicate?.action === 'merge');
check('dedupe canonical 303', dedupeReport.duplicate?.canonical === 'CF-2026-303');
check('dedupe candidate 304', dedupeReport.duplicate?.candidate === 'CF-2026-304');
check('dedupe audit decision', dedupeReport.duplicate?.audit?.action === 'merge');
check('dedupe audit canonical id', dedupeReport.duplicate?.audit?.canonical_task_id === 'CF-2026-303');
check('dedupe preserves both cards', dedupeReport.duplicate?.audit?.preserved_evidence?.length === 2);
check('dedupe budget max not sum', dedupeReport.duplicate?.summary?.budget_total === 300000 && dedupeReport.duplicate?.summary?.budget_policy === 'max-not-sum');
check('dedupe permissions allowed intersection', dedupeReport.duplicate?.summary?.permissions?.allowed?.every((tool) => card303.permissions.allowed.includes(tool) && card304.permissions.allowed.includes(tool)));
check('dedupe permissions denied union', dedupeReport.duplicate?.summary?.permissions?.denied?.length >= card303.permissions.denied.length);
check('dedupe recompute independent', independent.action === 'independent', independent.action);
check('dedupe independent score', approx(independent.score, 0.0907, 0.0001), String(independent.score));
check('dedupe reported independent', dedupeReport.independent?.action === 'independent' && approx(dedupeReport.independent?.score, 0.0907, 0.0001));
check('dedupe not forced merge', dedupeReport.independent?.canonical === 'CF-2026-301' && dedupeReport.independent?.candidate === 'CF-2026-302');
check('dedupe merge file', exists('pilots/m3/dedupe/decisions/merged-CF-2026-303.json'));
check('dedupe cancelled file', exists('pilots/m3/dedupe/decisions/cancelled-CF-2026-304.json'));
check('dedupe decision file', exists('pilots/m3/dedupe/decisions/CF-2026-303-vs-CF-2026-304.json'));
check('dedupe independent file', exists('pilots/m3/dedupe/decisions/CF-2026-301-vs-CF-2026-302.json'));
if (exists('pilots/m3/dedupe/decisions/CF-2026-303-vs-CF-2026-304.json')) {
  const dedupeDecision = readJson('pilots/m3/dedupe/decisions/CF-2026-303-vs-CF-2026-304.json');
  check('dedupe decision valid', validateDedupeResult(dedupeDecision).ok, validateDedupeResult(dedupeDecision).errors.join('; '));
  check('dedupe decision merge', dedupeDecision.action === 'merge');
}
if (exists('pilots/m3/dedupe/decisions/merged-CF-2026-303.json')) {
  const mergedCard = readJson('pilots/m3/dedupe/decisions/merged-CF-2026-303.json');
  check('dedupe merged card valid', validateCard(mergedCard).ok, validateCard(mergedCard).errors.join('; '));
  check('dedupe merged status planned', mergedCard.status === 'planned');
  check('dedupe merged budget', mergedCard.token_budget.total === 300000);
  check('dedupe merged evidence', mergedCard.dedupe?.merged_task_ids?.includes('CF-2026-304'));
}
if (exists('pilots/m3/dedupe/decisions/cancelled-CF-2026-304.json')) {
  const cancelled = readJson('pilots/m3/dedupe/decisions/cancelled-CF-2026-304.json');
  check('dedupe cancelled status', cancelled.status === 'cancelled');
  check('dedupe cancelled canonical', cancelled.dedupe?.canonical_task_id === 'CF-2026-303');
}

// ---------------------------------------------------------------------------
// 8. Auto repair fault lab
// ---------------------------------------------------------------------------
section('repairs');
const repairCasesDir = path.join(ROOT, 'pilots/m3/repair/cases');
const repairCaseFiles = fs.existsSync(repairCasesDir)
  ? fs.readdirSync(repairCasesDir).filter((file) => file.endsWith('.json')).sort()
  : [];
check('repair case files 10', repairCaseFiles.length === 10, String(repairCaseFiles.length));
check('repair case files named by fault', JSON.stringify(repairCaseFiles.map((file) => file.replace(/\.json$/, '')).sort()) === JSON.stringify([...FAULT_IDS].sort()));
check('repair report cases 10', repairLabReport.cases?.length === 10);
const repairSummary = repairLabReport.summary ?? repairLabReport;
check('repair summary injected', repairSummary.injected === 10 || repairLabReport.cases.every((item) => item.injected), String(repairSummary.injected));
check('repair summary detected', repairSummary.detected === 10 || repairLabReport.cases.every((item) => item.detected), String(repairSummary.detected));
check('repair summary repaired', repairSummary.repaired === 10 || repairLabReport.cases.every((item) => item.repaired), String(repairSummary.repaired));
check('repair repaired >= 8', (repairSummary.repaired ?? 0) >= 8, String(repairSummary.repaired));
check('repair rate recorded', repairSummary.repaired === 10 && repairSummary.total === 10);
for (const faultId of FAULT_IDS) {
  const file = `pilots/m3/repair/cases/${faultId}.json`;
  check(`repair ${faultId} file`, exists(file));
  if (!exists(file)) continue;
  const item = readJson(file);
  check(`repair ${faultId} schema`, item.schema === 'codeforge.repair-case/v1');
  check(`repair ${faultId} fault id`, item.fault_id === faultId);
  check(`repair ${faultId} strategy`, typeof item.strategy === 'string' && item.strategy.length > 0);
  check(`repair ${faultId} injected`, item.injected === true);
  check(`repair ${faultId} detected`, item.detected === true);
  check(`repair ${faultId} repaired`, item.repaired === true);
  check(`repair ${faultId} verified`, item.verification?.ok === true);
  check(`repair ${faultId} injection evidence`, item.injection?.ok === true);
  check(`repair ${faultId} detection evidence`, item.detection?.detected === true);
  check(`repair ${faultId} baseline recorded`, typeof item.baseline === 'string' && item.baseline.length > 0);
}

// ---------------------------------------------------------------------------
// 9. Permissions, sandbox, budget, and security negative
// ---------------------------------------------------------------------------
section('permissions');
const permissionReport = report.permissions;
const permissionAudit = readAudit('state/m3/audit/permission.jsonl');
const permissionSummary = auditSummary(permissionAudit);
check('permission report schema', permissionReport.schema === 'codeforge.m3-permission-report/v1');
check('permission cases 8', permissionReport.cases.length === 8);
check('permission audit 8', permissionAudit.length === 8, String(permissionAudit.length));
check('permission audit allow 3', permissionSummary.by_decision.allow === 3, String(permissionSummary.by_decision.allow));
check('permission audit deny 4', permissionSummary.by_decision.deny === 4, String(permissionSummary.by_decision.deny));
check('permission audit approval 1', permissionSummary.by_decision.requires_approval === 1, String(permissionSummary.by_decision.requires_approval));
check('permission reported summary', permissionReport.audit_summary?.total === 8 && permissionReport.audit_summary?.by_decision?.deny === 4);
check('permission all expected', permissionReport.cases.every((item) => item.decision === item.expected));
check('permission case ids unique', new Set(permissionReport.cases.map((item) => item.id)).size === 8);
check('permission denial rationale', permissionReport.cases.filter((item) => item.decision === 'deny').every((item) => item.reason.length > 0));
check('permission no high-risk auto approval', permissionReport.cases.find((item) => item.id === 'high_risk_requires_approval')?.decision === 'requires_approval');
check('permission high-risk approved scoped', permissionReport.cases.find((item) => item.id === 'high_risk_approved')?.decision === 'allow');
check('permission unknown tool denied', permissionReport.cases.find((item) => item.id === 'unknown_tool' || item.tool === 'not.a.tool')?.decision === 'deny');

const tempDir = path.join(ROOT, 'state', '_m3-check');
fs.rmSync(tempDir, { recursive: true, force: true });
fs.mkdirSync(tempDir, { recursive: true });
const tempAudit = path.join(tempDir, 'permission.jsonl');
const allowProbe = authorize({ roleId: 'requirement-analyst', tool: 'filesystem.read', card: cards['CF-2026-301'], auditFile: tempAudit });
const cardDenyProbe = authorize({ roleId: 'requirement-analyst', tool: 'secret.read', card: cards['CF-2026-301'], auditFile: tempAudit });
const roleDenyProbe = authorize({ roleId: 'test-automation-engineer', tool: 'quality.gate', card: cards['CF-2026-302'], auditFile: tempAudit });
const approvalProbe = authorize({ roleId: 'devops-engineer', tool: 'deployment.production', card: cards['CF-2026-302'], auditFile: tempAudit });
const approvedProbe = authorize({ roleId: 'devops-engineer', tool: 'deployment.production', card: cards['CF-2026-302'], approved: true, auditFile: tempAudit });
const unknownProbe = authorize({ roleId: 'requirement-analyst', tool: 'not.a.tool', card: cards['CF-2026-301'], auditFile: tempAudit });
check('permission allow independent', allowProbe.decision === 'allow', allowProbe.reason);
check('permission card deny independent', cardDenyProbe.decision === 'deny', cardDenyProbe.reason);
check('permission role deny independent', roleDenyProbe.decision === 'deny', roleDenyProbe.reason);
check('permission approval independent', approvalProbe.decision === 'requires_approval', approvalProbe.reason);
check('permission approved independent', approvedProbe.decision === 'allow', approvedProbe.reason);
check('permission unknown independent', unknownProbe.decision === 'deny', unknownProbe.reason);
const tempAuditRows = readAudit(tempAudit);
check('permission independent audit rows', tempAuditRows.length === 6, String(tempAuditRows.length));
check('permission independent reasons', tempAuditRows.every((item) => typeof item.reason === 'string' && item.reason.length > 0));
fs.rmSync(tempDir, { recursive: true, force: true });

section('sandbox');
const sandboxReport = report.sandbox;
const sandboxAudit = readSandboxAudit({ policy: sandboxPolicy });
check('sandbox report schema', sandboxReport.schema === 'codeforge.m3-sandbox-report/v1');
check('sandbox report policy', sandboxReport.policy === 'specs/sandbox-policy.v2.json');
check('sandbox audit exists', sandboxAudit.length >= 5, String(sandboxAudit.length));
check('sandbox report audit rows', sandboxReport.audit_rows === 5 && sandboxAudit.length >= sandboxReport.audit_rows, `${sandboxReport.audit_rows}/${sandboxAudit.length}`);
check('sandbox allowed run', sandboxReport.allowed?.ok === true);
check('sandbox allowed output', sandboxReport.allowed?.stdout === 'sandbox-ok', sandboxReport.allowed?.stdout);
check('sandbox denied command', sandboxReport.denied_command?.denied === true && String(sandboxReport.denied_command?.reason).includes('powershell'));
check('sandbox denied escape', sandboxReport.denied_escape?.denied === true && String(sandboxReport.denied_escape?.reason).includes('parent traversal'));
check('sandbox denied eval', sandboxReport.denied_eval?.denied === true && String(sandboxReport.denied_eval?.reason).includes('eval'));
check('sandbox timeout', sandboxReport.timeout?.timedOut === true && sandboxReport.timeout?.ok === false);
check('sandbox residual risks reported', sandboxReport.residual_risks?.length === 4);
check('sandbox audit denials recorded', sandboxAudit.some((item) => item.decision === 'deny' || item.denied === true));
check('sandbox audit timeout recorded', sandboxAudit.some((item) => item.decision === 'timeout' || item.timedOut === true));
check('sandbox audit allowed recorded', sandboxAudit.some((item) => item.decision === 'allow' || item.ok === true));

section('budget');
const budgetReport = report.budget;
check('budget report schema', budgetReport.schema === 'codeforge.m3-budget-report/v1');
check('budget thresholds 70/85/100', JSON.stringify(budgetReport.thresholds.map((item) => item.pct)) === JSON.stringify([70, 85, 100]));
check('budget 70 warning', budgetReport.thresholds[0].status === 'warning' && budgetReport.thresholds[0].blocked === false);
check('budget 85 critical', budgetReport.thresholds[1].status === 'critical' && budgetReport.thresholds[1].action === 'shrink-context');
check('budget 100 exhausted', budgetReport.thresholds[2].status === 'exhausted' && budgetReport.thresholds[2].blocked === true);
check('budget context limit 5', budgetReport.normal_context_limit === 5);
check('budget critical limit 3', budgetReport.critical_context_limit === 3 && budgetReport.shrunk_search_hits === 3);
check('budget blocked start false', budgetReport.blocked_start?.ok === false);
check('budget blocked reason', String(budgetReport.blocked_start?.error).includes('预算已耗尽'));
check('budget synthetic', budgetReport.synthetic === true);
const probeBudget = createTokenBudget({ token_budget: { total: 100000, by_stage: { plan: 50000, build: 20000, gate: 10000, review: 10000, deliver: 10000 } } });
check('budget probe initial ok', probeBudget.status === 'ok' && canStartNewNode(probeBudget).allowed === true);
recordTokens(probeBudget, 'plan', 70000);
check('budget probe 70 warning', probeBudget.status === 'warning' && canStartNewNode(probeBudget).allowed === true);
check('budget probe context 5', contextLimitForBudget(probeBudget).limit === 5, String(contextLimitForBudget(probeBudget).limit));
recordTokens(probeBudget, 'plan', 16000);
check('budget probe 86 critical', probeBudget.status === 'critical' && canStartNewNode(probeBudget).allowed === true);
check('budget probe context 3', contextLimitForBudget(probeBudget).limit === 3, String(contextLimitForBudget(probeBudget).limit));
recordTokens(probeBudget, 'plan', 14000);
check('budget probe 100 exhausted', probeBudget.status === 'exhausted' && canStartNewNode(probeBudget).allowed === false);
check('budget probe summary blocked', budgetSummary(probeBudget).blocked === true && budgetSummary(probeBudget).remaining === 0);

section('security');
const securityNegative = readJson('pilots/m3/evidence/security-negative.json');
const negativeFile = securityNegative.injected_file;
const negativeHits = exists(negativeFile) ? scanTextForSecrets(readText(negativeFile)) : [];
check('security negative file', exists(negativeFile));
check('security negative scanner hits', negativeHits.length >= 2, String(negativeHits.length));
check('security negative schema', securityNegative.schema === 'codeforge.m3-security-negative/v1');
check('security negative blocked', securityNegative.gate_status === 'blocked');
check('security negative failed scan', securityNegative.failed_checks.includes('secret_scan'));
check('security negative not repairable', securityNegative.repairable === false);
check('security negative hits recorded', (securityNegative.secret_hits ?? []).length > 0);
const negativeContext = loadTaskContext('state/m3/tasks/CF-2026-302', { evidenceFiles: [negativeFile] });
const negativeGate = runGate('security', negativeContext, gatePolicy);
check('security gate independent negative', negativeGate.ok === false && negativeGate.result.status === 'blocked', negativeGate.result?.status);
check('security negative gate repairable false', negativeGate.repairable === false);

// ---------------------------------------------------------------------------
// 10. Evaluator and calibration
// ---------------------------------------------------------------------------
section('evaluator');
const evaluatorReport = report.evaluator;
const evaluatorTasks = evaluatorReport.tasks ?? [];
const evaluatorRoles = evaluatorReport.roles ?? {};
check('evaluator report schema', evaluatorReport.schema === 'codeforge.m3-evaluator-report/v1');
check('evaluator report tasks 3', evaluatorTasks.length === 3, String(evaluatorTasks.length));
check('evaluator report all passed', evaluatorReport.all_tasks_passed === true);
check('evaluator tasks ids', JSON.stringify(evaluatorTasks.map((item) => item.task_id)) === JSON.stringify(TASK_IDS));
for (const evaluation of evaluatorTasks) {
  const validation = validateEvaluation(evaluation, evaluatorPolicy);
  const taskId = evaluation.task_id;
  check(`${taskId} evaluation schema`, evaluation.schema === 'codeforge.evaluation/v1');
  check(`${taskId} evaluation valid`, validation.ok, validation.errors.join('; '));
  check(`${taskId} evaluation weights`, JSON.stringify(evaluation.weights) === JSON.stringify(evaluatorPolicy.weights));
  check(`${taskId} evaluation score`, typeof evaluation.score === 'number' && evaluation.score >= 0 && evaluation.score <= 100, String(evaluation.score));
  check(`${taskId} evaluation passed`, evaluation.passed === true, `${evaluation.score}/${evaluatorPolicy.pass_score}`);
  check(`${taskId} evaluation score >= 75`, evaluation.score >= 75, String(evaluation.score));
  check(`${taskId} evaluation grade`, ['A', 'B', 'C', 'D'].includes(evaluation.grade), evaluation.grade);
  const metrics = evaluation.metrics;
  const expectedDelivery = Math.min(100, metrics.completion_rate * 60 + metrics.gate_pass_rate * 40);
  const expectedEvidence = Math.min(100, metrics.handoff_rate * 40 + metrics.checkpoint_rate * 40 + metrics.test_evidence_rate * 20);
  const expectedEfficiency = Math.min(100, (metrics.saved_pct / 40) * 80 + 20) * (metrics.budget_status === 'exhausted' ? 0.5 : 1);
  const expectedReliability = Math.max(0, 100 - metrics.failed_nodes * 15 - metrics.recovery_failures * 25) * (0.7 + metrics.recovery_rate * 0.3);
  const expectedCompliance = (metrics.security_pass ? 70 : 20) + (metrics.approval_pass ? 15 : 0) + (metrics.permission_violations === 0 ? 15 : 0);
  check(`${taskId} evaluation delivery formula`, approx(evaluation.dimensions.delivery, expectedDelivery, 0.02), `${evaluation.dimensions.delivery}/${expectedDelivery}`);
  check(`${taskId} evaluation evidence formula`, approx(evaluation.dimensions.evidence, expectedEvidence, 0.02), `${evaluation.dimensions.evidence}/${expectedEvidence}`);
  check(`${taskId} evaluation efficiency formula`, approx(evaluation.dimensions.efficiency, expectedEfficiency, 0.02), `${evaluation.dimensions.efficiency}/${expectedEfficiency}`);
  check(`${taskId} evaluation reliability formula`, approx(evaluation.dimensions.reliability, expectedReliability, 0.02), `${evaluation.dimensions.reliability}/${expectedReliability}`);
  check(`${taskId} evaluation compliance formula`, approx(evaluation.dimensions.compliance, expectedCompliance, 0.02), `${evaluation.dimensions.compliance}/${expectedCompliance}`);
  const weighted = Object.entries(evaluatorPolicy.weights).reduce((total, [key, weight]) => total + evaluation.dimensions[key] * weight, 0) / weightTotal;
  check(`${taskId} evaluation weighted score`, approx(evaluation.score, weighted, 0.02), `${evaluation.score}/${Number(weighted.toFixed(2))}`);
  check(`${taskId} evaluation recovery cases`, evaluation.recovery_cases?.length === 10);
  check(`${taskId} evaluation role stats`, Object.keys(evaluation.role_stats ?? {}).length > 0);
  check(`${taskId} evaluation gate counts`, evaluation.gates_applicable === EXPECT[taskId].gatesApplicable && evaluation.gates_passed === EXPECT[taskId].gatesApplicable);
}
check('evaluator roles total 40', evaluatorRoles.total_roles === 40, String(evaluatorRoles.total_roles));
check('evaluator active roles 16', evaluatorRoles.active_roles === 16, String(evaluatorRoles.active_roles));
check('evaluator inactive roles 24', evaluatorRoles.inactive_roles === 24, String(evaluatorRoles.inactive_roles));
check('evaluator role entries 40', evaluatorRoles.entries?.length === 40);
check('evaluator role ids match team', JSON.stringify(evaluatorRoles.entries.map((item) => item.role_id).sort()) === JSON.stringify([...roleIds].sort()));
check('evaluator inactive scores null', evaluatorRoles.entries.filter((item) => !item.active).every((item) => item.score === null));
check('evaluator inactive dimensions null', evaluatorRoles.entries.filter((item) => !item.active).every((item) => item.dimensions === null));
check('evaluator inactive samples zero', evaluatorRoles.entries.filter((item) => !item.active).every((item) => item.samples === 0));
check('evaluator active numeric', evaluatorRoles.entries.filter((item) => item.active).every((item) => typeof item.score === 'number' && item.score > 0));
check('evaluator active task ids', evaluatorRoles.entries.filter((item) => item.active).every((item) => item.task_ids.length > 0));
check('evaluator role scores recomputable', evaluatorRoles.entries.filter((item) => item.active).every((item) => {
  const weighted = Object.entries(evaluatorPolicy.weights).reduce((total, [key, weight]) => total + item.dimensions[key] * weight, 0) / weightTotal;
  return approx(item.score, weighted, 0.02);
}));
check('evaluator tasks evidence', exists('pilots/m3/evaluator/tasks.json'));
check('evaluator roles evidence', exists('pilots/m3/evaluator/roles.json'));
check('evaluator calibration evidence', exists('pilots/m3/evaluator/calibration.json'));
check('evaluator calibration present', evaluatorReport.calibration?.schema === 'codeforge.evaluator-calibration/v1');
check('evaluator calibration not perfect', evaluatorReport.calibration?.degraded_score < 75, String(evaluatorReport.calibration?.degraded_score));
check('evaluator calibration below healthy', evaluatorReport.calibration?.degraded_score < evaluatorReport.calibration?.healthy_score, `${evaluatorReport.calibration?.degraded_score}/${evaluatorReport.calibration?.healthy_score}`);
check('evaluator calibration delta positive', evaluatorReport.calibration?.delta > 0, String(evaluatorReport.calibration?.delta));
check('evaluator calibration grade D', evaluatorReport.calibration?.evaluation?.grade === 'D', evaluatorReport.calibration?.evaluation?.grade);
check('evaluator calibration valid', validateEvaluation(evaluatorReport.calibration?.evaluation, evaluatorPolicy).ok);
check('evaluator calibration summary match', report.summary.evaluator_calibration_score === evaluatorReport.calibration?.degraded_score);

// ---------------------------------------------------------------------------
// 11. ROI ledger
// ---------------------------------------------------------------------------
section('roi');
const roiReport = report.roi;
const ledgerLines = readText('pilots/m3/roi/ledger.jsonl').trim().split(/\r?\n/).filter(Boolean);
const roiRecords = ledgerLines.map((line) => JSON.parse(line));
const roiSummary = summarizeRoi(roiRecords, roiPolicy);
check('roi report schema', roiReport.schema === 'codeforge.m3-roi-report/v1');
check('roi ledger 26 lines', roiRecords.length === 26, String(roiRecords.length));
check('roi report count', roiReport.ledger?.count === roiRecords.length, `${roiReport.ledger?.count}/${roiRecords.length}`);
check('roi report sha', roiReport.ledger?.sha256 === sha256('pilots/m3/roi/ledger.jsonl'));
check('roi summary file', exists('pilots/m3/roi/summary.json'));
check('roi records unique ids', new Set(roiRecords.map((item) => item.id)).size === roiRecords.length);
check('roi records task ids valid', roiRecords.every((item) => TASK_IDS.includes(item.task_id)));
check('roi records agent ids valid', roiRecords.every((item) => roleIds.includes(item.agent_id)));
check('roi all synthetic', roiRecords.every((item) => item.synthetic === true));
check('roi min confidence', roiRecords.every((item) => item.confidence >= roiPolicy.min_confidence));
check('roi all records valid', roiRecords.every((item) => validateRoiRecord(item, roiPolicy).ok), roiRecords.filter((item) => !validateRoiRecord(item, roiPolicy).ok).map((item) => item.id).join(','));
check('roi decisions keep', roiRecords.every((item) => item.decision === 'keep'));
check('roi summary total', roiSummary.total === 26);
check('roi summary all keep', roiSummary.decisions.keep === 26 && roiSummary.decisions.review === 0 && roiSummary.decisions.reject === 0);
const stateTokenTotal = Object.values(states).reduce((total, state) => total + state.token_budget.used_total, 0);
const baselineTokenTotal = Object.values(efficiencyReports).reduce((total, efficiency) => total + efficiency.totals.baseline_tokens, 0);
check('roi summary estimated from baselines', roiSummary.estimated_tokens === baselineTokenTotal, `${roiSummary.estimated_tokens}/${baselineTokenTotal}`);
check('roi summary actual from state', roiSummary.actual_tokens === stateTokenTotal, `${roiSummary.actual_tokens}/${stateTokenTotal}`);
check('roi summary delta recomputed', roiSummary.token_delta === roiSummary.actual_tokens - roiSummary.estimated_tokens, String(roiSummary.token_delta));
check('roi meets min records', roiSummary.meets_m3_minimum === true);
check('roi reported summary', roiReport.summary?.total === roiSummary.total && roiReport.summary?.actual_tokens === roiSummary.actual_tokens);
check('roi one record per node', roiRecords.length === 9 + 9 + 8);
check('roi record actuals match state', roiRecords.reduce((total, record) => total + record.actual_tokens, 0) === stateTokenTotal);
check('roi basis baseline cited', roiRecords.every((item) => item.basis.includes('M2 stage baseline')));
check('roi not used for auto-expansion', exists('specs/roi-policy.v1.json') && roiPolicy.rules.some((rule) => rule.includes('不得成为自动扩编的理由')));

// ---------------------------------------------------------------------------
// 12. Pressure and observability
// ---------------------------------------------------------------------------
section('pressure');
const pressure = report.pressure;
check('pressure schema', pressure.schema === 'codeforge.m3-pressure-report/v1');
check('pressure source local', pressure.source === 'local scheduler micro-profile');
check('pressure 5 rounds', pressure.rounds?.length === 5, String(pressure.rounds?.length));
check('pressure all dispatch 8', pressure.rounds.every((round) => round.dispatched === 8));
check('pressure running 8', pressure.rounds.every((round) => round.running_after === 8));
check('pressure ninth rejected', pressure.rounds.every((round) => round.rejected_ninth === true));
check('pressure rejection message', pressure.rounds.every((round) => String(round.rejected_error).includes('concurrency cap 8')));
check('pressure reported all rounds dispatch', pressure.all_rounds_dispatch_8 === true);
check('pressure reported all rounds reject', pressure.all_rounds_reject_9 === true);
check('pressure certified 8', pressure.certified === 8);
check('pressure soft 8', pressure.soft === 8);
check('pressure hard 12 config', pressure.hard === 12);
check('pressure hard not exercised', pressure.hard_limit_exercised === false);
check('pressure dispatch p95', pressure.dispatch_p95_ms === Math.max(...pressure.rounds.map((round) => round.dispatch_ms)), `${pressure.dispatch_p95_ms}`);
check('pressure peak rss', pressure.peak_rss_mb === Math.max(...pressure.rounds.map((round) => round.rss_mb)), `${pressure.peak_rss_mb}`);
check('pressure synthetic', pressure.synthetic === true);
check('pressure note honest', String(pressure.note).includes('不是真实 LLM'));
check('pressure evidence file', exists('pilots/m3/pressure.json'));
for (let round = 1; round <= 5; round += 1) {
  const stateFile = `state/m3/pressure/round-${round}/state.json`;
  check(`pressure round ${round} state`, exists(stateFile));
  if (exists(stateFile)) {
    const pressureState = readJson(stateFile);
    check(`pressure round ${round} running`, pressureState.nodes.filter((node) => node.status === 'running').length === 8);
    check(`pressure round ${round} one ready`, pressureState.nodes.filter((node) => node.status === 'ready').length === 1);
  }
}

section('observability');
const events = readEvents(path.join(ROOT, 'state/m3/events.jsonl'));
const eventSummary = summarizeEvents(events);
check('events parse', eventSummary.malformed === 0, String(eventSummary.malformed));
check('events report total', eventSummary.total === report.observability?.total, `${eventSummary.total}/${report.observability?.total}`);
check('events 4 tasks', eventSummary.tasks === 4, String(eventSummary.tasks));
check('events 31 nodes', eventSummary.nodes === 31, String(eventSummary.nodes));
check('events 66 evidence', eventSummary.evidence === 66, String(eventSummary.evidence));
check('events zero failures', eventSummary.failures === 0, String(eventSummary.failures));
check('events report match', JSON.stringify(eventSummary.by_event) === JSON.stringify(report.observability?.by_event));
check('events all timestamps', events.every((event) => !Number.isNaN(Date.parse(event.ts))));
check('events node ids known', events.filter((event) => event.node_id).every((event) => graphs[event.task_id]?.nodes.some((node) => node.id === event.node_id) || event.task_id === 'CF-2026-390'));
check(
  'events complete count',
  events.filter((event) => event.event === 'complete').length === 31,
  String(events.filter((event) => event.event === 'complete').length),
);

// ---------------------------------------------------------------------------
// 13. Reports and documentation
// ---------------------------------------------------------------------------
section('docs');
check('M3 execution report exists', exists('M3-EXECUTION-REPORT.md'));
if (exists('M3-EXECUTION-REPORT.md')) {
  const executionReport = readText('M3-EXECUTION-REPORT.md');
  check('M3 report G3-T', executionReport.includes('G3-T'));
  check('M3 report G3-R not claimed', executionReport.includes('G3-R') && executionReport.includes('未宣称'));
  check('M3 report runtime_ready 0', executionReport.includes('runtime_ready') && executionReport.includes('0'));
  check('M3 report evidence map', executionReport.includes('pilots/report-m3.json'));
  check('M3 report limitations', executionReport.includes('不是真实 LLM'));
}
check('README mentions M3', readText('README.md').includes('M3'));
check('specs README mentions M3', readText('specs/README.md').includes('M3'));
check('master plan M3 result', readText('MASTER-UPGRADE-PLAN-v2.md').includes('M3'));
check('M3 validator exists', exists('tools/validate-m3.mjs'));

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------
const byCategory = {};
for (const item of checks) {
  const bucket = (byCategory[item.category] = byCategory[item.category] ?? { total: 0, passed: 0, failed: 0 });
  bucket.total += 1;
  if (item.ok) bucket.passed += 1;
  else bucket.failed += 1;
}
const passed = checks.filter((item) => item.ok).length;
const result = {
  ok: failures.length === 0,
  stage: 'M3',
  generated_at: new Date().toISOString(),
  checks: checks.length,
  passed,
  failed: failures.length,
  failures,
  by_category: byCategory,
  details: {
    report: {
      path: 'pilots/report-m3.json',
      sha256: sha256('pilots/report-m3.json'),
      technical_gate: report.summary?.technical_gate,
      G3_T: report.summary?.G3_T,
      G3_R: report.summary?.G3_R,
      runtime_ready: report.summary?.runtime_ready,
      self_checks_total: report.checks?.total,
      self_checks_failed: report.checks?.failed,
    },
    tasks: TASK_IDS.map((taskId) => ({
      task_id: taskId,
      nodes: graphCountFor(taskId),
      max_running: EXPECT[taskId].maxRunning,
      saved_pct: perTaskEfficiency[taskId]?.saved_pct,
      critical_file_misses: perTaskEfficiency[taskId]?.critical_file_misses,
      gate_applicable: gateReports[taskId].applicable.length,
      gate_failed: gateReports[taskId].failed.length,
    })),
    efficiency: {
      min_saved_pct: Math.min(...Object.values(perTaskEfficiency).map((item) => item.saved_pct)),
      max_saved_pct: Math.max(...Object.values(perTaskEfficiency).map((item) => item.saved_pct)),
      zero_misses: Object.values(perTaskEfficiency).every((item) => item.critical_file_misses === 0),
    },
    repairs: {
      injected: 10,
      repaired: 10,
      rate: 1,
    },
    routing: {
      cases: routingReport.cases.length,
      health_failure_threshold: routingReport.health_failure_threshold,
      critical_requires_approval: routingReport.critical_requires_approval,
    },
    dedupe: {
      duplicate_score: pair.score,
      duplicate_action: pair.action,
      independent_score: independent.score,
      independent_action: independent.action,
    },
    evaluator: {
      tasks: evaluatorTasks.length,
      all_passed: evaluatorReport.all_tasks_passed,
      calibration_score: evaluatorReport.calibration?.degraded_score,
      active_roles: evaluatorRoles.active_roles,
      inactive_roles: evaluatorRoles.inactive_roles,
    },
    roi: {
      records: roiRecords.length,
      ledger_sha256: roiReport.ledger?.sha256,
      estimated_tokens: roiSummary.estimated_tokens,
      actual_tokens: roiSummary.actual_tokens,
      all_keep: roiSummary.decisions.keep === roiRecords.length,
    },
    pressure: {
      rounds: pressure.rounds.length,
      dispatch_p95_ms: pressure.dispatch_p95_ms,
      peak_rss_mb: pressure.peak_rss_mb,
      hard_limit_exercised: pressure.hard_limit_exercised,
    },
    observability: {
      total: eventSummary.total,
      tasks: eventSummary.tasks,
      nodes: eventSummary.nodes,
      evidence: eventSummary.evidence,
      failures: eventSummary.failures,
    },
    preservation: {
      team_roles: roleIds.length,
      runtime_ready: registryEntries.filter((entry) => entry.runtime_ready).length,
      m1_validation: { checks: readJson('M1-VALIDATION.json').checks, failed: readJson('M1-VALIDATION.json').failed },
      m2_validation: { checks: readJson('M2-VALIDATION.json').checks, failed: readJson('M2-VALIDATION.json').failed },
    },
    artifacts: {
      state_root: 'state/m3',
      evidence_root: 'pilots/m3/evidence',
      context_index: 'specs/context-index.v1.json',
      roi_ledger: 'pilots/m3/roi/ledger.jsonl',
      evaluator_calibration: 'pilots/m3/evaluator/calibration.json',
    },
  },
  limitations: LIMITATIONS,
  at: new Date().toISOString(),
};
fs.writeFileSync(path.join(ROOT, 'M3-VALIDATION.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({
  ok: result.ok,
  checks: result.checks,
  passed: result.passed,
  failed: result.failed,
  failures: result.failures.slice(0, 20),
  by_category: result.by_category,
}, null, 2));
if (failures.length) process.exit(1);

function graphCountFor(taskId) {
  return graphs[taskId].nodes.length;
}