import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateCard } from './orchestrator.mjs';
import { validateHandoff } from './handoff.mjs';
import { verifyNodeCheckpoints } from './checkpoint.mjs';
import { workspaceSummary } from './worktree.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'quality-gate-policy.v1.json');
const HIGH_RISK = new Set([
  'deployment.production',
  'secret.read',
  'database.migration',
  'payment.execute',
  'infra.provision',
  'data.export',
  'production.config',
  'domain.transfer',
]);
const SECRET_PATTERNS = [
  /password\s*[:=]\s*\S+/i,
  /api[_-]?key\s*[:=]\s*\S+/i,
  /token\s*[:=]\s*[A-Za-z0-9._-]{12,}/i,
  /sk-[A-Za-z0-9]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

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

function nowIso() {
  return new Date().toISOString();
}

function resolveTaskDir(input) {
  return path.isAbsolute(input) ? input : path.resolve(ROOT, input);
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function unique(list) {
  return [...new Set(list)];
}

export function loadQualityGatePolicy(file = POLICY_FILE) {
  return readJson(file);
}

export function scanTextForSecrets(text) {
  const hits = [];
  for (const pattern of SECRET_PATTERNS) {
    const match = String(text).match(pattern);
    if (match) hits.push({ pattern: pattern.source, sample: match[0].slice(0, 24) });
  }
  return hits;
}

function scanFile(file) {
  try {
    const buffer = fs.readFileSync(file);
    if (buffer.includes(0)) return [];
    return scanTextForSecrets(buffer.toString('utf8'));
  } catch {
    return [];
  }
}

function evidenceEntry(taskDir, filePath) {
  const absolute = path.isAbsolute(filePath) ? filePath : path.resolve(taskDir, filePath);
  return {
    path: path.isAbsolute(filePath) ? path.relative(ROOT, filePath).replaceAll('\\', '/') : filePath,
    absolute: path.relative(ROOT, absolute).replaceAll('\\', '/'),
    exists: fs.existsSync(absolute),
    sha256: fs.existsSync(absolute) ? sha256File(absolute) : null,
  };
}

function check(id, passed, detail, extra = {}) {
  return { id, passed: Boolean(passed), detail, ...extra };
}

function gateResult(gate, enabled, applicable, checks, evidence, reason) {
  const failed = checks.filter((item) => !item.passed);
  let status;
  if (!enabled) status = 'disabled';
  else if (!applicable) status = 'not_applicable';
  else status = failed.length === 0 ? 'pass' : gate.failure_action === 'block' ? 'blocked' : 'fail';
  return {
    schema: 'codeforge.gate-result/v1',
    gate_id: gate.id,
    label: gate.label,
    enabled,
    applicable,
    status,
    checks,
    evidence,
    failed_checks: failed.map((item) => item.id),
    reason: reason ?? (status === 'pass' ? 'all checks passed' : failed.map((item) => item.detail).join('; ') || status),
    failure_action: gate.failure_action,
    at: nowIso(),
  };
}

function planGate(gate, context) {
  const errors = validateCard(context.card).errors;
  const graphIds = context.graph.nodes.map((node) => node.id).sort();
  const routeIds = (context.routing.routes ?? []).map((route) => route.node_id).sort();
  const acceptance = context.card.acceptance ?? context.card.scope?.acceptance ?? [];
  const approvalOk = !context.card.approval?.required || context.card.approval?.status === 'approved';
  const evidence = ['card.json', 'task-graph.json', 'routing.json'].map((file) =>
    evidenceEntry(context.taskDir, file),
  );
  const checks = [
    check('card_valid', errors.length === 0, errors.join('; ') || 'task card valid'),
    check('graph_task_match', context.graph.task_id === context.card.task_id, 'graph and card task ids match'),
    check('routing_complete', JSON.stringify(graphIds) === JSON.stringify(routeIds), 'routing covers every graph node'),
    check(
      'acceptance_nonempty',
      Array.isArray(acceptance) ? acceptance.length > 0 : typeof acceptance === 'string' && acceptance.length > 0,
      'acceptance criteria present',
    ),
    check('approval_satisfied', approvalOk, 'approval state permits planning'),
    check('evidence_readable', evidence.every((item) => item.exists), 'required planning evidence readable'),
  ];
  return { applicable: true, checks, evidence };
}

function buildGate(gate, context) {
  const buildNodes = context.graph.nodes.filter((node) => node.stage === 'build');
  if (!buildNodes.length) {
    return {
      applicable: false,
      checks: [check('build_nodes_present', false, 'no build nodes in this task graph')],
      evidence: [],
      reason: 'not applicable: graph has no build stage',
    };
  }
  const stateById = new Map(context.state.nodes.map((node) => [node.node_id, node]));
  const evidence = [];
  const checks = [];
  let allDone = true;
  let allWorkspace = true;
  let allChanged = true;
  let allEvidence = true;
  for (const node of buildNodes) {
    const stateNode = stateById.get(node.id);
    allDone = allDone && stateNode?.status === 'done';
    const workspace = stateNode?.workspace ? path.resolve(ROOT, stateNode.workspace) : null;
    const workspaceOk = Boolean(
      workspace &&
        fs.existsSync(workspace) &&
        inside(path.join(ROOT, 'state', 'm3', 'workspaces'), workspace),
    );
    allWorkspace = allWorkspace && workspaceOk;
    let changed = 0;
    if (workspaceOk) {
      const summary = workspaceSummary(workspace);
      changed = summary.added + summary.modified + summary.deleted;
      evidence.push({ node_id: node.id, workspace: stateNode.workspace, changed, exists: true });
    }
    allChanged = allChanged && workspaceOk && changed > 0;
    const nodeEvidence = stateNode?.artifacts ?? [];
    const readable = nodeEvidence.length > 0 && nodeEvidence.every((item) => fs.existsSync(path.resolve(ROOT, item)));
    allEvidence = allEvidence && readable;
    evidence.push(...nodeEvidence.map((item) => evidenceEntry(context.taskDir, path.resolve(ROOT, item))));
  }
  checks.push(check('build_nodes_done', allDone, `${buildNodes.length} build node(s) done`));
  checks.push(check('workspace_isolated', allWorkspace, 'every build node has an M3 workspace'));
  checks.push(check('workspace_changed', allChanged, 'every build workspace has a non-empty diff'));
  checks.push(check('evidence_readable', allEvidence, 'every build node has readable evidence'));
  return { applicable: true, checks, evidence };
}

function testGate(gate, context) {
  const gateNodes = context.graph.nodes.filter((node) => node.stage === 'gate');
  if (!gateNodes.length) {
    return {
      applicable: false,
      checks: [check('gate_nodes_present', false, 'no gate-stage nodes in this task graph')],
      evidence: [],
      reason: 'not applicable: graph has no gate stage',
    };
  }
  const stateById = new Map(context.state.nodes.map((node) => [node.node_id, node]));
  const resultPath = path.join(context.taskDir, 'quality', 'test-result.json');
  const result = fs.existsSync(resultPath) ? readJson(resultPath) : null;
  const gateNodesDone = gateNodes.every((node) => stateById.get(node.id)?.status === 'done');
  const evidence = [
    evidenceEntry(context.taskDir, 'quality/test-result.json'),
    ...gateNodes.flatMap((node) => (stateById.get(node.id)?.artifacts ?? []).map((item) => evidenceEntry(context.taskDir, path.resolve(ROOT, item)))),
  ];
  const checks = [
    check('sandbox_runner', Boolean(result && result.runner === 'sandbox'), 'test executed by sandbox runner'),
    check('test_ok', Boolean(result && result.ok === true), 'test result ok=true'),
    check('gate_nodes_done', gateNodesDone, `${gateNodes.length} gate node(s) done`),
    check('synthetic_marked', Boolean(result && typeof result.synthetic === 'boolean'), 'test result declares synthetic or real source'),
  ];
  return { applicable: true, checks, evidence };
}

function securityGate(gate, context) {
  const perms = context.card.permissions ?? {};
  const allowedHighRisk = (perms.allowed ?? []).filter((tool) => HIGH_RISK.has(tool));
  const overlap = (perms.denied ?? []).filter((tool) => (perms.requires_approval ?? []).includes(tool));
  const evidenceFiles = unique([
    ...(context.evidenceFiles ?? []),
    ...context.state.nodes.flatMap((node) => node.artifacts ?? []),
    'card.json',
    'routing.json',
  ]);
  const scanned = [];
  const hits = [];
  for (const file of evidenceFiles) {
    const absolute = path.isAbsolute(file) ? file : path.resolve(ROOT, file);
    if (!fs.existsSync(absolute) || fs.statSync(absolute).isDirectory()) continue;
    const found = scanFile(absolute);
    scanned.push(evidenceEntry(context.taskDir, file));
    if (found.length) hits.push({ file: path.relative(ROOT, absolute).replaceAll('\\', '/'), hits: found });
  }
  const approvalOk =
    !context.card.approval?.required || ['approved', 'not_required'].includes(context.card.approval?.status);
  const checks = [
    check('no_direct_high_risk', allowedHighRisk.length === 0, allowedHighRisk.join(', ') || 'no high-risk tool directly allowed'),
    check('permission_overlap', overlap.length === 0, overlap.join(', ') || 'denied and requires_approval do not overlap'),
    check('secret_scan', hits.length === 0, hits.map((item) => item.file).join(', ') || 'evidence files contain no secret-like content'),
    check('approval_marker', approvalOk, 'approval status recorded for high-risk work'),
  ];
  return { applicable: true, checks, evidence: scanned, secret_hits: hits };
}

function deliverGate(gate, context) {
  const allDone = context.state.nodes.every((node) => node.status === 'done');
  const failed = context.state.nodes.filter((node) => ['failed', 'blocked', 'cancelled'].includes(node.status));
  const doneNodes = context.state.nodes.filter((node) => node.status === 'done');
  const handoffs = doneNodes.map((node) => ({ node_id: node.node_id, handoff: node.handoff ?? null }));
  const invalidHandoffs = handoffs.filter((item) => !validateHandoff(item.handoff).ok);
  const checkpointCheck = verifyNodeCheckpoints(context.taskDir);
  const approvalOk = !context.card.approval?.required || context.card.approval?.status === 'approved';
  const deliverNodes = context.graph.nodes.filter((node) => node.stage === 'deliver');
  const deliverEvidenceOk = deliverNodes.every((node) => {
    const stateNode = context.state.nodes.find((item) => item.node_id === node.id);
    return stateNode?.status === 'done' && (stateNode.artifacts ?? []).length > 0;
  });
  const evidence = [
    evidenceEntry(context.taskDir, 'state.json'),
    ...doneNodes.flatMap((node) => (node.checkpoint_path ? [evidenceEntry(context.taskDir, path.resolve(ROOT, node.checkpoint_path))] : [])),
    ...deliverNodes.flatMap((node) => {
      const stateNode = context.state.nodes.find((item) => item.node_id === node.id);
      return (stateNode?.artifacts ?? []).map((item) => evidenceEntry(context.taskDir, path.resolve(ROOT, item)));
    }),
  ];
  const checks = [
    check('all_nodes_done', allDone, `${doneNodes.length}/${context.state.nodes.length} nodes done`),
    check('checkpoints_verified', checkpointCheck.ok, `${checkpointCheck.checks.filter((item) => item.checkpoint && item.hashes).length}/${checkpointCheck.done_nodes} checkpoints valid`),
    check('handoff_complete', invalidHandoffs.length === 0, invalidHandoffs.map((item) => item.node_id).join(', ') || 'all done nodes have valid handoffs'),
    check('approval_passed', approvalOk, 'delivery approval recorded'),
    check('no_failed_nodes', failed.length === 0, failed.map((item) => item.node_id).join(', ') || 'no failed or missing nodes'),
    check('deliver_evidence', deliverEvidenceOk, 'deliver nodes have evidence'),
  ];
  return { applicable: true, checks, evidence };
}

const GATE_RUNNERS = {
  plan: planGate,
  build: buildGate,
  test: testGate,
  security: securityGate,
  deliver: deliverGate,
};

export function runGate(gateId, context, policy = loadQualityGatePolicy()) {
  const gate = policy.gates.find((item) => item.id === gateId);
  if (!gate) return { ok: false, error: `unknown gate: ${gateId}` };
  const enabled = (context.card.gates ?? []).includes(gateId);
  if (!enabled) {
    return {
      ok: true,
      result: gateResult(gate, false, false, [], [], 'gate not enabled by task card'),
    };
  }
  const runner = GATE_RUNNERS[gateId];
  const outcome = runner(gate, context);
  const result = gateResult(gate, true, outcome.applicable, outcome.checks, outcome.evidence, outcome.reason);
  if (outcome.secret_hits) result.secret_hits = outcome.secret_hits;
  const failed = result.status === 'fail' || result.status === 'blocked';
  return {
    ok: !failed,
    result,
    repairable:
      failed &&
      policy.auto_repair.enabled &&
      policy.auto_repair.repairable_gates.includes(gateId) &&
      !policy.auto_repair.never_auto_repair.includes(gateId),
  };
}

export function loadTaskContext(taskDirInput, extra = {}) {
  const taskDir = resolveTaskDir(taskDirInput);
  return {
    taskDir,
    card: readJson(path.join(taskDir, 'card.json')),
    graph: readJson(path.join(taskDir, 'task-graph.json')),
    state: readJson(path.join(taskDir, 'state.json')),
    routing: readJson(path.join(taskDir, 'routing.json')),
    ...extra,
  };
}

export function runGates(taskDirInput, extra = {}, policy = loadQualityGatePolicy()) {
  const context = loadTaskContext(taskDirInput, extra);
  const results = policy.gates.map((gate) => runGate(gate.id, context, policy));
  const enabled = results.filter((item) => item.result.enabled);
  const applicable = enabled.filter((item) => item.result.applicable);
  const passed = applicable.filter((item) => item.result.status === 'pass');
  const summary = {
    schema: 'codeforge.gate-report/v1',
    task_id: context.card.task_id,
    enabled: enabled.map((item) => item.result.gate_id),
    applicable: applicable.map((item) => item.result.gate_id),
    passed: passed.map((item) => item.result.gate_id),
    failed: enabled.filter((item) => ['fail', 'blocked'].includes(item.result.status)).map((item) => item.result.gate_id),
    not_applicable: enabled.filter((item) => !item.result.applicable).map((item) => item.result.gate_id),
    results: results.map((item) => item.result),
    synthetic: true,
    at: nowIso(),
  };
  summary.ok = summary.failed.length === 0;
  summary.pass_rate = applicable.length ? Number((passed.length / applicable.length).toFixed(4)) : 0;
  writeJson(path.join(context.taskDir, 'quality', 'gates.json'), summary);
  return summary;
}

export function validateGateReport(report) {
  const errors = [];
  if (!report || report.schema !== 'codeforge.gate-report/v1') errors.push('gate report schema invalid');
  if (!Array.isArray(report?.results)) errors.push('results missing');
  const ids = (report?.results ?? []).map((item) => item.gate_id);
  for (const expected of ['plan', 'build', 'test', 'security', 'deliver']) {
    if (!ids.includes(expected)) errors.push(`gate missing: ${expected}`);
  }
  for (const item of report?.results ?? []) {
    if (!['pass', 'fail', 'blocked', 'not_applicable', 'disabled'].includes(item.status)) {
      errors.push(`gate ${item.gate_id} status invalid: ${item.status}`);
    }
    if (item.enabled && item.status === 'pass' && item.failed_checks.length) {
      errors.push(`gate ${item.gate_id} passed with failed checks`);
    }
  }
  const security = (report?.results ?? []).find((item) => item.gate_id === 'security');
  if (security && security.status === 'pass' && (security.secret_hits ?? []).length) {
    errors.push('security gate passed despite secret hits');
  }
  return { ok: errors.length === 0, errors };
}

export const QUALITY_GATE_POLICY_FILE = POLICY_FILE;