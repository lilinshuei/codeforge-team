import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  planTask,
  startNode,
  completeNode,
  failNode,
  resumeTask,
  statusTask,
  validateTask,
  validateCard,
  TIER_POLICY,
} from './orchestrator.mjs';
import { topoSort, detectCycle } from './task-graph.mjs';
import { readEvents, summarizeEvents } from './observability.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CARDS_DIR = path.join(ROOT, 'pilots', 'cards');
const EVIDENCE_DIR = path.join(ROOT, 'pilots', 'evidence');
const RUN_DIR = path.join(ROOT, 'state', 'pilots');
const EVENTS_FILE = path.join(RUN_DIR, 'events.jsonl');
const REPORT_FILE = path.join(ROOT, 'pilots', 'report.json');
const PILOT_IDS = ['CF-2026-101', 'CF-2026-102', 'CF-2026-103', 'CF-2026-104', 'CF-2026-105'];
const PILOT_TASK_IDS = new Set(PILOT_IDS);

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

function relative(file) {
  return path.relative(ROOT, file).replaceAll('\\', '/');
}

function specFor(roleId) {
  const file = path.join(ROOT, 'specs', 'agents', `${roleId}.spec.json`);
  return fs.existsSync(file) ? readJson(file) : null;
}

function matrixById() {
  const matrix = readJson(path.join(ROOT, 'specs', 'permission-matrix.json'));
  return new Map(matrix.roles.map((row) => [row.role_id, row]));
}

function resetGeneratedDirs() {
  fs.rmSync(RUN_DIR, { recursive: true, force: true });
  fs.rmSync(EVIDENCE_DIR, { recursive: true, force: true });
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.mkdirSync(RUN_DIR, { recursive: true });
}

function runNegativeChecks() {
  const checks = [];

  const graph103 = readJson(path.join(ROOT, 'state', 'pilots', 'CF-2026-103', 'task-graph.json'));
  const cyclic = structuredClone(graph103);
  cyclic.edges.push({ from: cyclic.nodes.at(-1).id, to: cyclic.nodes[0].id, type: 'finish-to-start' });
  const cycle = detectCycle(cyclic);
  checks.push({
    name: 'cycle_detection',
    ok: Boolean(cycle),
    detail: cycle ? `detected ${cycle.join(' -> ')}` : 'cycle not detected',
  });

  const card101 = readJson(path.join(CARDS_DIR, 'CF-2026-101.json'));
  const badTier = structuredClone(card101);
  badTier.tier = 'full';
  const tierResult = validateCard(badTier);
  checks.push({
    name: 'tier_count_guard',
    ok: tierResult.errors.some((error) => error.includes('tier expects')),
    detail: tierResult.errors.find((error) => error.includes('tier expects')) ?? 'tier mismatch accepted',
  });

  const highRisk = structuredClone(card101);
  highRisk.permissions.allowed.push('deployment.production');
  const highRiskResult = validateCard(highRisk);
  checks.push({
    name: 'high_risk_direct_allow_guard',
    ok: highRiskResult.errors.some((error) => error.includes('high-risk tool')),
    detail:
      highRiskResult.errors.find((error) => error.includes('high-risk tool')) ?? 'high-risk tool accepted',
  });

  const overlap = structuredClone(card101);
  overlap.permissions.allowed.push('secret.read');
  overlap.permissions.denied.push('secret.read');
  const overlapResult = validateCard(overlap);
  checks.push({
    name: 'permission_overlap_guard',
    ok: overlapResult.errors.some((error) => error.includes('both allowed and denied')),
    detail:
      overlapResult.errors.find((error) => error.includes('both allowed and denied')) ??
      'permission overlap accepted',
  });

  return checks;
}

function runTask(cardFile, matrix) {
  const card = readJson(cardFile);
  const taskId = card.task_id;
  const taskDir = path.join(RUN_DIR, taskId);
  const evidenceRoot = path.join(EVIDENCE_DIR, taskId);
  fs.mkdirSync(evidenceRoot, { recursive: true });

  const plan = planTask({
    card: cardFile,
    out: taskDir,
    requireSpec: true,
    eventsFile: EVENTS_FILE,
  });
  if (!plan.ok) {
    return { task_id: taskId, tier: card.tier, title: card.title, ok: false, plan, checks: {} };
  }

  let graph = readJson(path.join(taskDir, 'task-graph.json'));
  let state = readJson(path.join(taskDir, 'state.json'));
  const order = topoSort(graph);
  const nodeResults = [];

  for (const nodeId of order) {
    const node = graph.nodes.find((item) => item.id === nodeId);
    const current = state.nodes.find((item) => item.node_id === nodeId);
    const depsDone = node.depends_on.every(
      (dep) => state.nodes.find((item) => item.node_id === dep)?.status === 'done',
    );
    const spec = specFor(node.owner_role);
    const row = matrix.get(node.owner_role);
    const checks = [
      { name: 'dependencies_done', ok: depsDone, detail: node.depends_on },
      { name: 'spec_draft', ok: Boolean(spec) && ['draft', 'active'].includes(spec?.status), detail: spec?.status ?? 'missing' },
      { name: 'permission_profile', ok: Boolean(row), detail: row?.profile ?? 'missing' },
      {
        name: 'gates_declared_in_card',
        ok: node.gates.every((gate) => card.gates.includes(gate)),
        detail: node.gates,
      },
      { name: 'outputs_declared', ok: node.outputs.length > 0, detail: node.outputs },
    ];
    const evidence = {
      schema: 'codeforge.pipeline-evidence/v1',
      synthetic: true,
      disclaimer:
        'M1 pipeline pilot evidence only. It verifies orchestration, permissions and state transitions; it is not a real agent or business deliverable.',
      task_id: taskId,
      node_id: nodeId,
      role_id: node.owner_role,
      stage: node.stage,
      tier: card.tier,
      checks,
      current_status: current?.status ?? 'missing',
      generated_at: new Date().toISOString(),
    };
    const evidenceFile = path.join(evidenceRoot, `${nodeId}.json`);
    writeJson(evidenceFile, evidence);

    if (checks.some((check) => !check.ok)) {
      failNode({
        task: taskDir,
        node: nodeId,
        error: `pipeline evidence failed: ${checks.filter((check) => !check.ok).map((check) => check.name).join(', ')}`,
        eventsFile: EVENTS_FILE,
      });
      nodeResults.push({ node_id: nodeId, role_id: node.owner_role, ok: false, checks });
      break;
    }

    const start = startNode({ task: taskDir, node: nodeId, eventsFile: EVENTS_FILE });
    const complete = completeNode({
      task: taskDir,
      node: nodeId,
      evidence: [relative(evidenceFile)],
      eventsFile: EVENTS_FILE,
    });
    nodeResults.push({
      node_id: nodeId,
      role_id: node.owner_role,
      stage: node.stage,
      start_ok: start.ok,
      complete_ok: complete.ok,
      checks,
    });
    graph = readJson(path.join(taskDir, 'task-graph.json'));
    state = readJson(path.join(taskDir, 'state.json'));
  }

  const resume = resumeTask({ task: taskDir, eventsFile: EVENTS_FILE });
  const status = statusTask({ task: taskDir });
  const validation = validateTask({ task: taskDir, requireSpec: true });
  state = readJson(path.join(taskDir, 'state.json'));
  graph = readJson(path.join(taskDir, 'task-graph.json'));
  const routing = readJson(path.join(taskDir, 'routing.json'));
  const events = readEvents(EVENTS_FILE).filter((event) => event.task_id === taskId);
  const eventCounts = {};
  for (const event of events) eventCounts[event.event] = (eventCounts[event.event] ?? 0) + 1;

  const evidenceFiles = state.nodes.flatMap((node) => node.artifacts ?? []);
  const evidenceExist = evidenceFiles.every((file) => fs.existsSync(path.resolve(ROOT, file)));
  const hashesValid = state.artifacts.every((artifact) => /^[a-f0-9]{64}$/.test(artifact.sha256));

  const checks = {
    plan_ok: plan.ok,
    validation_ok: validation.ok,
    task_done: status.status === 'done',
    all_nodes_done: status.by_status.done === status.nodes,
    node_count_matches: graph.nodes.length === card.routing.agents.length,
    routing_complete: routing.routes.length === graph.nodes.length,
    tier_count: (() => {
      const policy = TIER_POLICY[card.tier];
      return card.routing.agents.length >= policy.minAgents && card.routing.agents.length <= policy.maxAgents;
    })(),
    concurrency_cap: graph.policy.max_concurrency <= 4,
    checkpoints_created: state.checkpoints.length > 0,
    evidence_exist: evidenceExist,
    evidence_hashes: hashesValid,
    events_plan: eventCounts.plan === 1,
    events_start: eventCounts.start === graph.nodes.length,
    events_complete: eventCounts.complete === graph.nodes.length,
    events_resume: (eventCounts.resume ?? 0) >= 1,
    no_fail_events: (eventCounts.fail ?? 0) === 0,
    node_checks_passed: nodeResults.every((node) => !node.checks || node.checks.every((check) => check.ok)),
  };

  const summaryFile = path.join(evidenceRoot, 'task-summary.json');
  writeJson(summaryFile, {
    schema: 'codeforge.pipeline-task-summary/v1',
    synthetic: true,
    task_id: taskId,
    tier: card.tier,
    plan,
    status,
    validation,
    checks,
    event_counts: eventCounts,
    nodes: nodeResults,
    generated_at: new Date().toISOString(),
  });

  return {
    task_id: taskId,
    tier: card.tier,
    title: card.title,
    ok: Object.values(checks).every(Boolean),
    agents: card.routing.agents,
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    stages: [...new Set(graph.nodes.map((node) => node.stage))],
    max_concurrency: graph.policy.max_concurrency,
    task_dir: relative(taskDir),
    evidence_dir: relative(evidenceRoot),
    checks,
    node_results: nodeResults,
    events: eventCounts,
    checkpoints: state.checkpoints.length,
    artifacts: state.artifacts.length,
  };
}

function main() {
  resetGeneratedDirs();
  const matrix = matrixById();
  const tasks = PILOT_IDS.map((taskId) => {
    const cardFile = path.join(CARDS_DIR, `${taskId}.json`);
    if (!fs.existsSync(cardFile)) throw new Error(`missing pilot card: ${cardFile}`);
    return runTask(cardFile, matrix);
  });

  const negativeChecks = runNegativeChecks();
  const allEvents = readEvents(EVENTS_FILE).filter((event) => PILOT_TASK_IDS.has(event.task_id));
  const checksTotal = tasks.reduce((sum, task) => sum + Object.keys(task.checks).length, 0);
  const checksPassed = tasks.reduce(
    (sum, task) => sum + Object.values(task.checks).filter(Boolean).length,
    0,
  );
  const report = {
    schema: 'codeforge.pilot-report/v1',
    version: '1.0.0',
    kind: 'pipeline-pilot',
    generated_at: new Date().toISOString(),
    limitations: [
      'These are orchestration pipeline pilots, not real LLM multi-agent or business deliveries.',
      'Evidence files are synthetic fixtures that verify state, permissions, routing and gates.',
      'Token usage, cost, latency and business quality remain unmeasured in M1.',
      'No production deployment, worktree isolation, sandbox enforcement or scheduler concurrency was exercised.',
    ],
    tasks,
    negative_checks: negativeChecks,
    summary: {
      tasks: tasks.length,
      passed: tasks.filter((task) => task.ok).length,
      failed: tasks.filter((task) => !task.ok).length,
      checks_total: checksTotal,
      checks_passed: checksPassed,
      negative_checks: negativeChecks.length,
      negative_passed: negativeChecks.filter((check) => check.ok).length,
      tiers: tasks.reduce((acc, task) => {
        acc[task.tier] = (acc[task.tier] ?? 0) + 1;
        return acc;
      }, {}),
      nodes: tasks.reduce((sum, task) => sum + task.nodes, 0),
    },
    observability: summarizeEvents(allEvents),
    events_file: relative(EVENTS_FILE),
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