import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateHandoff } from './handoff.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'm4', 'evaluator-policy.v2.json');
const TEAM_FILE = path.join(ROOT, 'team.json');
const DEFAULT_REPORT = path.join(ROOT, 'pilots', 'm4', 'evaluator-report.json');
const DIMENSIONS = ['delivery', 'evidence', 'efficiency', 'reliability', 'compliance'];
const ACCEPTED_SOURCES = new Set(['real-host', 'local-verified']);
const BUDGET_RANK = { ok: 0, warning: 1, critical: 2, exhausted: 3 };

export class EvidenceImportError extends Error {
  constructor(message, errors = []) {
    super(message);
    this.name = 'EvidenceImportError';
    this.errors = errors;
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value) {
  return Math.max(0, Math.min(100, Number(value.toFixed(2))));
}

function round(value) {
  return Number(value.toFixed(2));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

export function canonicalHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function policyLabel(policyFile) {
  const absolute = path.resolve(policyFile);
  const relative = path.relative(ROOT, absolute).replaceAll('\\', '/');
  return relative && !relative.startsWith('..') ? relative : absolute;
}

export function loadEvaluatorPolicyV2(file = POLICY_FILE) {
  const policy = readJson(file);
  validatePolicy(policy);
  return policy;
}

export function validatePolicy(policy) {
  const errors = [];
  if (!isObject(policy) || policy.schema !== 'codeforge.evaluator-policy/v2') errors.push('policy schema invalid');
  if (!isObject(policy.weights) || DIMENSIONS.some((key) => !finite(policy.weights[key]) || policy.weights[key] < 0)) {
    errors.push('policy weights must contain five non-negative numbers');
  }
  if (!finite(policy.pass_score) || policy.pass_score < 0 || policy.pass_score > 100) errors.push('pass_score invalid');
  if (!Array.isArray(policy.grades) || policy.grades.length === 0) errors.push('grades missing');
  if (!isObject(policy.evidence) || JSON.stringify(policy.evidence.accepted_sources) !== JSON.stringify(['real-host', 'local-verified'])) {
    errors.push('accepted sources must be real-host and local-verified only');
  }
  if (!finite(policy.role_scoring?.min_available_weight) || policy.role_scoring.min_available_weight < 0 || policy.role_scoring.min_available_weight > 100) {
    errors.push('min_available_weight invalid');
  }
  const regression = policy.regression ?? {};
  for (const key of ['max_score_drop', 'max_dimension_drop', 'negative_control_max_score']) {
    if (!finite(regression[key]) || regression[key] < 0) errors.push(`regression.${key} invalid`);
  }
  if (!finite(policy.trend?.min_points) || policy.trend.min_points < 2) errors.push('trend.min_points invalid');
  if (errors.length) throw new Error(`Invalid evaluator v2 policy: ${errors.join('; ')}`);
  return { ok: true, errors };
}

export function loadTeamRolesV2(file = TEAM_FILE) {
  const team = readJson(file);
  const roles = team.members.map((member) => member.id);
  if (roles.length !== 40 || new Set(roles).size !== 40) throw new Error('team.json must contain 40 unique roles');
  return roles;
}

export function gradeForV2(score, policy = loadEvaluatorPolicyV2()) {
  if (!finite(score)) return null;
  return policy.grades.find((entry) => score >= entry.min)?.grade ?? 'D';
}

function weightedScore(dimensions, policy) {
  const entries = Object.entries(policy.weights).filter(([key]) => finite(dimensions[key]));
  const availableWeight = entries.reduce((sum, [, weight]) => sum + weight, 0);
  if (availableWeight < policy.role_scoring.min_available_weight || availableWeight === 0) {
    return { score: null, availableWeight, coverage: round((availableWeight / 100) * 100) };
  }
  const score = entries.reduce((sum, [key, weight]) => sum + dimensions[key] * weight, 0) / availableWeight;
  return { score: round(score), availableWeight, coverage: round(availableWeight) };
}

function responseStatus(response) {
  const status = response.status ?? response.result?.status;
  if (typeof status === 'string') return status;
  if (typeof response.ok === 'boolean') return response.ok ? 'done' : 'failed';
  return null;
}

function assertIdentity(record, sidecar, label, errors) {
  for (const key of ['task_id', 'node_id', 'role_id']) {
    if (sidecar[key] !== undefined && sidecar[key] !== record[key]) errors.push(`${label}.${key} does not match evidence identity`);
  }
}

function booleanMetric(value, label, errors) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === 0 || value === 1) return value;
  errors.push(`${label} must be boolean or 0/1`);
  return 0;
}

function numberMetric(value, label, errors, { min = 0, max = Number.POSITIVE_INFINITY, integer = false } = {}) {
  if (!finite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    errors.push(`${label} must be ${integer ? 'an integer' : 'a number'} in [${min}, ${max}]`);
    return 0;
  }
  return value;
}

function normalizeUsage(usage) {
  if (!isObject(usage) || usage.host_reported !== true) {
    return { available: false, reason: 'usage-unavailable', raw: usage ?? null };
  }
  const errors = [];
  let total = usage.total_tokens;
  if (total === undefined) {
    const input = numberMetric(usage.input_tokens, 'usage.input_tokens', errors, { integer: true });
    const output = numberMetric(usage.output_tokens, 'usage.output_tokens', errors, { integer: true });
    total = input + output;
  }
  total = numberMetric(total, 'usage.total_tokens', errors, { integer: true });
  const normalized = {
    host_reported: true,
    total_tokens: total,
    cost_usd: null,
    baseline_tokens: null,
  };
  if (usage.cost_usd !== undefined && usage.cost_usd !== null) {
    normalized.cost_usd = numberMetric(usage.cost_usd, 'usage.cost_usd', errors);
  }
  if (usage.baseline_tokens !== undefined && usage.baseline_tokens !== null) {
    normalized.baseline_tokens = numberMetric(usage.baseline_tokens, 'usage.baseline_tokens', errors, { min: 1 });
  }
  if (errors.length) throw new EvidenceImportError('Invalid host-reported usage', errors);
  return { available: true, reason: 'host-reported', value: normalized };
}

export function normalizeEvidence(input, options = {}) {
  const errors = [];
  const source = input?.source;
  if (!ACCEPTED_SOURCES.has(source)) {
    throw new EvidenceImportError(`Illegal evidence source: ${String(source)}`, [
      'only source=real-host or source=local-verified can be imported; synthetic is negative-control/test only',
    ]);
  }
  if (options.source && options.source !== source) {
    throw new EvidenceImportError('Evidence source does not match --source', [`record=${source}, option=${options.source}`]);
  }
  if (!isObject(input)) throw new EvidenceImportError('Evidence record must be an object');
  for (const key of ['task_id', 'node_id', 'role_id']) {
    if (typeof input[key] !== 'string' || input[key].length === 0) errors.push(`${key} is required`);
  }
  if (typeof input.at !== 'string' || Number.isNaN(Date.parse(input.at))) errors.push('at must be an ISO timestamp');
  if (!isObject(input.request)) errors.push('request sidecar/object is required');
  if (!isObject(input.response)) errors.push('response sidecar/object is required');

  const record = {
    schema: 'codeforge.evaluator-evidence/v2',
    source,
    task_id: input.task_id,
    node_id: input.node_id,
    role_id: input.role_id,
    at: input.at,
    request: input.request,
    response: input.response,
  };
  if (input.sidecar_dir) record.sidecar_dir = input.sidecar_dir;
  if (isObject(input.request)) assertIdentity(record, input.request, 'request', errors);
  if (isObject(input.response)) assertIdentity(record, input.response, 'response', errors);

  if (source === 'local-verified') {
    const verification = input.verification;
    if (!isObject(verification) || verification.method !== 'sidecar-sha256') {
      errors.push('local-verified evidence requires verification.method=sidecar-sha256');
    } else {
      if (verification.request_sha256 !== canonicalHash(input.request ?? null)) errors.push('request_sha256 mismatch');
      if (verification.response_sha256 !== canonicalHash(input.response ?? null)) errors.push('response_sha256 mismatch');
      record.verification = {
        method: 'sidecar-sha256',
        request_sha256: verification.request_sha256,
        response_sha256: verification.response_sha256,
      };
    }
  }

  const status = responseStatus(input.response ?? {});
  if (!['done', 'failed', 'blocked', 'skipped', 'cancelled'].includes(status)) errors.push('response status is missing or unsupported');
  const metricsInput = input.metrics ?? input.response?.metrics ?? input.response?.result?.metrics;
  if (!isObject(metricsInput)) {
    errors.push('metrics are required in the evidence record or response sidecar');
  } else {
    if (source === 'local-verified') {
      const responseMetrics = input.response?.metrics ?? input.response?.result?.metrics;
      if (!isObject(responseMetrics)) errors.push('local-verified metrics must be present in the response sidecar');
      else if (input.metrics !== undefined && Object.keys(responseMetrics).some((key) => {
        if (['handoff_ok', 'checkpoint_ok', 'test_evidence_ok', 'security_pass', 'approval_pass'].includes(key)) {
          return Boolean(input.metrics[key]) !== Boolean(responseMetrics[key]);
        }
        return canonicalHash(input.metrics[key]) !== canonicalHash(responseMetrics[key]);
      })) {
        errors.push('local-verified metrics do not match the response sidecar');
      }
    }
    const handoffOk = booleanMetric(metricsInput.handoff_ok, 'metrics.handoff_ok', errors);
    if (input.response?.handoff !== undefined) {
      const handoff = validateHandoff(input.response.handoff);
      if (handoff.ok !== Boolean(handoffOk)) errors.push('metrics.handoff_ok conflicts with response.handoff validation');
    }
    const gatesPassed = metricsInput.gates_passed;
    const gatesApplicable = metricsInput.gates_applicable;
    const gateRate = metricsInput.gate_pass_rate ?? (
      finite(gatesPassed) && finite(gatesApplicable) && gatesApplicable > 0 ? gatesPassed / gatesApplicable : null
    );
    if (finite(gatesPassed) && finite(gatesApplicable) && gatesPassed > gatesApplicable) errors.push('metrics.gates_passed exceeds gates_applicable');
    const savedPct = metricsInput.saved_pct;
    if (savedPct !== null && savedPct !== undefined) numberMetric(savedPct, 'metrics.saved_pct', errors, { max: 100 });
    record.metrics = {
      gate_pass_rate: numberMetric(gateRate, 'metrics.gate_pass_rate', errors, { max: 1 }),
      handoff_ok: handoffOk,
      checkpoint_ok: booleanMetric(metricsInput.checkpoint_ok, 'metrics.checkpoint_ok', errors),
      test_evidence_ok: booleanMetric(metricsInput.test_evidence_ok, 'metrics.test_evidence_ok', errors),
      saved_pct: savedPct ?? null,
      budget_status: metricsInput.budget_status,
      failed_nodes: numberMetric(metricsInput.failed_nodes, 'metrics.failed_nodes', errors),
      recovery_failures: numberMetric(metricsInput.recovery_failures, 'metrics.recovery_failures', errors),
      recovery_rate: numberMetric(metricsInput.recovery_rate, 'metrics.recovery_rate', errors, { max: 1 }),
      security_pass: Boolean(booleanMetric(metricsInput.security_pass, 'metrics.security_pass', errors)),
      approval_pass: Boolean(booleanMetric(metricsInput.approval_pass, 'metrics.approval_pass', errors)),
      permission_violations: numberMetric(metricsInput.permission_violations, 'metrics.permission_violations', errors, { integer: true }),
      gates_passed: finite(gatesPassed) ? numberMetric(gatesPassed, 'metrics.gates_passed', errors) : null,
      gates_applicable: finite(gatesApplicable) ? numberMetric(gatesApplicable, 'metrics.gates_applicable', errors) : null,
    };
    if (!Object.hasOwn(BUDGET_RANK, record.metrics.budget_status)) errors.push('metrics.budget_status is invalid');
  }

  const usage = normalizeUsage(input.usage);
  if (usage.available) {
    record.usage = usage.value;
    if (record.metrics && record.metrics.saved_pct === null && usage.value.baseline_tokens !== null) {
      record.derived_saved_pct = clamp((1 - usage.value.total_tokens / usage.value.baseline_tokens) * 100);
    }
  } else {
    record.usage = null;
    record.usage_unavailable_reason = usage.reason;
  }
  record.status = status;
  if (errors.length) throw new EvidenceImportError(`Invalid evidence for ${input.task_id}/${input.node_id}`, errors);
  record.evidence_id = `sha256:${canonicalHash(record)}`;
  return record;
}

function recordsFromJson(value) {
  if (Array.isArray(value)) return value;
  if (isObject(value) && Array.isArray(value.records)) return value.records;
  if (isObject(value) && value.source) return [value];
  throw new EvidenceImportError('Evidence JSON must be a record, an array, or an object with records[]');
}

function findRequestDirs(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === 'request.json') found.push(dir);
    }
  };
  walk(root);
  return found.sort();
}

function recordsFromSidecars(root, source) {
  if (!source) {
    throw new EvidenceImportError('Importing state/real sidecars requires --source real-host or --source local-verified');
  }
  if (!ACCEPTED_SOURCES.has(source)) throw new EvidenceImportError(`Illegal evidence source: ${source}`);
  const records = [];
  for (const dir of findRequestDirs(root)) {
    const requestFile = path.join(dir, 'request.json');
    const responseFile = path.join(dir, 'response.json');
    if (!fs.existsSync(responseFile)) throw new EvidenceImportError(`Missing response.json beside ${requestFile}`);
    const request = readJson(requestFile);
    const response = readJson(responseFile);
    const usageFile = path.join(dir, 'usage.json');
    const usage = fs.existsSync(usageFile) ? readJson(usageFile) : null;
    const identity = {
      task_id: request.task_id ?? response.task_id,
      node_id: request.node_id ?? response.node_id,
      role_id: request.role_id ?? response.role_id,
      at: response.at ?? response.ended_at ?? request.at ?? null,
    };
    const record = {
      ...identity,
      source,
      request,
      response,
      usage,
      metrics: response.metrics ?? response.result?.metrics,
      sidecar_dir: path.relative(ROOT, dir).replaceAll('\\', '/') || dir,
    };
    if (source === 'local-verified') {
      record.verification = {
        method: 'sidecar-sha256',
        request_sha256: canonicalHash(request),
        response_sha256: canonicalHash(response),
      };
    }
    records.push(record);
  }
  return records;
}

function loadEvidenceInput(input, source) {
  if (typeof input !== 'string') return { records: recordsFromJson(input), sidecars: false };
  const resolved = path.resolve(ROOT, input);
  if (!fs.existsSync(resolved)) throw new EvidenceImportError(`Evidence input not found: ${resolved}`);
  if (fs.statSync(resolved).isDirectory()) return { records: recordsFromSidecars(resolved, source), sidecars: true };
  return { records: recordsFromJson(readJson(resolved)), sidecars: false };
}

function dedupeEvidence(records) {
  const unique = new Map();
  const duplicates = [];
  for (const record of records) {
    const key = `${record.task_id}/${record.node_id}`;
    const previous = unique.get(key);
    if (!previous) {
      unique.set(key, record);
      continue;
    }
    if (previous.evidence_id === record.evidence_id) {
      duplicates.push({ key, evidence_id: record.evidence_id, resolution: 'ignored-identical' });
      continue;
    }
    throw new EvidenceImportError(`Conflicting duplicate sample: ${key}`, [
      `existing=${previous.evidence_id}, incoming=${record.evidence_id}`,
    ]);
  }
  return {
    records: [...unique.values()].sort((a, b) => a.at.localeCompare(b.at) || `${a.task_id}/${a.node_id}`.localeCompare(`${b.task_id}/${b.node_id}`)),
    duplicates,
  };
}

function taskMetricsFor(records) {
  const done = records.filter((record) => record.status === 'done').length;
  const gatesPassed = records.reduce((sum, record) => sum + (record.metrics.gates_passed ?? 0), 0);
  const gatesApplicable = records.reduce((sum, record) => sum + (record.metrics.gates_applicable ?? 0), 0);
  const usageComplete = records.every((record) => record.usage !== null);
  const savedValues = records.map((record) => record.metrics.saved_pct ?? record.derived_saved_pct ?? null);
  const efficiencyAvailable = usageComplete && savedValues.every(finite);
  const average = (key) => records.reduce((sum, record) => sum + record.metrics[key], 0) / records.length;
  return {
    nodes_total: records.length,
    nodes_done: done,
    completion_rate: records.length ? done / records.length : 0,
    gate_pass_rate: gatesApplicable > 0 ? gatesPassed / gatesApplicable : average('gate_pass_rate'),
    handoff_rate: done ? records.filter((record) => record.status === 'done').reduce((sum, record) => sum + record.metrics.handoff_ok, 0) / done : 0,
    checkpoint_rate: done ? records.filter((record) => record.status === 'done').reduce((sum, record) => sum + record.metrics.checkpoint_ok, 0) / done : 0,
    test_evidence_rate: done ? records.reduce((sum, record) => sum + record.metrics.test_evidence_ok, 0) / done : 0,
    saved_pct: efficiencyAvailable ? savedValues.reduce((sum, value) => sum + value, 0) / savedValues.length : null,
    budget_status: records.reduce((worst, record) => BUDGET_RANK[record.metrics.budget_status] > BUDGET_RANK[worst] ? record.metrics.budget_status : worst, 'ok'),
    failed_nodes: records.reduce((sum, record) => sum + record.metrics.failed_nodes, 0),
    recovery_failures: records.reduce((sum, record) => sum + record.metrics.recovery_failures, 0),
    recovery_rate: average('recovery_rate'),
    security_pass: records.every((record) => record.metrics.security_pass),
    approval_pass: records.every((record) => record.metrics.approval_pass),
    permission_violations: records.reduce((sum, record) => sum + record.metrics.permission_violations, 0),
    gates_passed: gatesPassed || null,
    gates_applicable: gatesApplicable || null,
    usage_complete: usageComplete,
  };
}

export function scoreTaskV2(input, policy = loadEvaluatorPolicyV2(), options = {}) {
  const synthetic = options.synthetic === true;
  const metrics = input.metrics;
  const delivery = clamp(metrics.completion_rate * 60 + metrics.gate_pass_rate * 40);
  const evidence = clamp(metrics.handoff_rate * 40 + metrics.checkpoint_rate * 40 + metrics.test_evidence_rate * 20);
  const efficiencyBase = Math.min(100, (metrics.saved_pct / 40) * 80 + 20);
  const efficiencyAvailable = synthetic || (metrics.usage_complete === true && finite(metrics.saved_pct));
  const efficiency = efficiencyAvailable
    ? clamp(metrics.budget_status === 'exhausted' ? efficiencyBase * 0.5 : efficiencyBase)
    : null;
  const reliability = clamp(
    Math.max(0, 100 - metrics.failed_nodes * 15 - metrics.recovery_failures * 25) * (0.7 + metrics.recovery_rate * 0.3),
  );
  const compliance = clamp(
    (metrics.security_pass ? 70 : 20) + (metrics.approval_pass ? 15 : 0) + (metrics.permission_violations === 0 ? 15 : 0),
  );
  const dimensions = { delivery, evidence, efficiency, reliability, compliance };
  const weighted = weightedScore(dimensions, policy);
  return {
    schema: 'codeforge.evaluation/v2',
    task_id: input.task_id,
    dimensions,
    weights: policy.weights,
    score: weighted.score,
    score_coverage: weighted.coverage,
    grade: gradeForV2(weighted.score, policy),
    passed: finite(weighted.score) ? weighted.score >= policy.pass_score : null,
    metrics,
    recovery_cases: input.recovery_cases ?? [],
    cost: synthetic
      ? { status: 'synthetic', tokens_used: null, cost_usd: null, reason: 'synthetic-negative-control' }
      : { status: efficiencyAvailable ? 'available' : 'unavailable', tokens_used: null, cost_usd: null, reason: efficiencyAvailable ? 'host-reported' : 'usage-unavailable' },
    synthetic,
    at: input.at ?? new Date().toISOString(),
    formula: 'v1 formulas; null efficiency is excluded by normalized available-weight scoring and never imputed',
  };
}

function emptyCost(reason = 'usage-unavailable') {
  return { status: 'unavailable', tokens_used: null, reported_tokens: 0, cost_usd: null, reason };
}

function roleCost(records) {
  const available = records.filter((record) => record.usage !== null);
  if (!available.length) return emptyCost();
  const reportedTokens = available.reduce((sum, record) => sum + record.usage.total_tokens, 0);
  if (available.length !== records.length) {
    return { ...emptyCost('usage-partial'), status: 'partial', reported_tokens: reportedTokens, usage_samples: available.length };
  }
  const allCosts = available.every((record) => finite(record.usage.cost_usd));
  return {
    status: 'available',
    tokens_used: reportedTokens,
    reported_tokens: reportedTokens,
    cost_usd: allCosts ? round(available.reduce((sum, record) => sum + record.usage.cost_usd, 0)) : null,
    reason: 'host-reported',
    usage_samples: available.length,
  };
}

function scoreRoleRecords(roleId, records, policy) {
  if (!records.length) {
    return {
      schema: 'codeforge.role-evaluation/v2',
      role_id: roleId,
      status: 'not-evaluated',
      reason: 'no-real-sample',
      active: false,
      samples: 0,
      score: null,
      grade: null,
      dimensions: null,
      scored_dimensions: [],
      missing_dimensions: [...DIMENSIONS],
      score_coverage: 0,
      task_ids: [],
      sources: [],
      nodes_done: 0,
      nodes_total: 0,
      gates_passed: 0,
      gates_applicable: 0,
      recovery_cases: 0,
      tokens_used: null,
      cost: emptyCost('no-real-sample'),
      synthetic: false,
    };
  }
  const byTask = new Map();
  for (const record of records) {
    if (!byTask.has(record.task_id)) byTask.set(record.task_id, []);
    byTask.get(record.task_id).push(record);
  }
  const tasks = [...byTask.entries()].map(([taskId, taskRecords]) => ({
    task_id: taskId,
    metrics: taskMetricsFor(taskRecords),
    records: taskRecords,
  }));
  for (const task of tasks) task.evaluation = scoreTaskV2(task, policy);
  const nodesDone = tasks.reduce((sum, task) => sum + task.metrics.nodes_done, 0);
  const nodesTotal = tasks.reduce((sum, task) => sum + task.metrics.nodes_total, 0);
  if (nodesDone < policy.role_scoring.min_completed_nodes) {
    return {
      ...scoreRoleRecords(roleId, [], policy),
      reason: 'no-completed-node',
      samples: records.length,
      task_ids: [...byTask.keys()],
      sources: [...new Set(records.map((record) => record.source))],
      nodes_done: nodesDone,
      nodes_total: nodesTotal,
      cost: roleCost(records),
    };
  }
  const handoffOk = tasks.reduce((sum, task) => sum + task.records.filter((record) => record.status === 'done').reduce((sub, record) => sub + record.metrics.handoff_ok, 0), 0);
  const checkpointOk = tasks.reduce((sum, task) => sum + task.records.filter((record) => record.status === 'done').reduce((sub, record) => sub + record.metrics.checkpoint_ok, 0), 0);
  const average = (key) => tasks.reduce((sum, task) => sum + task.evaluation.dimensions[key], 0) / tasks.length;
  const dimensions = {
    delivery: clamp((nodesDone / nodesTotal) * 100),
    evidence: clamp(((handoffOk + checkpointOk) / (nodesDone * 2)) * 100),
    efficiency: tasks.every((task) => finite(task.evaluation.dimensions.efficiency)) ? clamp(average('efficiency')) : null,
    reliability: clamp(average('reliability')),
    compliance: clamp(average('compliance')),
  };
  const weighted = weightedScore(dimensions, policy);
  const status = finite(weighted.score) ? 'scored' : 'not-evaluated';
  return {
    schema: 'codeforge.role-evaluation/v2',
    role_id: roleId,
    status,
    reason: status === 'scored' ? 'scored-from-verified-evidence' : 'insufficient-evidence',
    active: status === 'scored',
    samples: records.length,
    score: weighted.score,
    grade: gradeForV2(weighted.score, policy),
    dimensions: status === 'scored' ? dimensions : null,
    scored_dimensions: DIMENSIONS.filter((key) => finite(dimensions[key])),
    missing_dimensions: DIMENSIONS.filter((key) => !finite(dimensions[key])),
    score_coverage: weighted.coverage,
    task_ids: [...byTask.keys()],
    sources: [...new Set(records.map((record) => record.source))],
    nodes_done: nodesDone,
    nodes_total: nodesTotal,
    gates_passed: tasks.reduce((sum, task) => sum + (task.metrics.gates_passed ?? 0), 0),
    gates_applicable: tasks.reduce((sum, task) => sum + (task.metrics.gates_applicable ?? 0), 0),
    recovery_cases: tasks.reduce((sum, task) => sum + task.records.reduce((sub, record) => sub + record.metrics.recovery_failures, 0), 0),
    tokens_used: roleCost(records).tokens_used,
    cost: roleCost(records),
    synthetic: false,
    task_scores: tasks.map((task) => ({
      task_id: task.task_id,
      score: task.evaluation.score,
      dimensions: task.evaluation.dimensions,
      evidence_ids: task.records.map((record) => record.evidence_id),
    })),
  };
}

export function runNegativeControl(policy = loadEvaluatorPolicyV2(), at = new Date().toISOString()) {
  const evaluation = scoreTaskV2({ task_id: policy.negative_control.task_id, metrics: policy.negative_control.metrics, at }, policy, { synthetic: true });
  const max = policy.regression.negative_control_max_score;
  return {
    schema: 'codeforge.evaluator-calibration/v2',
    source: 'synthetic',
    synthetic: true,
    purpose: 'negative control only; excluded from role scores and trends',
    evaluation,
    degraded_score: evaluation.score,
    max_allowed_score: max,
    passed: evaluation.score !== null && evaluation.score <= max && evaluation.passed === false,
    at,
  };
}

function snapshotEntries(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.role_id, {
    status: entry.status,
    score: entry.score,
    samples: entry.samples,
    dimensions: entry.dimensions,
  }]));
}

function buildHistory(baseline, entries, at, policy) {
  const previous = Array.isArray(baseline?.history)
    ? [...baseline.history]
    : baseline?.roles?.entries
      ? [{ at: baseline.at, policy_version: baseline.policy_version, roles: snapshotEntries(baseline.roles.entries) }]
      : [];
  previous.push({ at, policy_version: policy.version, roles: snapshotEntries(entries) });
  return previous.slice(-policy.trend.max_history);
}

function trendFor(entry, history, policy) {
  const scored = history
    .filter((point) => finite(point.roles?.[entry.role_id]?.score))
    .map((point) => point.roles[entry.role_id].score);
  if (scored.length < policy.trend.min_points) {
    return { status: 'not-evaluated', reason: 'insufficient-history', points: scored.length, required_points: policy.trend.min_points, current: entry.score, previous: null, delta: null, direction: 'unknown' };
  }
  const current = entry.score;
  const previous = scored[scored.length - 2];
  const delta = finite(current) && finite(previous) ? round(current - previous) : null;
  const threshold = policy.trend.direction_threshold;
  return {
    status: finite(delta) ? 'available' : 'not-evaluated',
    reason: finite(delta) ? 'scored-history' : 'current-not-evaluated',
    points: scored.length,
    required_points: policy.trend.min_points,
    current,
    previous,
    delta,
    direction: !finite(delta) ? 'unknown' : delta > threshold ? 'up' : delta < -threshold ? 'down' : 'flat',
  };
}

export function evaluateRegression(current, baseline, policy = loadEvaluatorPolicyV2()) {
  const blockers = [];
  const warnings = [];
  if (!baseline) {
    if (policy.regression.require_baseline !== false) return { status: 'not-run', reason: 'baseline-required', blockers, warnings };
  }
  if (current.schema !== 'codeforge.evaluator-report/v2') blockers.push('current schema must be codeforge.evaluator-report/v2');
  if (baseline && baseline.schema !== 'codeforge.evaluator-report/v2') blockers.push('baseline schema must be codeforge.evaluator-report/v2');
  const entries = current.roles?.entries ?? [];
  if (entries.length !== 40) blockers.push(`role coverage must be 40, got ${entries.length}`);
  for (const entry of entries) {
    if (!['scored', 'not-evaluated'].includes(entry.status)) blockers.push(`${entry.role_id}: invalid status`);
    if (entry.status === 'not-evaluated') {
      if (!entry.reason) blockers.push(`${entry.role_id}: not-evaluated reason missing`);
      else warnings.push(`${entry.role_id}: ${entry.reason}`);
    }
    if (entry.synthetic === true) blockers.push(`${entry.role_id}: synthetic role score is forbidden`);
    if (entry.status === 'scored' && finite(entry.score) && policy.regression.block_below_pass_score && entry.score < policy.pass_score) {
      blockers.push(`${entry.role_id}: score ${entry.score} below pass_score ${policy.pass_score}`);
    }
  }
  if (!current.negative_control?.passed) blockers.push('synthetic negative control failed');
  if (current.evidence?.some((record) => !ACCEPTED_SOURCES.has(record.source))) blockers.push('report contains non-importable evidence');
  if (baseline) {
    const baselineEntries = new Map((baseline.roles?.entries ?? []).map((entry) => [entry.role_id, entry]));
    for (const entry of entries) {
      const previous = baselineEntries.get(entry.role_id);
      if (!previous || !finite(previous.score)) continue;
      if (!finite(entry.score)) {
        blockers.push(`${entry.role_id}: regressed from ${previous.score} to not-evaluated`);
        continue;
      }
      const drop = round(previous.score - entry.score);
      if (drop > policy.regression.max_score_drop) blockers.push(`${entry.role_id}: score dropped ${drop} (> ${policy.regression.max_score_drop})`);
      for (const key of DIMENSIONS) {
        if (!finite(previous.dimensions?.[key]) || !finite(entry.dimensions?.[key])) continue;
        const dimensionDrop = round(previous.dimensions[key] - entry.dimensions[key]);
        if (dimensionDrop > policy.regression.max_dimension_drop) blockers.push(`${entry.role_id}: ${key} dropped ${dimensionDrop} (> ${policy.regression.max_dimension_drop})`);
      }
    }
  }
  return {
    schema: 'codeforge.evaluator-regression/v2',
    status: blockers.length ? 'blocked' : 'passed',
    baseline_at: baseline?.at ?? null,
    thresholds: policy.regression,
    checked_roles: entries.length,
    blockers,
    warnings,
    at: new Date().toISOString(),
  };
}

export function createReport(records, options = {}) {
  const policy = options.policy ?? loadEvaluatorPolicyV2();
  const teamRoles = options.teamRoles ?? loadTeamRolesV2();
  const baseline = options.baseline ?? null;
  const at = options.at ?? new Date().toISOString();
  if (baseline && baseline.schema !== 'codeforge.evaluator-report/v2') throw new Error('Baseline must be an evaluator v2 report');
  const knownRoles = new Set(teamRoles);
  for (const record of records) {
    if (!knownRoles.has(record.role_id)) throw new EvidenceImportError(`Unknown team role: ${record.role_id}`);
    if (!ACCEPTED_SOURCES.has(record.source)) throw new EvidenceImportError(`Illegal evidence source: ${record.source}`);
  }
  const entries = teamRoles.map((roleId) => scoreRoleRecords(roleId, records.filter((record) => record.role_id === roleId), policy));
  const history = buildHistory(baseline, entries, at, policy);
  for (const entry of entries) entry.trend = trendFor(entry, history, policy);
  const negativeControl = runNegativeControl(policy, at);
  const report = {
    schema: 'codeforge.evaluator-report/v2',
    policy_version: policy.version,
    policy: options.policyFile ? policyLabel(options.policyFile) : policyLabel(POLICY_FILE),
    milestone: 'M4',
    work_package: 'WP-M4-08',
    generated_at: at,
    at,
    scope: 'local',
    evidence_mode: records.length ? 'imported' : 'local',
    synthetic: records.length === 0,
    team_roles: teamRoles.length,
    summary: {
      total_roles: entries.length,
      scored_roles: entries.filter((entry) => entry.status === 'scored').length,
      not_evaluated_roles: entries.filter((entry) => entry.status === 'not-evaluated').length,
      evidence_samples: records.length,
      evidence_sources: [...new Set(records.map((record) => record.source))].sort(),
      not_evaluated_reasons: Object.fromEntries(
        [...new Set(entries.filter((entry) => entry.status === 'not-evaluated').map((entry) => entry.reason))]
          .sort()
          .map((reason) => [reason, entries.filter((entry) => entry.reason === reason).length]),
      ),
    },
    roles: {
      schema: 'codeforge.role-evaluation-report/v2',
      total_roles: entries.length,
      scored_roles: entries.filter((entry) => entry.status === 'scored').length,
      not_evaluated_roles: entries.filter((entry) => entry.status === 'not-evaluated').length,
      entries,
    },
    evidence: records,
    import_duplicates: options.duplicates ?? [],
    history,
    trends: Object.fromEntries(entries.map((entry) => [entry.role_id, entry.trend])),
    negative_control: negativeControl,
    calibration: {
      synthetic: true,
      degraded_score: negativeControl.degraded_score,
      healthy_score: entries.some((entry) => finite(entry.score)) ? Math.max(...entries.map((entry) => entry.score).filter(finite)) : null,
      delta: null,
      excluded_from_role_scoring: true,
    },
    regression: evaluateRegression({ schema: 'codeforge.evaluator-report/v2', roles: { entries }, evidence: records, negative_control: negativeControl }, baseline, policy),
    limitations: [
      'This local report contains no real-host samples unless evidence_sources explicitly says so.',
      'Synthetic negative controls are calibration fixtures only and never promote a role score.',
      'Missing host-reported usage leaves efficiency, tokens_used and cost_usd null; available dimensions are reweighted transparently.',
      records.length
        ? 'Imported evidence provenance is listed in evidence_sources; local-verified does not imply real-host execution.'
        : 'No real runtime-host evidence was generated or imported for this local baseline.',
    ],
  };
  report.calibration.delta = finite(report.calibration.healthy_score)
    ? round(report.calibration.healthy_score - report.calibration.degraded_score)
    : null;
  return report;
}

export function importEvidence(input, options = {}) {
  const policy = options.policy ?? loadEvaluatorPolicyV2();
  const teamRoles = options.teamRoles ?? loadTeamRolesV2();
  const baseline = options.baseline ?? null;
  const loaded = loadEvidenceInput(input, options.source);
  const incoming = loaded.records.map((record) => normalizeEvidence(record, { source: options.source }));
  const existing = Array.isArray(baseline?.evidence) ? baseline.evidence.map((record) => normalizeEvidence(record)) : [];
  const deduped = dedupeEvidence([...existing, ...incoming]);
  return createReport(deduped.records, {
    policy,
    policyFile: options.policyFile,
    teamRoles,
    baseline,
    at: options.at,
    duplicates: deduped.duplicates,
  });
}

function usage() {
  return `Evaluator v2 (WP-M4-08)

Commands:
  report [--evidence <json|dir>] [--source real-host|local-verified] [--baseline <report.json>] [--out <report.json>]
  import-evidence <json|state/real-root> --source <real-host|local-verified> [--baseline <report.json>] [--out <report.json>]
  regression --current <report.json> --baseline <report.json>

Common options: --policy <json>, --team <json>, --at <ISO timestamp>
Without --out, JSON is written to stdout. regression exits 1 when blocked.
Only real-host/local-verified evidence is importable; synthetic is negative-control/test only.
`;
}

function parseArgs(argv) {
  const args = { command: argv[0], positional: [], flags: {} };
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') args.help = true;
    else if (token.startsWith('--')) {
      const key = token.slice(2);
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
      args.flags[key] = value;
      index += 1;
    } else args.positional.push(token);
  }
  return args;
}

function writeResult(report, out) {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (!out) {
    process.stdout.write(json);
    return;
  }
  const resolved = path.resolve(ROOT, out);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, json);
}

export async function runCli(argv = process.argv.slice(2)) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) {
    process.stdout.write(usage());
    return 0;
  }
  const args = parseArgs(argv);
  if (!args.command || args.help) {
    process.stdout.write(usage());
    return 0;
  }
  const policyFile = args.flags.policy ? path.resolve(ROOT, args.flags.policy) : POLICY_FILE;
  const policy = loadEvaluatorPolicyV2(policyFile);
  const teamRoles = loadTeamRolesV2(args.flags.team ? path.resolve(ROOT, args.flags.team) : TEAM_FILE);
  const common = { policy, policyFile, teamRoles, at: args.flags.at };
  if (!['report', 'regression', 'import-evidence'].includes(args.command)) throw new Error(`Unknown command: ${args.command}`);
  if (args.command === 'regression') {
    if (!args.flags.current || !args.flags.baseline) throw new Error('regression requires --current and --baseline');
    const current = readJson(path.resolve(ROOT, args.flags.current));
    const baseline = readJson(path.resolve(ROOT, args.flags.baseline));
    const result = evaluateRegression(current, baseline, policy);
    writeResult(result, args.flags.out);
    return result.status === 'blocked' ? 1 : 0;
  }
  const baseline = args.flags.baseline ? readJson(path.resolve(ROOT, args.flags.baseline)) : null;
  const input = args.command === 'import-evidence' ? args.positional[0] : args.flags.evidence;
  if (args.command === 'import-evidence' && !input) throw new Error('import-evidence requires an input path or JSON evidence');
  const report = input
    ? importEvidence(input, { ...common, baseline, source: args.flags.source })
    : createReport([], { ...common, baseline });
  writeResult(report, args.flags.out ?? (args.command === 'report' ? DEFAULT_REPORT : undefined));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error.name}: ${error.message}\n`);
    if (error.errors?.length) process.stderr.write(`${error.errors.join('\n')}\n`);
    process.exitCode = 2;
  });
}
