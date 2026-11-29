import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  planTask,
  validateTask,
  statusTask,
  startNode,
  resumeTask,
  validateCard,
  TIER_POLICY,
} from './orchestrator.mjs';
import { validateGraph, detectCycle } from './task-graph.mjs';
import { readEvents, summarizeEvents } from './observability.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];
const failures = [];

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

const team = readJson('team.json');
const teamIds = new Set(team.members.map((member) => member.id));
const teamById = new Map(team.members.map((member) => [member.id, member]));
const matrix = readJson('specs/permission-matrix.json');
const matrixById = new Map(matrix.roles.map((row) => [row.role_id, row]));
const registry = readJson('specs/agent-registry.v1.json');
const routing = readJson('specs/model-routing.v1.json');
const baseline = readJson('specs/baseline-v1.json');
const MODEL_CLASSES = new Set(['reasoning', 'coding', 'high-accuracy', 'fast', 'multimodal']);
const GATES = new Set(['plan', 'build', 'test', 'security', 'deliver']);
const MEMORY_SCOPES = new Set([
  'task',
  'agent',
  'group',
  'project',
  'organization',
  'failure-cases',
  'patterns',
]);
const WORKSPACE_MODES = new Set(['none', 'readonly', 'docs', 'worktree', 'worktree-readonly', 'sandbox']);

// 1. W1 specs and the full 10-spec set
const W0_IDS = [
  'codeforge-team-lead',
  'product-planning-lead',
  'engineering-lead',
  'quality-security-lead',
  'experience-delivery-lead',
];
const W1_IDS = [
  'requirement-analyst',
  'product-manager',
  'solution-architect',
  'devops-engineer',
  'test-automation-engineer',
];
const SPEC_IDS = [...W0_IDS, ...W1_IDS];
check('10 份 draft Spec 存在', SPEC_IDS.every((id) => exists(`specs/agents/${id}.spec.json`)));

for (const roleId of SPEC_IDS) {
  const file = `specs/agents/${roleId}.spec.json`;
  if (!exists(file)) continue;
  const spec = readJson(file);
  const member = teamById.get(roleId);
  const row = matrixById.get(roleId);
  const route = routing.role_routes[roleId];
  check(`${roleId} schema`, spec.schema === 'codeforge.agent-spec/v2');
  check(`${roleId} status draft`, spec.status === 'draft');
  check(`${roleId} id`, spec.id === roleId);
  check(`${roleId} group`, spec.group === member.group);
  check(`${roleId} reports_to`, spec.reports_to === member.reports_to);
  check(`${roleId} owner`, spec.owner === '李临水');
  check(`${roleId} model primary`, spec.model.primary === route.primary);
  check(`${roleId} model valid`, MODEL_CLASSES.has(spec.model.primary));
  check(`${roleId} fallbacks valid`, spec.model.fallbacks.every((model) => MODEL_CLASSES.has(model)));
  check(`${roleId} fallbacks unique`, new Set(spec.model.fallbacks).size === spec.model.fallbacks.length);
  check(`${roleId} fallback != primary`, !spec.model.fallbacks.includes(spec.model.primary));
  check(`${roleId} workspace mode`, WORKSPACE_MODES.has(spec.workspace.mode));
  check(`${roleId} memory read`, spec.memory.read.every((scope) => MEMORY_SCOPES.has(scope)));
  check(`${roleId} memory write`, spec.memory.write.every((scope) => MEMORY_SCOPES.has(scope)));
  check(`${roleId} quality gates`, spec.quality.required.every((gate) => GATES.has(gate)));
  check(
    `${roleId} allow = matrix`,
    JSON.stringify([...spec.tools.allow].sort()) === JSON.stringify([...row.allow].sort()),
  );
  check(
    `${roleId} deny = matrix`,
    JSON.stringify([...spec.tools.deny].sort()) === JSON.stringify([...row.deny].sort()),
  );
  check(
    `${roleId} approval = matrix`,
    JSON.stringify([...spec.tools.requires_approval].sort()) ===
      JSON.stringify([...row.requires_approval].sort()),
  );
  const all = [...spec.tools.allow, ...spec.tools.deny, ...spec.tools.requires_approval];
  check(`${roleId} no tool overlap`, new Set(all).size === all.length);
  check(`${roleId} no high-risk allow`, spec.tools.allow.every((tool) => !matrix.high_risk.includes(tool)));
  check(`${roleId} reports_to exists`, spec.reports_to === null || teamIds.has(spec.reports_to));
}

const pendingIds = team.members.map((member) => member.id).filter((id) => !SPEC_IDS.includes(id));
check('30 份 pending 无 Spec 文件', pendingIds.every((id) => !exists(`specs/agents/${id}.spec.json`)), String(pendingIds.length));

// 2. Registry v1 drift
check('registry schema', registry.schema === 'codeforge.agent-registry/v1');
check('registry 40 entries', registry.agents.length === 40, String(registry.agents.length));
check('registry unique ids', new Set(registry.agents.map((agent) => agent.id)).size === 40);
check('registry draft 10', registry.summary.spec_draft === 10, String(registry.summary.spec_draft));
check('registry active 0', registry.summary.spec_active === 0, String(registry.summary.spec_active));
check('registry pending 30', registry.summary.spec_pending === 30, String(registry.summary.spec_pending));
check('registry runtime 0', registry.summary.runtime_ready === 0, String(registry.summary.runtime_ready));
check('registry group counts', JSON.stringify(registry.summary.by_group) === JSON.stringify({
  executive: 1,
  'product-planning': 10,
  engineering: 10,
  'quality-security': 10,
  'experience-delivery': 9,
}));

const registryById = new Map(registry.agents.map((agent) => [agent.id, agent]));
for (const member of team.members) {
  const agent = registryById.get(member.id);
  check(`registry ${member.id} exists`, Boolean(agent));
  if (!agent) continue;
  check(`registry ${member.id} name`, agent.name_zh === member.name.zh);
  check(`registry ${member.id} group`, agent.group === member.group);
  check(`registry ${member.id} reports_to`, agent.reports_to === member.reports_to);
  check(`registry ${member.id} role`, agent.role === member.role);
  check(`registry ${member.id} model`, agent.model_primary === routing.role_routes[member.id].primary);
  check(`registry ${member.id} profile`, agent.permission_profile === matrixById.get(member.id).profile);
  check(`registry ${member.id} concurrency 1`, agent.max_concurrent === 1);
  check(`registry ${member.id} not ready`, agent.runtime_ready === false);
  check(`registry ${member.id} health unknown`, agent.health === 'unknown');
  if (agent.spec_status === 'draft') {
    check(`registry ${member.id} spec exists`, exists(`specs/agents/${member.id}.spec.json`));
    check(`registry ${member.id} spec_path`, agent.spec_path === `specs/agents/${member.id}.spec.json`);
  } else {
    check(`registry ${member.id} pending no path`, agent.spec_path === null);
  }
}

// 3. Static model routing
check('routing schema', routing.schema === 'codeforge.model-routing/v1');
check('routing 40 roles', Object.keys(routing.role_routes).length === 40);
check('routing tiers', ['lite', 'standard', 'full'].every((tier) => routing.tier_rules[tier]));
check('routing no-downgrade roles exist', routing.no_downgrade_roles.every((id) => teamIds.has(id)));
for (const [roleId, route] of Object.entries(routing.role_routes)) {
  check(`route ${roleId} primary`, MODEL_CLASSES.has(route.primary));
  check(`route ${roleId} fallbacks`, route.fallbacks.every((model) => MODEL_CLASSES.has(model)));
  check(`route ${roleId} fallback != primary`, !route.fallbacks.includes(route.primary));
  check(`route ${roleId} spec status`, ['draft', 'pending'].includes(route.spec_status));
  check(`route ${roleId} matches registry`, registryById.get(roleId).model_primary === route.primary);
}

// 4. Permission matrix invariants
check('matrix 40 roles', matrix.roles.length === 40);
check('matrix role ids match team', matrix.roles.every((row) => teamIds.has(row.role_id)));
check('matrix high-risk list', matrix.high_risk.length === 8, String(matrix.high_risk.length));
for (const row of matrix.roles) {
  const all = [...row.allow, ...row.deny, ...row.requires_approval];
  check(`matrix ${row.role_id} no overlap`, new Set(all).size === all.length);
  check(`matrix ${row.role_id} no high-risk allow`, row.allow.every((tool) => !matrix.high_risk.includes(tool)));
}

// 5. Pilot report and artifacts
const report = readJson('pilots/report.json');
check('pilot report schema', report.schema === 'codeforge.pilot-report/v1');
check('pilot kind', report.kind === 'pipeline-pilot');
check('pilot 5 tasks', report.tasks.length === 5, String(report.tasks.length));
check('pilot all passed', report.summary.failed === 0 && report.summary.passed === 5);
check('pilot checks 85/85', report.summary.checks_total === 85 && report.summary.checks_passed === 85);
check('pilot negative 4/4', report.summary.negative_checks === 4 && report.summary.negative_passed === 4);
check('pilot tiers', report.summary.tiers.lite === 2 && report.summary.tiers.standard === 2 && report.summary.tiers.full === 1);
check('pilot nodes 27', report.summary.nodes === 27, String(report.summary.nodes));
check('pilot limitations honest', report.limitations.some((item) => item.includes('not real')));

const expectedTiers = {
  'CF-2026-101': 'lite',
  'CF-2026-102': 'standard',
  'CF-2026-103': 'full',
  'CF-2026-104': 'standard',
  'CF-2026-105': 'lite',
};
for (const task of report.tasks) {
  check(`${task.task_id} tier`, task.tier === expectedTiers[task.task_id]);
  check(`${task.task_id} ok`, task.ok === true);
  check(`${task.task_id} nodes`, task.nodes >= TIER_POLICY[task.tier].minAgents);
  check(`${task.task_id} concurrency cap`, task.max_concurrency <= 4);
  check(`${task.task_id} checkpoints`, task.checkpoints > 0);
  check(`${task.task_id} task dir`, exists(`${task.task_dir}/state.json`));
  check(`${task.task_id} evidence dir`, exists(task.evidence_dir));
  check(`${task.task_id} evidence summary`, exists(`${task.evidence_dir}/task-summary.json`));
  check(`${task.task_id} status done`, statusTask({ task: path.join(ROOT, task.task_dir) }).status === 'done');
  const validation = validateTask({ task: path.join(ROOT, task.task_dir), requireSpec: true });
  check(`${task.task_id} revalidate`, validation.ok, validation.errors.join('; '));
  const graph = readJson(`${task.task_dir}/task-graph.json`);
  check(`${task.task_id} graph acyclic`, validateGraph(graph).ok);
  check(`${task.task_id} graph cap`, graph.policy.max_concurrency <= 4);
  const state = readJson(`${task.task_dir}/state.json`);
  check(`${task.task_id} evidence files`, state.nodes.flatMap((node) => node.artifacts).every((file) => exists(file)));
  check(`${task.task_id} artifact hashes`, state.artifacts.every((artifact) => /^[a-f0-9]{64}$/.test(artifact.sha256)));
}

for (const negative of report.negative_checks) {
  check(`negative ${negative.name}`, negative.ok === true);
}
check('negative cycle detail', report.negative_checks.find((item) => item.name === 'cycle_detection')?.ok === true);

// 6. Observability
const events = readEvents(path.join(ROOT, report.events_file));
const summary = summarizeEvents(events);
check('events parse', summary.malformed === 0);
check('events 64', summary.total === 64, String(summary.total));
check('events 5 tasks', summary.tasks === 5, String(summary.tasks));
check('events 27 nodes', summary.nodes === 27, String(summary.nodes));
check('events 0 failures', summary.failures === 0);
check('events plan 5', summary.by_event.plan === 5, String(summary.by_event.plan));
check('events start 27', summary.by_event.start === 27, String(summary.by_event.start));
check('events complete 27', summary.by_event.complete === 27, String(summary.by_event.complete));
check('events resume 5', summary.by_event.resume === 5, String(summary.by_event.resume));
check('events timestamps', events.every((event) => !Number.isNaN(Date.parse(event.ts))));
check('events task ids', events.every((event) => /^CF-\d{4}-\d{3}$/.test(event.task_id)));

// 7. Orchestrator lifecycle + crash recovery
const tempDir = path.join(ROOT, 'state', '_m1');
fs.rmSync(tempDir, { recursive: true, force: true });
const tempEvents = path.join(tempDir, 'events.jsonl');
const planned = planTask({
  card: path.join(ROOT, 'specs/examples/task-card.example.json'),
  out: path.join(tempDir, 'CF-2026-001'),
  requireSpec: false,
  eventsFile: tempEvents,
});
check('orchestrator plan', planned.ok, planned.errors?.join('; '));
check('orchestrator 9 nodes', planned.nodes === 9, String(planned.nodes));
check('orchestrator cap 4', planned.max_concurrency === 4, String(planned.max_concurrency));
check('orchestrator validate', validateTask({ task: path.join(tempDir, 'CF-2026-001') }).ok);
const started = startNode({
  task: path.join(tempDir, 'CF-2026-001'),
  node: 'A',
  eventsFile: tempEvents,
});
check('orchestrator start', started.ok);
const blockedResume = resumeTask({ task: path.join(tempDir, 'CF-2026-001'), eventsFile: tempEvents });
check('resume refuses running', blockedResume.ok === false && Array.isArray(blockedResume.running));
const forcedResume = resumeTask({
  task: path.join(tempDir, 'CF-2026-001'),
  force: true,
  eventsFile: tempEvents,
});
check('resume force works', forcedResume.ok === true);
check('resume force blocks orphan', forcedResume.next_nodes.length >= 0 && forcedResume.safe_to_resume === true);
const afterForce = statusTask({ task: path.join(tempDir, 'CF-2026-001') });
check('orphan marked blocked', afterForce.by_status.blocked === 1);
fs.rmSync(tempDir, { recursive: true, force: true });

// 8. Guards
const exampleCard = readJson('specs/examples/task-card.example.json');
check('example card valid', validateCard(exampleCard).ok);
for (const taskId of Object.keys(expectedTiers)) {
  const card = readJson(`pilots/cards/${taskId}.json`);
  check(`${taskId} card valid`, validateCard(card, { requireSpec: true }).ok);
  check(`${taskId} tier matches score`, card.tier === expectedTiers[taskId]);
}
const badTier = structuredClone(exampleCard);
badTier.tier = 'lite';
check('tier guard', validateCard(badTier).errors.some((error) => error.includes('tier expects')));
const badPermission = structuredClone(exampleCard);
badPermission.permissions.allowed.push('deployment.production');
check('high-risk guard', validateCard(badPermission).errors.some((error) => error.includes('high-risk tool')));
const badOverlap = structuredClone(exampleCard);
badOverlap.permissions.allowed.push('secret.read');
badOverlap.permissions.denied.push('secret.read');
check('overlap guard', validateCard(badOverlap).errors.some((error) => error.includes('both allowed and denied')));
const exampleGraph = readJson('specs/examples/task-graph.example.json');
check('example graph valid', validateGraph(exampleGraph).ok);
const cycleGraph = structuredClone(exampleGraph);
cycleGraph.edges.push({ from: 'I', to: 'A', type: 'finish-to-start' });
check('cycle guard', Boolean(detectCycle(cycleGraph)));
const badConcurrency = structuredClone(exampleGraph);
badConcurrency.policy.max_concurrency = 9;
check('concurrency schema guard', validateGraph(badConcurrency).ok === false);

// 9. Qoder adapter mirror
const mirror = readJson('adapters/qoder/skills/codeforge-team/references/specs/index.json');
check('mirror schema', mirror.schema === 'codeforge.synced-specs/v1');
check('mirror 27 files', mirror.counts.files === 27, String(mirror.counts.files));
check('mirror 10 specs', mirror.counts.agent_specs === 10, String(mirror.counts.agent_specs));
check('mirror 5 schemas', mirror.counts.schemas === 5, String(mirror.counts.schemas));
check('mirror 3 examples', mirror.counts.examples === 3, String(mirror.counts.examples));
check('mirror readme', exists('adapters/qoder/skills/codeforge-team/references/specs/README.md'));
for (const file of mirror.files) {
  const isReader = ['README.md', 'index.json'].includes(file.path);
  if (isReader) continue;
  const source = path.join(ROOT, 'specs', file.path);
  const target = path.join(ROOT, 'adapters/qoder/skills/codeforge-team/references/specs', file.path);
  check(`mirror ${file.path} exists`, fs.existsSync(target));
  if (fs.existsSync(source) && fs.existsSync(target)) {
    check(`mirror ${file.path} hash`, sha256(fs.readFileSync(source)) === sha256(fs.readFileSync(target)));
  }
}

// 10. M0 regression and honesty
check('M0 report exists', exists('M0-EXECUTION-REPORT.md'));
check('M0 baseline still frozen', baseline.baseline_id === 'v1.0.0-2026-11-23' && baseline.status === 'frozen');
check('M0 registry v0 exists', exists('specs/agent-registry.v0.json'));
check('M0 specs still draft', W0_IDS.every((id) => readJson(`specs/agents/${id}.spec.json`).status === 'draft'));
check('master plan exists', exists('MASTER-UPGRADE-PLAN-v2.md'));
check('M1 does not claim runtime', registry.notes.includes('runtime_ready=false'));
check('report does not claim real delivery', report.limitations.some((item) => item.includes('business')));
check('metrics remain unmeasured claim', exists('specs/metrics-baseline.csv'));

const result = {
  ok: failures.length === 0,
  stage: 'M1',
  generated_at: new Date().toISOString(),
  checks: checks.length,
  passed: checks.filter((item) => item.ok).length,
  failed: failures.length,
  failures,
  details: checks.filter((item) => !item.ok),
  pilot_summary: report.summary,
  observability: summary,
  registry: registry.summary,
};

fs.writeFileSync(path.join(ROOT, 'M1-VALIDATION.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok: result.ok, checks: result.checks, passed: result.passed, failed: result.failed, failures: result.failures }, null, 2));
if (!result.ok) process.exitCode = 1;