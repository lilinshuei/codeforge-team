import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readEvents, summarizeEvents } from './observability.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCHEMA = 'codeforge.wp-m4-06-dashboard/v1';

export const INPUT_DEFINITIONS = [
  {
    id: 'm3_report',
    path: 'pilots/report-m3.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'M3 pilot report; real_llm_calls=0 and multiple sections explicitly synthetic.',
  },
  {
    id: 'm3_validation',
    path: 'M3-VALIDATION.json',
    kind: 'json',
    classification: 'local',
    scope: 'local',
    note: 'Local M3 validation result over synthetic/local pilot evidence.',
  },
  {
    id: 'm4_spec_validation',
    path: 'M4-SPEC-VALIDATION.json',
    kind: 'json',
    classification: 'local',
    scope: 'local',
    note: 'Local M4 specification validation result.',
  },
  {
    id: 'runtime_events',
    path: 'state/events.jsonl',
    kind: 'jsonl',
    classification: 'local',
    scope: 'local',
    note: 'Default runtime event stream; missing input remains unknown.',
  },
  {
    id: 'm3_events',
    path: 'state/m3/events.jsonl',
    kind: 'jsonl',
    classification: 'synthetic',
    scope: 'local',
    note: 'Historical M3 scheduler events referenced by pilots/report-m3.json.',
  },
  {
    id: 'roi_ledger',
    path: 'pilots/m3/roi/ledger.jsonl',
    kind: 'jsonl',
    classification: 'synthetic',
    scope: 'local',
    note: 'M3 ROI ledger; every record is synthetic.',
  },
  {
    id: 'evaluator_calibration',
    path: 'pilots/m3/evaluator/calibration.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'Synthetic Evaluator negative-control calibration.',
  },
  {
    id: 'pressure',
    path: 'pilots/m3/pressure.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'Local scheduler micro-profile; not real LLM/API load.',
  },
  {
    id: 'm4_full_card',
    path: 'pilots/m4/full/card.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'M4 40-role full-tier card; graph/card concurrency remains capped at 8.',
  },
  {
    id: 'm4_full_report',
    path: 'pilots/m4/full/full-pilot-report.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'M4 full pilot: 40 roles planned, local state-machine execution, llm_calls=0.',
  },
  {
    id: 'm4_full_events',
    path: 'pilots/m4/full/events.jsonl',
    kind: 'jsonl',
    classification: 'synthetic',
    scope: 'local',
    note: 'M4 full pilot synthetic schedule/start/complete/recovery events.',
  },
  {
    id: 'm4_full_verification',
    path: 'pilots/m4/full/verification.json',
    kind: 'json',
    classification: 'local',
    scope: 'local',
    note: 'Local verification of the M4 full pilot; not G4-R.',
  },
  {
    id: 'm4_evaluator',
    path: 'pilots/m4/evaluator-report.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'Evaluator v2: 40 roles explicitly not evaluated because no real sample exists.',
  },
  {
    id: 'm4_sandbox',
    path: 'pilots/m4/sandbox-report.json',
    kind: 'json',
    classification: 'synthetic',
    scope: 'local',
    note: 'Sandbox v3 policy-only evidence; OS/file/network isolation remains false.',
  },
  {
    id: 'real_events',
    path: 'state/real/events.jsonl',
    kind: 'jsonl',
    classification: 'local',
    scope: 'local',
    note: 'Operator-attested real-host evidence imports; role-play reports, usage unavailable, not real LLM metering.',
  },
  {
    id: 'registry_runtime',
    path: 'state/registry-runtime/registry.json',
    kind: 'json',
    classification: 'local',
    scope: 'local',
    note: 'Default runtime registry; real-host evidence imports do not promote readiness without host usage.',
  },
];

const INPUT_PATHS = Object.fromEntries(INPUT_DEFINITIONS.map((item) => [item.id, item.path]));
const TYPE_ORDER = {
  task: 0,
  node: 1,
  event: 2,
  roi: 3,
  repair: 4,
  evaluator: 5,
  role: 6,
  validation: 7,
  concurrency: 8,
};

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function round(value, digits = 2) {
  if (!isNumber(value)) return null;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function sumKnown(values) {
  if (!Array.isArray(values) || values.length === 0 || values.some((value) => !isNumber(value))) {
    return null;
  }
  return values.reduce((total, value) => total + value, 0);
}

function maxKnown(values) {
  const numbers = values.filter(isNumber);
  return numbers.length ? Math.max(...numbers) : null;
}

function nearestRankPercentile(values, percentile) {
  const numbers = values.filter(isNumber).sort((a, b) => a - b);
  if (!numbers.length) return null;
  const index = Math.max(0, Math.ceil((percentile / 100) * numbers.length) - 1);
  return numbers[index];
}

function loadInput(root, definition) {
  const absolutePath = path.resolve(root, definition.path);
  const entry = {
    id: definition.id,
    path: definition.path,
    kind: definition.kind,
    exists: false,
    classification: 'unknown',
    scope: 'unknown',
    sha256: null,
    bytes: null,
    parse_status: 'not-present',
    note: definition.note,
  };

  if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
    entry.error_code = 'ENOENT';
    return { entry, data: null };
  }

  try {
    const buffer = fs.readFileSync(absolutePath);
    entry.exists = true;
    entry.classification = definition.classification;
    entry.scope = definition.scope;
    entry.sha256 = sha256(buffer);
    entry.bytes = buffer.length;
    entry.parse_status = 'parsed';
    const text = buffer.toString('utf8');
    const data = definition.kind === 'json' ? JSON.parse(text) : readEvents(absolutePath);
    return { entry, data };
  } catch (error) {
    entry.parse_status = entry.exists ? 'parse-error' : 'read-error';
    entry.error_code = error?.code ?? 'PARSE_ERROR';
    return { entry, data: null };
  }
}

function source(inputId, pointer = null, extra = {}) {
  return {
    input_id: inputId,
    path: INPUT_PATHS[inputId],
    ...(pointer ? { pointer } : {}),
    ...extra,
  };
}

function metric(value, classification, sources, options = {}) {
  const normalized = value === undefined ? null : value;
  return {
    value: normalized,
    unit: options.unit ?? null,
    availability: normalized === null ? 'unknown' : 'known',
    classification: normalized === null ? 'unknown' : classification,
    sources: Array.isArray(sources) ? sources : [],
    ...(options.formula ? { formula: options.formula } : {}),
    ...(options.note ? { note: options.note } : {}),
  };
}

function unknownMetric(sources, note) {
  return metric(null, 'unknown', sources, { note });
}

function countMap(values, classification, sources, options = {}) {
  const counts = new Map();
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const key = String(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(
    [...counts.keys()].sort().map((key) => [
      key,
      metric(counts.get(key), classification, sources, {
        formula: options.formula ?? 'count(records grouped by value)',
      }),
    ]),
  );
}

function eventDurationMap(events) {
  const result = new Map();
  if (!Array.isArray(events)) return result;
  events.forEach((event, index) => {
    if (!isObject(event) || event.malformed || !event.task_id || !event.node_id) return;
    const key = `${event.task_id}:${event.node_id}`;
    const previous = result.get(key);
    if (!previous || index >= previous.index) {
      result.set(key, { event, index, line: index + 1 });
    }
  });
  return result;
}

function eventNodeMap(events) {
  const result = new Map();
  if (!Array.isArray(events)) return result;
  events.forEach((event, index) => {
    if (!isObject(event) || event.malformed || !event.task_id || !event.node_id) return;
    const key = `${event.task_id}:${event.node_id}`;
    result.set(key, { event, index, line: index + 1 });
  });
  return result;
}

function makeRecord({ type, id, taskId = null, nodeId = null, agentId = null, agentIds = [], status = null, classification, scope = 'local', title, details = '', metrics = {}, sources = [] }) {
  return {
    record_type: type,
    record_id: id,
    task_id: taskId,
    node_id: nodeId,
    agent_id: agentId,
    agent_ids: agentIds,
    status,
    classification,
    scope,
    title,
    details,
    metrics,
    sources,
  };
}

function sourceLabel(item) {
  if (!item) return 'unknown';
  const pointer = item.pointer ? ` ${item.pointer}` : '';
  const lines = item.lines ? ` lines ${item.lines.join(',')}` : '';
  return `${item.path}${pointer}${lines}`;
}

function compareRecords(left, right) {
  const typeDelta = (TYPE_ORDER[left.record_type] ?? 99) - (TYPE_ORDER[right.record_type] ?? 99);
  if (typeDelta) return typeDelta;
  return String(left.task_id ?? '').localeCompare(String(right.task_id ?? ''))
    || String(left.node_id ?? '').localeCompare(String(right.node_id ?? ''))
    || String(left.agent_id ?? '').localeCompare(String(right.agent_id ?? ''))
    || String(left.record_id).localeCompare(String(right.record_id));
}

function buildRecords({ report, m3Events, runtimeEvents, roiRecords, roiFromLedger, roiSource, eventDurations, eventNodes, pressure, m3Validation, m4Validation, m4FullCard, m4Full, m4FullEvents, m4Verification, m4Evaluator, m4Sandbox, realEvents }) {
  const records = [];
  const tasks = Array.isArray(report?.tasks) ? report.tasks : [];
  const evaluatorTasks = Array.isArray(report?.evaluator?.tasks) ? report.evaluator.tasks : [];
  const evaluatorByTask = new Map(evaluatorTasks.map((item) => [item.task_id, item]));
  const reportNodeKeys = new Set();

  tasks.forEach((task, taskIndex) => {
    if (!isObject(task) || !task.task_id) return;
    const taskSource = source('m3_report', `/tasks/${taskIndex}`);
    const nodes = Array.isArray(task.nodes) ? task.nodes : [];
    const agentIds = nodes.map((node) => node.role_id).filter(Boolean);
    const evaluation = evaluatorByTask.get(task.task_id);
    const taskSources = [taskSource];
    if (evaluation) taskSources.push(source('m3_report', `/evaluator/tasks/${evaluatorTasks.indexOf(evaluation)}`));
    if (roiSource) taskSources.push(roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/records'));
    records.push(makeRecord({
      type: 'task',
      id: `task:${task.task_id}`,
      taskId: task.task_id,
      agentIds,
      status: task.status ?? 'unknown',
      classification: 'synthetic',
      title: task.title ?? task.task_id,
      details: [
        `nodes=${nodes.length}`,
        `budget=${task.budget?.used_total ?? 'unknown'}/${task.budget?.total ?? 'unknown'}`,
        `saved=${task.efficiency?.saved_pct ?? 'unknown'}%`,
        `evaluator=${evaluation?.score ?? 'unknown'}`,
      ].join(' · '),
      metrics: {
        nodes: nodes.length,
        budget_used: task.budget?.used_total ?? null,
        budget_total: task.budget?.total ?? null,
        budget_pct: task.budget?.pct ?? null,
        saved_pct: task.efficiency?.saved_pct ?? null,
        max_running: task.max_running ?? null,
        evaluator_score: evaluation?.score ?? null,
      },
      sources: taskSources,
    }));

    nodes.forEach((node, nodeIndex) => {
      if (!isObject(node) || !node.node_id) return;
      const key = `${task.task_id}:${node.node_id}`;
      reportNodeKeys.add(key);
      const eventInfo = eventDurations.get(key);
      const sourcesForNode = [source('m3_report', `/tasks/${taskIndex}/nodes/${nodeIndex}`)];
      if (eventInfo) sourcesForNode.push(source('m3_events', null, { lines: [eventInfo.line] }));
      records.push(makeRecord({
        type: 'node',
        id: `node:${key}`,
        taskId: task.task_id,
        nodeId: node.node_id,
        agentId: node.role_id ?? eventInfo?.event.agent_id ?? null,
        status: node.status ?? eventInfo?.event.status ?? 'unknown',
        classification: 'synthetic',
        title: `${task.task_id} / ${node.node_id}`,
        details: [
          `tokens=${node.tokens_used ?? 'unknown'}`,
          `duration=${eventInfo?.event.duration_ms ?? 'unknown'} ms`,
          `context_files=${Array.isArray(node.context_files) ? node.context_files.length : 'unknown'}`,
        ].join(' · '),
        metrics: {
          tokens_used: node.tokens_used ?? null,
          duration_ms: eventInfo?.event.duration_ms ?? null,
          context_files: Array.isArray(node.context_files) ? node.context_files.length : null,
        },
        sources: sourcesForNode,
      }));
    });
  });

  for (const [key, info] of eventNodes.entries()) {
    if (reportNodeKeys.has(key)) continue;
    const event = info.event;
    records.push(makeRecord({
      type: 'node',
      id: `node:${key}`,
      taskId: event.task_id,
      nodeId: event.node_id,
      agentId: event.agent_id ?? null,
      status: event.status ?? 'unknown',
      classification: 'synthetic',
      title: `${event.task_id} / ${event.node_id} (M3 event-derived)`,
      details: [
        `event=${event.event ?? 'unknown'}`,
        `tokens=${event.tokens_used ?? 'unknown'}`,
        `duration=${event.duration_ms ?? 'unknown'} ms`,
      ].join(' · '),
      metrics: {
        tokens_used: event.tokens_used ?? null,
        duration_ms: event.duration_ms ?? null,
      },
      sources: [source('m3_events', null, { lines: [info.line] })],
    }));
  }

  if (Array.isArray(runtimeEvents)) {
    runtimeEvents.forEach((event, index) => {
      if (!isObject(event)) return;
      records.push(makeRecord({
        type: 'event',
        id: `runtime-event:${index + 1}`,
        taskId: event.task_id ?? null,
        nodeId: event.node_id ?? null,
        agentId: event.agent_id ?? null,
        status: event.malformed ? 'malformed' : event.status ?? event.event ?? 'unknown',
        classification: event.malformed ? 'unknown' : 'local',
        title: event.malformed ? 'Malformed runtime event' : `Runtime ${event.event ?? 'event'}`,
        details: event.malformed
          ? String(event.raw ?? '').slice(0, 240)
          : [
            `ts=${event.ts ?? 'unknown'}`,
            `duration=${event.duration_ms ?? 'unknown'} ms`,
            event.error ? `error=${event.error}` : '',
            event.handoff ? `handoff=${event.handoff}` : '',
          ].filter(Boolean).join(' · '),
        metrics: {
          duration_ms: event.duration_ms ?? null,
          tokens_used: event.tokens_used ?? null,
        },
        sources: [source('runtime_events', null, { lines: [index + 1] })],
      }));
    });
  }

  roiRecords.forEach((record, index) => {
    if (!isObject(record) || !record.id) return;
    const saved = isNumber(record.estimated_tokens) && record.estimated_tokens > 0 && isNumber(record.actual_tokens)
      ? round((record.estimated_tokens - record.actual_tokens) / record.estimated_tokens * 100)
      : null;
    records.push(makeRecord({
      type: 'roi',
      id: `roi:${record.id}`,
      taskId: record.task_id ?? null,
      agentId: record.agent_id ?? null,
      status: record.decision ?? 'unknown',
      classification: record.synthetic === false ? 'local' : 'synthetic',
      title: record.id,
      details: `estimated=${record.estimated_tokens ?? 'unknown'} · actual=${record.actual_tokens ?? 'unknown'} · saved=${saved ?? 'unknown'}%`,
      metrics: {
        estimated_tokens: record.estimated_tokens ?? null,
        actual_tokens: record.actual_tokens ?? null,
        saved_pct: saved,
      },
      sources: [roiSource(record, index)],
    }));
  });

  const repairCases = Array.isArray(report?.repairs?.cases) ? report.repairs.cases : [];
  repairCases.forEach((item, index) => {
    if (!isObject(item) || !item.fault_id) return;
    records.push(makeRecord({
      type: 'repair',
      id: `repair:${item.fault_id}`,
      taskId: report?.repairs?.task_id ?? null,
      status: item.repaired ? 'repaired' : item.detected ? 'detected' : 'injected',
      classification: 'synthetic',
      title: item.fault_id,
      details: `strategy=${item.strategy ?? 'unknown'} · evidence=${item.evidence ?? 'unknown'}`,
      metrics: {
        injected: item.injected ? 1 : 0,
        detected: item.detected ? 1 : 0,
        repaired: item.repaired ? 1 : 0,
      },
      sources: [source('m3_report', `/repairs/cases/${index}`)],
    }));
  });

  evaluatorTasks.forEach((evaluation, index) => {
    if (!isObject(evaluation) || !evaluation.task_id) return;
    records.push(makeRecord({
      type: 'evaluator',
      id: `evaluator:${evaluation.task_id}`,
      taskId: evaluation.task_id,
      status: evaluation.passed ? 'passed' : 'failed',
      classification: 'synthetic',
      title: `Evaluator ${evaluation.task_id}`,
      details: `score=${evaluation.score ?? 'unknown'} · grade=${evaluation.grade ?? 'unknown'} · failed_nodes=${evaluation.metrics?.failed_nodes ?? 'unknown'}`,
      metrics: {
        score: evaluation.score ?? null,
        failed_nodes: evaluation.metrics?.failed_nodes ?? null,
        recovery_failures: evaluation.metrics?.recovery_failures ?? null,
        saved_pct: evaluation.metrics?.saved_pct ?? null,
      },
      sources: [source('m3_report', `/evaluator/tasks/${index}`)],
    }));
  });

  const roleEntries = Array.isArray(report?.evaluator?.roles?.entries) ? report.evaluator.roles.entries : [];
  roleEntries.forEach((role, index) => {
    if (!isObject(role) || !role.role_id) return;
    records.push(makeRecord({
      type: 'role',
      id: `role:${role.role_id}`,
      agentId: role.role_id,
      status: role.active ? 'active' : 'inactive',
      classification: 'synthetic',
      title: role.role_id,
      details: `samples=${role.samples ?? 'unknown'} · score=${role.score ?? 'unknown'} · nodes_done=${role.nodes_done ?? 'unknown'} · tasks=${Array.isArray(role.task_ids) ? role.task_ids.join(',') || 'none' : 'unknown'}`,
      metrics: {
        samples: role.samples ?? null,
        score: role.score ?? null,
        tokens_used: role.tokens_used ?? null,
        nodes_done: role.nodes_done ?? null,
      },
      sources: [source('m3_report', `/evaluator/roles/entries/${index}`)],
    }));
  });

  const validationInputs = [
    { id: 'm3_validation', label: 'M3 validation', data: m3Validation, checksPath: '/checks', passedPath: '/passed', failedPath: '/failed' },
    { id: 'm4_spec_validation', label: 'M4 spec validation', data: m4Validation, checksPath: '/checks', passedPath: '/passed', failedPath: '/failed' },
  ];
  for (const item of validationInputs) {
    if (!isObject(item.data)) continue;
    records.push(makeRecord({
      type: 'validation',
      id: `validation:${item.id}`,
      status: item.data.ok === true ? 'passed' : item.data.ok === false ? 'failed' : 'unknown',
      classification: 'local',
      title: item.label,
      details: `stage=${item.data.stage ?? item.data.milestone ?? 'unknown'} · work_package=${item.data.work_package ?? 'unknown'}`,
      metrics: {
        checks: item.data.checks ?? null,
        passed: item.data.passed ?? (isNumber(item.data.checks) && isNumber(item.data.failed) ? item.data.checks - item.data.failed : null),
        failed: item.data.failed ?? null,
      },
      sources: [
        source(item.id),
        source(item.id, item.checksPath),
        ...(item.data.passed === undefined
          ? [source(item.id, item.checksPath), source(item.id, item.failedPath)]
          : [source(item.id, item.passedPath)]),
        source(item.id, item.failedPath),
      ],
    }));
  }

  const pressureRounds = Array.isArray(pressure?.rounds) ? pressure.rounds : [];
  pressureRounds.forEach((round, index) => {
    if (!isObject(round)) return;
    records.push(makeRecord({
      type: 'concurrency',
      id: `concurrency:round-${round.round ?? index + 1}`,
      status: round.rejected_ninth ? 'cap-enforced' : 'completed',
      classification: 'synthetic',
      title: `Scheduler pressure round ${round.round ?? index + 1}`,
      details: round.rejected_error ? `rejected_error=${round.rejected_error}` : 'No ninth-start rejection recorded.',
      metrics: {
        dispatched: round.dispatched ?? null,
        running_after: round.running_after ?? null,
        dispatch_ms: round.dispatch_ms ?? null,
        rss_mb: round.rss_mb ?? null,
        cpu_ms: round.cpu_ms ?? null,
      },
      sources: [source('pressure', `/rounds/${index}`)],
    }));
  });

  if (isObject(m4Full) && m4Full.task_id) {
    records.push(makeRecord({
      type: 'task',
      id: `task:${m4Full.task_id}`,
      taskId: m4Full.task_id,
      agentIds: Array.isArray(m4Full.roles) ? m4Full.roles.map((role) => role.role_id).filter(Boolean) : [],
      status: m4Full.completion?.task_status ?? 'unknown',
      classification: 'synthetic',
      title: 'M4 40-role full pilot',
      details: `roles=${m4Full.organization?.roles_planned ?? 'unknown'} · peak=${m4Full.completion?.peak_running ?? 'unknown'} · llm_calls=${m4Full.llm_calls ?? 'unknown'}`,
      metrics: {
        nodes: m4Full.completion?.total_nodes ?? null,
        budget_total: m4FullCard?.token_budget?.total ?? null,
        budget_used: 0,
        budget_pct: 0,
        max_running: m4Full.completion?.peak_running ?? null,
        roles_planned: m4Full.organization?.roles_planned ?? null,
        evaluator_score: null,
      },
      sources: [source('m4_full_report'), source('m4_full_card', '/token_budget/total')],
    }));
    (Array.isArray(m4Full.roles) ? m4Full.roles : []).forEach((role, index) => {
      if (!isObject(role) || !role.node_id) return;
      records.push(makeRecord({
        type: 'node',
        id: `node:${m4Full.task_id}:${role.node_id}`,
        taskId: m4Full.task_id,
        nodeId: role.node_id,
        agentId: role.role_id ?? null,
        status: role.status ?? 'unknown',
        classification: 'synthetic',
        title: `${m4Full.task_id} / ${role.node_id} / ${role.role_id ?? 'unknown'}`,
        details: `attempts=${role.attempts ?? 'unknown'} · queue_wait=${role.queue_wait_ms ?? 'unknown'} ms · context_files=${Array.isArray(role.context_files) ? role.context_files.length : 'unknown'}`,
        metrics: {
          attempts: role.attempts ?? null,
          queue_wait_ms: role.queue_wait_ms ?? null,
          context_files: Array.isArray(role.context_files) ? role.context_files.length : null,
          tokens_used: role.tokens_used ?? null,
        },
        sources: [source('m4_full_report', `/roles/${index}`)],
      }));
    });
  }

  if (Array.isArray(m4FullEvents)) {
    m4FullEvents.forEach((event, index) => {
      if (!isObject(event) || event.malformed) return;
      records.push(makeRecord({
        type: 'event',
        id: `m4-full-event:${index + 1}`,
        taskId: event.task_id ?? null,
        nodeId: event.node_id ?? null,
        agentId: event.agent_id ?? null,
        status: event.status ?? event.event ?? 'unknown',
        classification: 'synthetic',
        title: `M4 full ${event.event ?? 'event'}`,
        details: `at=${event.at ?? 'unknown'} · source=${event.execution_source ?? 'synthetic'}`,
        metrics: { duration_ms: event.duration_ms ?? null, tokens_used: event.tokens_used ?? null },
        sources: [source('m4_full_events', null, { lines: [index + 1] })],
      }));
    });
  }

  if (isObject(m4Verification)) {
    records.push(makeRecord({
      type: 'validation',
      id: 'validation:m4_full_pilot',
      status: m4Verification.ok === true ? 'passed' : 'failed',
      classification: 'local',
      title: 'M4 full pilot verification',
      details: 'Local synthetic verification only; no G4-R claim.',
      metrics: {
        checks: Array.isArray(m4Verification.checks) ? m4Verification.checks.length : null,
        passed: m4Verification.passed ?? null,
        failed: m4Verification.failed ?? null,
      },
      sources: [source('m4_full_verification', '/checks'), source('m4_full_verification', '/passed'), source('m4_full_verification', '/failed')],
    }));
  }

  if (isObject(m4Evaluator)) {
    records.push(makeRecord({
      type: 'evaluator',
      id: 'evaluator:M4-v2',
      status: m4Evaluator.summary?.scored_roles > 0 ? 'scored' : 'not-evaluated',
      classification: 'synthetic',
      title: 'M4 Evaluator v2 coverage',
      details: `roles=${m4Evaluator.summary?.total_roles ?? 'unknown'} · scored=${m4Evaluator.summary?.scored_roles ?? 'unknown'} · reason=no-real-sample`,
      metrics: {
        roles: m4Evaluator.summary?.total_roles ?? null,
        scored_roles: m4Evaluator.summary?.scored_roles ?? null,
        not_evaluated_roles: m4Evaluator.summary?.not_evaluated_roles ?? null,
        score: null,
      },
      sources: [source('m4_evaluator', '/summary')],
    }));
  }

  if (isObject(m4Sandbox)) {
    records.push(makeRecord({
      type: 'validation',
      id: 'validation:m4_sandbox',
      status: m4Sandbox.production_ready === true ? 'production-ready' : 'policy-only',
      classification: 'synthetic',
      title: 'M4 sandbox v3 boundary',
      details: `isolation=${m4Sandbox.isolation_level ?? 'unknown'} · os=${m4Sandbox.os_isolated ?? 'unknown'} · network=${m4Sandbox.network_isolated ?? 'unknown'} · file=${m4Sandbox.file_isolated ?? 'unknown'}`,
      metrics: {
        checks: m4Sandbox.summary?.total ?? null,
        passed: m4Sandbox.summary?.passed ?? null,
        failed: m4Sandbox.summary?.failed ?? null,
        production_ready: m4Sandbox.production_ready ?? null,
      },
      sources: [source('m4_sandbox', '/summary'), source('m4_sandbox', '/production_ready')],
    }));
  }

  if (Array.isArray(realEvents)) {
    realEvents.forEach((event, index) => {
      if (!isObject(event) || event.malformed) return;
      records.push(makeRecord({
        type: 'event',
        id: `real-import-event:${index + 1}`,
        taskId: event.task_id ?? null,
        nodeId: event.node_id ?? null,
        agentId: event.role_id ?? null,
        status: event.status ?? event.event ?? 'unknown',
        classification: 'local',
        title: `Real-host import ${event.event ?? 'event'}`,
        details: `execution_source=${event.execution_source ?? 'unknown'} · usage=${event.usage_source ?? event.source ?? 'unknown'} · metrics_complete=${event.metrics_complete ?? 'unknown'}`,
        metrics: { total_tokens: event.total_tokens ?? null, cost_usd: event.cost_usd ?? null, latency_ms: event.latency_ms ?? null },
        sources: [source('real_events', null, { lines: [index + 1] })],
      }));
    });
  }

  return records.sort(compareRecords);
}

export function buildSnapshot({ root = ROOT, generatedAt = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const loaded = Object.fromEntries(INPUT_DEFINITIONS.map((definition) => [definition.id, loadInput(resolvedRoot, definition)]));
  const inputs = INPUT_DEFINITIONS.map((definition) => loaded[definition.id].entry);
  const inputById = Object.fromEntries(inputs.map((item) => [item.id, item]));
  const report = loaded.m3_report.data;
  const m3Validation = loaded.m3_validation.data;
  const m4Validation = loaded.m4_spec_validation.data;
  const runtimeEvents = loaded.runtime_events.data;
  const m3Events = loaded.m3_events.data;
  const roiLedger = loaded.roi_ledger.data;
  const calibration = loaded.evaluator_calibration.data;
  const pressure = loaded.pressure.data;
  const m4FullCard = loaded.m4_full_card.data;
  const m4Full = loaded.m4_full_report.data;
  const m4FullEvents = loaded.m4_full_events.data;
  const m4Verification = loaded.m4_full_verification.data;
  const m4Evaluator = loaded.m4_evaluator.data;
  const m4Sandbox = loaded.m4_sandbox.data;
  const realEvents = loaded.real_events.data;
  const registryState = loaded.registry_runtime.data;

  const tasks = Array.isArray(report?.tasks) ? report.tasks.filter(isObject) : [];
  const taskNodes = tasks.flatMap((task) => Array.isArray(task.nodes) ? task.nodes.filter(isObject) : []);
  const eventSummary = Array.isArray(m3Events) ? summarizeEvents(m3Events) : null;
  const runtimeSummary = Array.isArray(runtimeEvents) ? summarizeEvents(runtimeEvents) : null;
  const realImportSummary = Array.isArray(realEvents) ? summarizeEvents(realEvents) : null;
  const eventDurations = eventDurationMap(m3Events);
  const eventNodes = eventNodeMap(m3Events);
  const validM3Events = Array.isArray(m3Events) ? m3Events.filter((event) => isObject(event) && !event.malformed) : [];
  const durations = validM3Events.map((event) => event.duration_ms).filter(isNumber);
  const roiRecords = Array.isArray(roiLedger)
    ? roiLedger.filter((record) => isObject(record) && !record.malformed)
    : Array.isArray(report?.roi?.records) ? report.roi.records.filter(isObject) : [];
  const roiFromLedger = Array.isArray(roiLedger);
  const roiSource = (record, index) => roiFromLedger
    ? source('roi_ledger', null, { lines: [index + 1] })
    : source('m3_report', `/roi/records/${index ?? 0}`);
  const records = buildRecords({ report, m3Events, runtimeEvents, roiRecords, roiFromLedger, roiSource, eventDurations, eventNodes, pressure, m3Validation, m4Validation, m4FullCard, m4Full, m4FullEvents, m4Verification, m4Evaluator, m4Sandbox, realEvents });

  const availableInputs = inputs.filter((item) => item.exists && item.parse_status === 'parsed').length;
  const missingInputs = inputs.filter((item) => !item.exists).length;
  const inputClassification = Object.fromEntries(['synthetic', 'local', 'real', 'unknown'].map((classification) => [
    classification,
    metric(
      inputs.filter((item) => item.classification === classification).length,
      classification,
      inputs.map((item) => source(item.id)),
      { formula: 'count(inputs grouped by classification)' },
    ),
  ]));

  const deliveryTaskMetric = tasks.length || loaded.m3_report.entry.parse_status !== 'parsed'
    ? metric(tasks.length || null, 'synthetic', [source('m3_report', '/tasks')], { formula: 'count(report.tasks)' })
    : unknownMetric([source('m3_report', '/tasks')], 'M3 report has no task array.');
  const observedTasksValue = eventSummary?.tasks ?? report?.observability?.tasks ?? null;
  const observedTasksSource = eventSummary
    ? source('m3_events', null, { formula: 'summarizeEvents(events).tasks' })
    : source('m3_report', '/observability/tasks');
  const deliveryNodesValue = tasks.length ? sumKnown(tasks.map((task) => task.planned_nodes ?? task.nodes?.length)) : null;
  const observedNodesValue = eventSummary?.nodes ?? report?.observability?.nodes ?? null;

  const budgetTotals = tasks.map((task) => task.budget?.total);
  const budgetUsed = tasks.map((task) => task.budget?.used_total);
  const budgetRemaining = tasks.map((task) => task.budget?.remaining);
  const aggregateBudgetTotal = sumKnown(budgetTotals);
  const aggregateBudgetUsed = sumKnown(budgetUsed);
  const aggregateBudgetRemaining = sumKnown(budgetRemaining);
  const budgetPct = aggregateBudgetTotal > 0 ? round(aggregateBudgetUsed / aggregateBudgetTotal * 100) : null;
  const taskBudgetMetrics = Object.fromEntries(tasks.filter((task) => task.task_id).map((task, index) => [
    task.task_id,
    {
      total: metric(task.budget?.total ?? null, 'synthetic', [source('m3_report', `/tasks/${index}/budget/total`)]),
      used: metric(task.budget?.used_total ?? null, 'synthetic', [source('m3_report', `/tasks/${index}/budget/used_total`)]),
      remaining: metric(task.budget?.remaining ?? null, 'synthetic', [source('m3_report', `/tasks/${index}/budget/remaining`)]),
      pct: metric(task.budget?.pct ?? null, 'synthetic', [source('m3_report', `/tasks/${index}/budget/pct`)], { unit: 'percent' }),
      status: metric(task.budget?.status ?? null, 'synthetic', [source('m3_report', `/tasks/${index}/budget/status`)]),
    },
  ]));

  const roiEstimated = sumKnown(roiRecords.map((item) => item.estimated_tokens));
  const roiActual = sumKnown(roiRecords.map((item) => item.actual_tokens));
  const roiSavedPct = roiEstimated > 0 ? round((roiEstimated - roiActual) / roiEstimated * 100) : null;
  const roiDecisions = countMap(roiRecords.map((item) => item.decision), 'synthetic', [roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/records')]);
  const roiReportSummary = report?.roi?.summary;
  const roiReportMatchesLedger = roiFromLedger && roiReportSummary
    ? roiReportSummary.total === roiRecords.length
      && roiReportSummary.estimated_tokens === roiEstimated
      && roiReportSummary.actual_tokens === roiActual
    : null;

  const calibrationEvaluation = calibration?.evaluation ?? report?.evaluator?.calibration?.evaluation;
  const pressureData = pressure ?? report?.pressure;
  const pressureSource = pressure ? source('pressure') : source('m3_report', '/pressure');
  const pressureRounds = Array.isArray(pressureData?.rounds) ? pressureData.rounds : [];

  const taskGateFailures = tasks.length
    ? sumKnown(tasks.map((task) => Array.isArray(task.gates?.failed) ? task.gates.failed.length : null))
    : null;
  const failedNodeCount = taskNodes.length
    ? taskNodes.filter((node) => ['failed', 'error', 'blocked'].includes(node.status)).length
    : null;
  const repairCases = Array.isArray(report?.repairs?.cases) ? report.repairs.cases : [];
  const unrepairedCases = repairCases.length
    ? repairCases.filter((item) => item.injected && !item.repaired).length
    : null;

  const metrics = {
    evidence: {
      inputs_total: metric(inputs.length, 'local', inputs.map((item) => source(item.id)), { formula: 'count(input manifest)' }),
      inputs_available: metric(availableInputs, 'local', inputs.map((item) => source(item.id)), { formula: 'count(parsed inputs)' }),
      inputs_missing: metric(missingInputs, 'unknown', inputs.filter((item) => !item.exists).map((item) => source(item.id)), { formula: 'count(missing inputs)' }),
      by_classification: inputClassification,
      real_inputs: metric(inputs.filter((item) => item.classification === 'real').length, 'local', inputs.map((item) => source(item.id)), { formula: 'count(inputs classified real)' }),
      m3_real_llm_calls: metric(report?.environment?.real_llm_calls ?? null, 'synthetic', [source('m3_report', '/environment/real_llm_calls')]),
      runtime_ready: metric(report?.summary?.runtime_ready ?? null, 'synthetic', [source('m3_report', '/summary/runtime_ready')]),
    },
    tasks: {
      delivery_tasks: deliveryTaskMetric,
      observed_tasks: metric(observedTasksValue, 'synthetic', [observedTasksSource], {
        formula: eventSummary ? 'summarizeEvents(events).tasks' : 'report.observability.tasks',
      }),
      by_status: taskNodes.length || tasks.length
        ? countMap(tasks.map((task) => task.status), 'synthetic', [source('m3_report', '/tasks')])
        : {},
    },
    nodes: {
      delivery_nodes: metric(deliveryNodesValue, 'synthetic', [source('m3_report', '/tasks')], { formula: 'sum(task.planned_nodes)' }),
      observed_nodes: metric(observedNodesValue, 'synthetic', [eventSummary ? source('m3_events') : source('m3_report', '/observability/nodes')], {
        formula: eventSummary ? 'summarizeEvents(events).nodes' : 'report.observability.nodes',
      }),
      by_status: taskNodes.length
        ? countMap(taskNodes.map((node) => node.status), 'synthetic', [source('m3_report', '/tasks')])
        : {},
      active_agents: metric(report?.evaluator?.roles?.active_roles ?? null, 'synthetic', [source('m3_report', '/evaluator/roles/active_roles')]),
      inactive_agents: metric(report?.evaluator?.roles?.inactive_roles ?? null, 'synthetic', [source('m3_report', '/evaluator/roles/inactive_roles')]),
    },
    status: {
      tasks: countMap(tasks.map((task) => task.status), 'synthetic', [source('m3_report', '/tasks')]),
      nodes: countMap(taskNodes.map((node) => node.status), 'synthetic', [source('m3_report', '/tasks')]),
      m3_events: eventSummary
        ? countMap(Object.entries(eventSummary.by_status).flatMap(([status, count]) => Array(count).fill(status)), 'synthetic', [source('m3_events')], { formula: 'summarizeEvents(events).by_status' })
        : {},
      runtime_events: runtimeSummary
        ? countMap(Object.entries(runtimeSummary.by_status).flatMap(([status, count]) => Array(count).fill(status)), 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).by_status' })
        : {},
    },
    failures: {
      m3_validation_failed_checks: metric(m3Validation?.failed ?? null, 'local', [source('m3_validation', '/failed')]),
      m4_spec_failed_checks: metric(m4Validation?.failed ?? null, 'local', [source('m4_spec_validation', '/failed')]),
      task_gate_failures: metric(taskGateFailures, 'synthetic', [source('m3_report', '/tasks')], { formula: 'sum(task.gates.failed.length)' }),
      failed_nodes: metric(failedNodeCount, 'synthetic', [source('m3_report', '/tasks')], { formula: 'count(node.status in failed,error,blocked)' }),
      repair_unrecovered: metric(unrepairedCases, 'synthetic', [source('m3_report', '/repairs/cases')], { formula: 'count(injected && !repaired)' }),
      m3_event_failures: metric(eventSummary?.failures ?? null, 'synthetic', [source('m3_events')], { formula: 'summarizeEvents(events).failures' }),
      runtime_event_failures: runtimeSummary
        ? metric(runtimeSummary.failures, 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).failures' })
        : unknownMetric([source('runtime_events')], 'Runtime event input is missing or unreadable.'),
      expected_negative_security_blocks: metric(report?.gates?.negative_security?.gate_status === 'blocked' ? 1 : null, 'synthetic', [source('m3_report', '/gates/negative_security/gate_status')], {
        formula: '1 when negative-control security gate is blocked',
        note: 'Expected negative control, not an unresolved delivery failure.',
      }),
    },
    duration: {
      m3_samples: metric(durations.length || null, 'synthetic', [source('m3_events')], { formula: 'count(events with numeric duration_ms)' }),
      m3_avg_ms: metric(eventSummary?.avg_duration_ms ?? report?.observability?.avg_duration_ms ?? null, 'synthetic', [eventSummary ? source('m3_events') : source('m3_report', '/observability/avg_duration_ms')], {
        formula: 'summarizeEvents(events).avg_duration_ms',
        unit: 'ms',
      }),
      m3_min_ms: metric(durations.length ? Math.min(...durations) : null, 'synthetic', [source('m3_events')], { formula: 'min(duration_ms)', unit: 'ms' }),
      m3_max_ms: metric(durations.length ? Math.max(...durations) : null, 'synthetic', [source('m3_events')], { formula: 'max(duration_ms)', unit: 'ms' }),
      m3_p95_ms: metric(nearestRankPercentile(durations, 95), 'synthetic', [source('m3_events')], { formula: 'nearest-rank p95(duration_ms)', unit: 'ms' }),
      runtime_avg_ms: runtimeSummary?.avg_duration_ms !== undefined
        ? metric(runtimeSummary.avg_duration_ms, 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).avg_duration_ms', unit: 'ms' })
        : unknownMetric([source('runtime_events')], 'Runtime event input is missing or has no duration samples.'),
      dispatch_p95_ms: metric(pressureData?.dispatch_p95_ms ?? null, 'synthetic', [pressureSource ? { ...pressureSource, pointer: pressure ? '/dispatch_p95_ms' : '/pressure/dispatch_p95_ms' } : source('m3_report', '/pressure/dispatch_p95_ms')], { unit: 'ms' }),
    },
    budget: {
      total_tokens: metric(aggregateBudgetTotal, 'synthetic', [source('m3_report', '/tasks')], { formula: 'sum(task.budget.total)' }),
      used_tokens: metric(aggregateBudgetUsed, 'synthetic', [source('m3_report', '/tasks')], { formula: 'sum(task.budget.used_total)' }),
      remaining_tokens: metric(aggregateBudgetRemaining, 'synthetic', [source('m3_report', '/tasks')], { formula: 'sum(task.budget.remaining)' }),
      used_pct: metric(budgetPct, 'synthetic', [source('m3_report', '/tasks')], { formula: 'used_tokens / total_tokens * 100', unit: 'percent' }),
      thresholds: metric(Array.isArray(report?.budget?.thresholds) ? report.budget.thresholds.map((item) => item.pct) : null, 'synthetic', [source('m3_report', '/budget/thresholds')], { unit: 'percent' }),
      by_task: taskBudgetMetrics,
    },
    roi: {
      records: metric(roiRecords.length || null, 'synthetic', [roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/records')], { formula: 'count(ROI records)' }),
      estimated_tokens: metric(roiEstimated, 'synthetic', [roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/records')], { formula: 'sum(estimated_tokens)' }),
      actual_tokens: metric(roiActual, 'synthetic', [roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/records')], { formula: 'sum(actual_tokens)' }),
      saved_pct: metric(roiSavedPct, 'synthetic', [roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/records')], { formula: '(estimated - actual) / estimated * 100', unit: 'percent' }),
      by_decision: roiDecisions,
      report_matches_ledger: metric(roiReportMatchesLedger, 'local', [source('roi_ledger'), source('m3_report', '/roi/summary')], {
        formula: 'ledger count/estimated/actual equal report summary',
      }),
      all_synthetic: metric(roiRecords.length ? roiRecords.every((item) => item.synthetic !== false) : null, 'synthetic', [roiFromLedger ? source('roi_ledger') : source('m3_report', '/roi/summary/all_synthetic')]),
    },
    evaluator: {
      tasks: metric(Array.isArray(report?.evaluator?.tasks) ? report.evaluator.tasks.length : null, 'synthetic', [source('m3_report', '/evaluator/tasks')], { formula: 'count(evaluator tasks)' }),
      all_passed: metric(report?.evaluator?.all_tasks_passed ?? null, 'synthetic', [source('m3_report', '/evaluator/all_tasks_passed')]),
      active_roles: metric(report?.evaluator?.roles?.active_roles ?? null, 'synthetic', [source('m3_report', '/evaluator/roles/active_roles')]),
      inactive_roles: metric(report?.evaluator?.roles?.inactive_roles ?? null, 'synthetic', [source('m3_report', '/evaluator/roles/inactive_roles')]),
      healthy_score: metric(calibration?.healthy_score ?? report?.evaluator?.calibration?.healthy_score ?? null, 'synthetic', [calibration ? source('evaluator_calibration', '/healthy_score') : source('m3_report', '/evaluator/calibration/healthy_score')]),
      degraded_score: metric(calibrationEvaluation?.score ?? report?.evaluator?.calibration?.degraded_score ?? null, 'synthetic', [calibration ? source('evaluator_calibration', '/evaluation/score') : source('m3_report', '/evaluator/calibration/degraded_score')]),
      calibration_delta: metric(calibration?.delta ?? report?.evaluator?.calibration?.delta ?? null, 'synthetic', [calibration ? source('evaluator_calibration', '/delta') : source('m3_report', '/evaluator/calibration/delta')]),
      by_task: Object.fromEntries((Array.isArray(report?.evaluator?.tasks) ? report.evaluator.tasks : []).filter((item) => item.task_id).map((item, index) => [
        item.task_id,
        metric(item.score ?? null, 'synthetic', [source('m3_report', `/evaluator/tasks/${index}/score`)]),
      ])),
    },
    concurrency: {
      certified: metric(pressureData?.certified ?? report?.summary?.certified_concurrency ?? null, 'synthetic', [pressure ? source('pressure', '/certified') : source('m3_report', '/summary/certified_concurrency')]),
      soft: metric(pressureData?.soft ?? null, 'synthetic', [pressure ? source('pressure', '/soft') : source('m3_report', '/pressure/soft')]),
      hard: metric(pressureData?.hard ?? null, 'synthetic', [pressure ? source('pressure', '/hard') : source('m3_report', '/pressure/hard')]),
      hard_limit_exercised: metric(pressureData?.hard_limit_exercised ?? null, 'synthetic', [pressure ? source('pressure', '/hard_limit_exercised') : source('m3_report', '/pressure/hard_limit_exercised')]),
      max_running_delivery: metric(maxKnown(tasks.map((task) => task.max_running)), 'synthetic', [source('m3_report', '/tasks')], { formula: 'max(task.max_running)' }),
      pressure_rounds: metric(pressureRounds.length || null, 'synthetic', [pressure ? source('pressure', '/rounds') : source('m3_report', '/pressure/rounds')], { formula: 'count(pressure rounds)' }),
      rejected_ninth_rounds: metric(pressureRounds.length ? pressureRounds.filter((item) => item.rejected_ninth).length : null, 'synthetic', [pressure ? source('pressure', '/rounds') : source('m3_report', '/pressure/rounds')], { formula: 'count(round.rejected_ninth)' }),
      peak_rss_mb: metric(pressureData?.peak_rss_mb ?? null, 'synthetic', [pressure ? source('pressure', '/peak_rss_mb') : source('m3_report', '/pressure/peak_rss_mb')], { unit: 'MB' }),
    },
    validation: {
      m3_checks: metric(m3Validation?.checks ?? null, 'local', [source('m3_validation', '/checks')]),
      m3_passed: metric(m3Validation?.passed ?? null, 'local', [source('m3_validation', '/passed')]),
      m3_failed: metric(m3Validation?.failed ?? null, 'local', [source('m3_validation', '/failed')]),
      m4_spec_checks: metric(m4Validation?.checks ?? null, 'local', [source('m4_spec_validation', '/checks')]),
      m4_spec_passed: metric(
        m4Validation?.passed ?? (isNumber(m4Validation?.checks) && isNumber(m4Validation?.failed) ? m4Validation.checks - m4Validation.failed : null),
        'local',
        [source('m4_spec_validation', '/checks'), source('m4_spec_validation', '/failed')],
        { formula: m4Validation?.passed === undefined ? 'checks - failed' : undefined },
      ),
      m4_spec_failed: metric(m4Validation?.failed ?? null, 'local', [source('m4_spec_validation', '/failed')]),
    },
    m4: {
      roles_planned: metric(m4Full?.organization?.roles_planned ?? null, 'synthetic', [source('m4_full_report', '/organization/roles_planned')]),
      completed_nodes: metric(m4Full?.completion?.completed_nodes ?? null, 'synthetic', [source('m4_full_report', '/completion/completed_nodes')]),
      first_dispatch: metric(m4Full?.first_dispatch?.count ?? null, 'synthetic', [source('m4_full_report', '/first_dispatch/count')]),
      ninth_rejected: metric(m4Full?.ninth_start_rejection?.ok === false ? true : null, 'synthetic', [source('m4_full_report', '/ninth_start_rejection/ok')], { formula: 'ninth_start_rejection.ok === false' }),
      peak_running: metric(m4Full?.completion?.peak_running ?? null, 'synthetic', [source('m4_full_report', '/completion/peak_running')]),
      failure_recovered: metric(m4Full?.completion?.recovered ?? null, 'synthetic', [source('m4_full_report', '/completion/recovered')]),
      verification_passed: metric(m4Verification?.passed ?? null, 'local', [source('m4_full_verification', '/passed')]),
      verification_failed: metric(m4Verification?.failed ?? null, 'local', [source('m4_full_verification', '/failed')]),
      hard_configuration: metric(m4Full?.m4_hard_configuration ?? null, 'synthetic', [source('m4_full_report', '/m4_hard_configuration')]),
      hard_16_certified: metric(m4Full?.hard_16_certified ?? null, 'synthetic', [source('m4_full_report', '/hard_16_certified')]),
      registry_probe_accepted: metric(m4Full?.hard_configuration_probe?.accepted_count ?? null, 'synthetic', [source('m4_full_report', '/hard_configuration_probe/accepted_count')]),
      registry_probe_rejected: metric(m4Full?.hard_configuration_probe?.rejected?.code ?? null, 'synthetic', [source('m4_full_report', '/hard_configuration_probe/rejected/code')]),
      real_import_events: metric(realImportSummary?.total ?? null, 'local', [source('real_events')], { formula: 'summarizeEvents(events).total' }),
      real_import_usage_complete: metric(Array.isArray(realEvents) && realEvents.length ? realEvents.every((event) => event.metrics_complete === true) : null, 'local', [source('real_events')], { formula: 'all(events.metrics_complete === true)' }),
      evaluator_scored_roles: metric(m4Evaluator?.summary?.scored_roles ?? null, 'synthetic', [source('m4_evaluator', '/summary/scored_roles')]),
      evaluator_not_evaluated_roles: metric(m4Evaluator?.summary?.not_evaluated_roles ?? null, 'synthetic', [source('m4_evaluator', '/summary/not_evaluated_roles')]),
      sandbox_os_isolated: metric(m4Sandbox?.os_isolated ?? null, 'synthetic', [source('m4_sandbox', '/os_isolated')]),
      sandbox_production_ready: metric(m4Sandbox?.production_ready ?? null, 'synthetic', [source('m4_sandbox', '/production_ready')]),
      registry_runtime_ready: metric(Array.isArray(registryState?.roles) ? registryState.roles.filter((role) => role.runtime_ready).length : null, 'local', [source('registry_runtime', '/roles')], { formula: 'count(role.runtime_ready)' }),
    },
    runtime_events: {
      total: runtimeSummary
        ? metric(runtimeSummary.total, 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).total' })
        : unknownMetric([source('runtime_events')], 'Runtime event input is missing or unreadable.'),
      tasks: runtimeSummary
        ? metric(runtimeSummary.tasks, 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).tasks' })
        : unknownMetric([source('runtime_events')], 'Runtime event input is missing or unreadable.'),
      nodes: runtimeSummary
        ? metric(runtimeSummary.nodes, 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).nodes' })
        : unknownMetric([source('runtime_events')], 'Runtime event input is missing or unreadable.'),
      malformed: runtimeSummary
        ? metric(runtimeSummary.malformed, 'local', [source('runtime_events')], { formula: 'summarizeEvents(events).malformed' })
        : unknownMetric([source('runtime_events')], 'Runtime event input is missing or unreadable.'),
    },
  };

  const limitations = [];
  if (Array.isArray(report?.limitations)) limitations.push(...report.limitations);
  if (Array.isArray(m3Validation?.limitations)) limitations.push(...m3Validation.limitations);
  if (Array.isArray(m4Full?.limitations)) limitations.push(...m4Full.limitations);
  if (isObject(m4Evaluator)) limitations.push('M4 Evaluator v2 的 40 个角色均为 no-real-sample；score 保持 null，不强制评分。');
  if (isObject(m4Sandbox)) limitations.push('M4 sandbox-v3 仅为 policy-only；OS、文件与网络隔离均未验证，production_ready=false。');
  if (Array.isArray(realEvents) && realEvents.length) limitations.push('state/real/events.jsonl 是 operator-attested 的角色报告导入，usage 不可用，不等同于真实 LLM 计量或业务验收。');
  if (!inputById.runtime_events.exists) {
    limitations.push('state/events.jsonl 缺失：runtime 任务、节点、失败与时长指标显示 unknown，不填 0。');
  } else if (inputById.runtime_events.parse_status !== 'parsed') {
    limitations.push('state/events.jsonl 无法解析：runtime 指标显示 unknown。');
  }
  for (const input of inputs) {
    if (input.exists && input.parse_status !== 'parsed') {
      limitations.push(`${input.path} 无法解析（${input.error_code}）：相关指标显示 unknown。`);
    }
  }
  limitations.push('classification=local 仅表示本机执行证据，不等同于真实 LLM、生产环境或真实计费。');
  limitations.push('页面是离线证据快照；不会请求 snapshot.json、CDN 或任何网络资源。');
  limitations.push('M3 节点时长来自本地合成调度事件，不是真实 Agent 端到端业务时长。');

  const snapshot = {
    schema: SCHEMA,
    work_package: 'WP-M4-06',
    generated_at: new Date(generatedAt).toISOString(),
    generator: 'tools/dashboard.mjs',
    inputs,
    metrics,
    records,
    filters: {
      task_id: 'exact match; task records also match when an agent_id belongs to the task',
      agent_id: 'exact match against agent_id or task agent_ids',
      status: 'exact match',
      search: 'case-insensitive substring over the complete record',
    },
    limitations: [...new Set(limitations)],
  };

  return snapshot;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatMetricValue(item) {
  if (!item || item.availability === 'unknown' || item.value === null || item.value === undefined) return 'unknown';
  if (typeof item.value === 'boolean') return item.value ? '是' : '否';
  if (Array.isArray(item.value)) return item.value.join(' / ');
  if (typeof item.value === 'number') {
    const formatted = Number.isInteger(item.value) ? item.value.toLocaleString('en-US') : item.value.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return item.unit ? `${formatted} ${item.unit}` : formatted;
  }
  return String(item.value);
}

function badge(classification) {
  const safe = ['synthetic', 'local', 'real', 'unknown'].includes(classification) ? classification : 'unknown';
  return `<span class="badge ${safe}">${safe}</span>`;
}

function metricCard(label, item, note = '') {
  return `<article class="metric-card">
    <div class="metric-label">${escapeHtml(label)}</div>
    <div class="metric-value ${item?.availability === 'unknown' ? 'unknown' : ''}">${escapeHtml(formatMetricValue(item))}</div>
    <div class="metric-meta">${badge(item?.classification ?? 'unknown')}${note ? ` · ${escapeHtml(note)}` : ''}</div>
    <div class="source" title="${escapeHtml(item?.sources?.map(sourceLabel).join(' | ') ?? '')}">${escapeHtml(item?.sources?.map(sourceLabel).join(' | ') || 'source unknown')}</div>
  </article>`;
}

function renderInputRows(snapshot) {
  return snapshot.inputs.map((input) => `<tr>
    <td><code>${escapeHtml(input.id)}</code></td>
    <td><code>${escapeHtml(input.path)}</code><div class="source">${escapeHtml(input.note)}</div></td>
    <td>${input.exists ? badge(input.classification) : badge('unknown')}</td>
    <td>${escapeHtml(input.exists ? input.parse_status : 'missing')}</td>
    <td>${input.sha256 ? `<code class="hash">${escapeHtml(input.sha256)}</code>` : '<span class="unknown">unknown</span>'}</td>
  </tr>`).join('\n');
}

function renderTaskRows(snapshot) {
  const rows = snapshot.records.filter((record) => record.record_type === 'task');
  if (!rows.length) return '<tr><td colspan="8" class="unknown">unknown — 无可用任务证据</td></tr>';
  return rows.map((record) => `<tr>
    <td><code>${escapeHtml(record.task_id)}</code><div class="source">${escapeHtml(record.title)}</div></td>
    <td>${escapeHtml(record.status)}</td>
    <td>${escapeHtml(record.metrics.nodes ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.budget_used ?? 'unknown')} / ${escapeHtml(record.metrics.budget_total ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.budget_pct ?? 'unknown')}%</td>
    <td>${escapeHtml(record.metrics.saved_pct ?? 'unknown')}%</td>
    <td>${escapeHtml(record.metrics.max_running ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.evaluator_score ?? 'unknown')}</td>
  </tr>`).join('\n');
}

function renderBudgetRows(snapshot) {
  const entries = Object.entries(snapshot.metrics.budget.by_task);
  if (!entries.length) return '<tr><td colspan="6" class="unknown">unknown — 无可用预算证据</td></tr>';
  return entries.map(([taskId, item]) => {
    const pct = isNumber(item.pct.value) ? Math.max(0, Math.min(100, item.pct.value)) : 0;
    return `<tr>
      <td><code>${escapeHtml(taskId)}</code></td>
      <td>${escapeHtml(formatMetricValue(item.total))}</td>
      <td>${escapeHtml(formatMetricValue(item.used))}</td>
      <td>${escapeHtml(formatMetricValue(item.remaining))}</td>
      <td>${escapeHtml(formatMetricValue(item.pct))}</td>
      <td><div class="bar"><span style="width:${pct}%"></span></div></td>
    </tr>`;
  }).join('\n');
}

function renderEvaluatorRows(snapshot) {
  const rows = snapshot.records.filter((record) => record.record_type === 'evaluator');
  if (!rows.length) return '<tr><td colspan="6" class="unknown">unknown — 无可用 Evaluator 证据</td></tr>';
  return rows.map((record) => `<tr>
    <td><code>${escapeHtml(record.task_id)}</code></td>
    <td>${escapeHtml(record.status)}</td>
    <td>${escapeHtml(record.metrics.score ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.failed_nodes ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.recovery_failures ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.saved_pct ?? 'unknown')}%</td>
  </tr>`).join('\n');
}

function renderPressureRows(snapshot) {
  const rows = snapshot.records.filter((record) => record.record_type === 'concurrency');
  if (!rows.length) return '<tr><td colspan="6" class="unknown">unknown — 无可用并发画像</td></tr>';
  return rows.map((record) => `<tr>
    <td>${escapeHtml(record.record_id.split(':').pop())}</td>
    <td>${escapeHtml(record.metrics.dispatched ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.running_after ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.dispatch_ms ?? 'unknown')} ms</td>
    <td>${escapeHtml(record.metrics.rss_mb ?? 'unknown')} MB</td>
    <td>${escapeHtml(record.status)}</td>
  </tr>`).join('\n');
}

function renderValidationRows(snapshot) {
  const rows = snapshot.records.filter((record) => record.record_type === 'validation');
  if (!rows.length) return '<tr><td colspan="5" class="unknown">unknown — 无可用验证证据</td></tr>';
  return rows.map((record) => `<tr>
    <td>${escapeHtml(record.title)}</td>
    <td>${badge(record.classification)}</td>
    <td>${escapeHtml(record.status)}</td>
    <td>${escapeHtml(record.metrics.checks ?? 'unknown')}</td>
    <td>${escapeHtml(record.metrics.passed ?? 'unknown')} / ${escapeHtml(record.metrics.failed ?? 'unknown')} failed</td>
  </tr>`).join('\n');
}

function serializeForScript(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

const BROWSER_SCRIPT = String.raw`'use strict';

function filterRecords(records, filters) {
  const options = filters || {};
  const taskId = String(options.task_id || '').trim();
  const agentId = String(options.agent_id || '').trim();
  const status = String(options.status || '').trim();
  const query = String(options.search || '').trim().toLowerCase();
  return records.filter(function (record) {
    if (taskId && record.task_id !== taskId) return false;
    if (agentId && record.agent_id !== agentId && !(Array.isArray(record.agent_ids) && record.agent_ids.includes(agentId))) return false;
    if (status && record.status !== status) return false;
    if (query && !JSON.stringify(record).toLowerCase().includes(query)) return false;
    return true;
  });
}

function uniqueSorted(values) {
  return Array.from(new Set(values.filter(Boolean))).sort(function (a, b) {
    return String(a).localeCompare(String(b));
  });
}

function sourceLabel(source) {
  if (!source) return 'unknown';
  var pointer = source.pointer ? ' ' + source.pointer : '';
  var lines = source.lines ? ' lines ' + source.lines.join(',') : '';
  return source.path + pointer + lines;
}

function initDashboard() {
  var snapshot = JSON.parse(document.getElementById('dashboard-data').textContent);
  var records = snapshot.records;
  var taskSelect = document.getElementById('filter-task');
  var agentSelect = document.getElementById('filter-agent');
  var statusSelect = document.getElementById('filter-status');
  var searchInput = document.getElementById('search');
  var tbody = document.getElementById('record-rows');
  var count = document.getElementById('result-count');

  function fillSelect(select, values, allLabel) {
    var all = document.createElement('option');
    all.value = '';
    all.textContent = allLabel;
    select.appendChild(all);
    values.forEach(function (value) {
      var option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    });
  }

  fillSelect(taskSelect, uniqueSorted(records.map(function (record) { return record.task_id; })), '全部 task_id');
  fillSelect(agentSelect, uniqueSorted(records.flatMap(function (record) {
    return [record.agent_id].concat(record.agent_ids || []);
  })), '全部 agent_id');
  fillSelect(statusSelect, uniqueSorted(records.map(function (record) { return record.status; })), '全部 status');

  function appendCell(row, text, className) {
    var cell = document.createElement('td');
    cell.textContent = text === null || text === undefined || text === '' ? 'unknown' : String(text);
    if (className) cell.className = className;
    row.appendChild(cell);
  }

  function applyFilters() {
    var filtered = filterRecords(records, {
      task_id: taskSelect.value,
      agent_id: agentSelect.value,
      status: statusSelect.value,
      search: searchInput.value
    });
    tbody.replaceChildren();
    filtered.forEach(function (record) {
      var row = document.createElement('tr');
      row.setAttribute('data-record-type', record.record_type);
      appendCell(row, record.record_type);
      appendCell(row, record.task_id);
      appendCell(row, record.node_id);
      appendCell(row, record.agent_id || (record.agent_ids.length ? record.agent_ids.length + ' agents' : null));
      appendCell(row, record.status);
      appendCell(row, record.classification);
      appendCell(row, record.title + (record.details ? ' · ' + record.details : ''));
      appendCell(row, record.sources.map(sourceLabel).join(' | '), 'source');
      tbody.appendChild(row);
    });
    if (!filtered.length) {
      var row = document.createElement('tr');
      var cell = document.createElement('td');
      cell.colSpan = 8;
      cell.className = 'empty';
      cell.textContent = '无匹配记录';
      row.appendChild(cell);
      tbody.appendChild(row);
    }
    count.textContent = '显示 ' + filtered.length + ' / ' + records.length + ' 条记录';
  }

  taskSelect.addEventListener('change', applyFilters);
  agentSelect.addEventListener('change', applyFilters);
  statusSelect.addEventListener('change', applyFilters);
  searchInput.addEventListener('input', applyFilters);
  document.getElementById('reset-filters').addEventListener('click', function () {
    taskSelect.value = '';
    agentSelect.value = '';
    statusSelect.value = '';
    searchInput.value = '';
    applyFilters();
  });
  applyFilters();
}

globalThis.__dashboardTest = { filterRecords: filterRecords };
if (typeof document !== 'undefined' && document.getElementById) initDashboard();`;

export function renderHtml(snapshot) {
  const m = snapshot.metrics;
  const missingRuntime = snapshot.inputs.find((item) => item.id === 'runtime_events' && !item.exists);
  const cards = [
    metricCard('交付任务', m.tasks.delivery_tasks, 'M3 report'),
    metricCard('事件任务', m.tasks.observed_tasks, '含故障实验室'),
    metricCard('交付节点', m.nodes.delivery_nodes, 'M3 report'),
    metricCard('节点平均时长', m.duration.m3_avg_ms, '合成调度'),
    metricCard('预算使用', m.budget.used_tokens, `总计 ${formatMetricValue(m.budget.total_tokens)}`),
    metricCard('ROI 节省', m.roi.saved_pct, '合成估算'),
    metricCard('认证并发', m.concurrency.certified, '非 LLM 负载'),
    metricCard('Runtime 事件', m.runtime_events.total, missingRuntime ? '输入缺失' : '本机事件'),
  ].join('\n');
  const m4Cards = [
    metricCard('满编角色进入计划', m.m4.roles_planned, '40/40 角色，非 40 并发'),
    metricCard('首批派发 / 峰值运行', m.m4.first_dispatch, `峰值 ${formatMetricValue(m.m4.peak_running)}；第 9 个拒绝：${formatMetricValue(m.m4.ninth_rejected)}`),
    metricCard('满编节点完成', m.m4.completed_nodes, '40/40 done'),
    metricCard('满编验证', m.m4.verification_passed, `${formatMetricValue(m.m4.verification_failed)} failed`),
    metricCard('失败恢复', m.m4.failure_recovered, '显式 synthetic recovery'),
    metricCard('hard 配置探针', m.m4.hard_configuration, `接受 ${formatMetricValue(m.m4.registry_probe_accepted)}；拒绝码 ${formatMetricValue(m.m4.registry_probe_rejected)}`),
    metricCard('hard 16 认证', m.m4.hard_16_certified, '未认证；Task Card/Graph 仍封顶 8'),
    metricCard('Registry runtime_ready', m.m4.registry_runtime_ready, '真实宿主证据门控'),
    metricCard('Evaluator 已评分角色', m.m4.evaluator_scored_roles, `${formatMetricValue(m.m4.evaluator_not_evaluated_roles)} 个 no-real-sample`),
    metricCard('真实报告导入事件', m.m4.real_import_events, `usage 完整：${formatMetricValue(m.m4.real_import_usage_complete)}`),
    metricCard('沙箱 OS 隔离', m.m4.sandbox_os_isolated, 'policy-only，不是 OS 边界'),
    metricCard('沙箱生产就绪', m.m4.sandbox_production_ready, '高危逃逸未验证'),
  ].join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>CodeForge · WP-M4-06 观测看板</title>
  <style>
    :root {
      --bg: #08111f;
      --panel: #101d30;
      --panel-2: #14243a;
      --line: #243a55;
      --text: #e8f0fb;
      --muted: #91a6bf;
      --cyan: #55d6d2;
      --blue: #75a7ff;
      --amber: #f2bd66;
      --red: #ff7e86;
      --green: #77d9a5;
      --radius: 16px;
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      background: radial-gradient(circle at 15% -10%, #173556 0, transparent 38%), var(--bg);
      color: var(--text);
      font: 14px/1.55 Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      min-width: 320px;
    }
    a { color: var(--cyan); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code, .mono { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; }
    .hero {
      padding: 42px clamp(20px, 5vw, 72px) 30px;
      border-bottom: 1px solid var(--line);
      background: linear-gradient(120deg, rgba(21, 52, 83, .72), rgba(8, 17, 31, .2));
    }
    .eyebrow { color: var(--cyan); letter-spacing: .16em; text-transform: uppercase; font-size: 12px; font-weight: 700; }
    h1 { margin: 10px 0 8px; font-size: clamp(28px, 4.6vw, 52px); line-height: 1.08; letter-spacing: -.035em; }
    h2 { margin: 0 0 6px; font-size: 21px; letter-spacing: -.015em; }
    h3 { margin: 0 0 10px; font-size: 15px; }
    p { margin: 0; }
    .subtitle { color: var(--muted); max-width: 900px; font-size: 15px; }
    .hero-meta { display: flex; flex-wrap: wrap; gap: 10px 18px; margin-top: 22px; color: var(--muted); font-size: 12px; }
    .nav { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 20px; }
    .nav a { padding: 7px 11px; border: 1px solid var(--line); border-radius: 999px; background: rgba(16, 29, 48, .7); }
    main { width: min(1480px, 100%); margin: 0 auto; padding: 26px clamp(16px, 4vw, 56px) 56px; }
    .notice {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 12px;
      padding: 16px 18px;
      margin-bottom: 22px;
      border: 1px solid rgba(242, 189, 102, .38);
      border-radius: var(--radius);
      background: rgba(242, 189, 102, .08);
    }
    .notice strong { color: var(--amber); }
    .notice p { color: #d9c9aa; }
    .legend { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; color: var(--muted); font-size: 12px; }
    .badge { display: inline-flex; align-items: center; border-radius: 999px; padding: 2px 8px; font-size: 11px; font-weight: 700; letter-spacing: .02em; border: 1px solid; white-space: nowrap; }
    .badge.synthetic { color: #ffd58c; border-color: rgba(242, 189, 102, .45); background: rgba(242, 189, 102, .1); }
    .badge.local { color: #9fc1ff; border-color: rgba(117, 167, 255, .45); background: rgba(117, 167, 255, .1); }
    .badge.real { color: #96e8b9; border-color: rgba(119, 217, 165, .45); background: rgba(119, 217, 165, .1); }
    .badge.unknown { color: #c0ccda; border-color: rgba(192, 204, 218, .35); background: rgba(192, 204, 218, .08); }
    .section { margin-top: 30px; scroll-margin-top: 18px; }
    .section-head { display: flex; justify-content: space-between; align-items: end; gap: 18px; margin-bottom: 13px; }
    .section-head p { color: var(--muted); font-size: 12px; }
    .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
    .grid.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric-card, .panel {
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: linear-gradient(145deg, rgba(20, 36, 58, .94), rgba(13, 25, 42, .94));
      box-shadow: 0 16px 40px rgba(0, 0, 0, .16);
    }
    .metric-card { padding: 17px; min-height: 152px; display: flex; flex-direction: column; }
    .metric-label { color: var(--muted); font-size: 12px; }
    .metric-value { margin: 7px 0 8px; font-size: clamp(25px, 2.6vw, 36px); font-weight: 760; line-height: 1.1; letter-spacing: -.035em; }
    .metric-value.unknown, .unknown { color: var(--amber); }
    .metric-meta { display: flex; gap: 6px; align-items: center; color: var(--muted); font-size: 11px; margin-bottom: auto; }
    .source { color: var(--muted); font-size: 10px; overflow-wrap: anywhere; }
    .metric-card .source { margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--line); }
    .panel { padding: 18px; overflow: hidden; }
    .panel .source { margin-top: 10px; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; background: rgba(8, 17, 31, .38); }
    table { border-collapse: collapse; width: 100%; min-width: 760px; }
    th, td { text-align: left; vertical-align: top; padding: 11px 12px; border-bottom: 1px solid var(--line); }
    th { position: sticky; top: 0; color: var(--muted); background: #122238; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; z-index: 1; }
    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:hover { background: rgba(117, 167, 255, .045); }
    td .source { margin-top: 3px; }
    .hash { display: block; max-width: 310px; word-break: break-all; color: var(--muted); font-size: 10px; }
    .bar { height: 7px; min-width: 100px; background: #0a1422; border-radius: 99px; overflow: hidden; margin-top: 7px; }
    .bar span { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--cyan), var(--blue)); }
    .stat-line { display: flex; flex-wrap: wrap; gap: 9px 20px; color: var(--muted); }
    .stat-line strong { color: var(--text); font-size: 18px; margin-right: 5px; }
    .calibration { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 14px; }
    .mini { padding: 13px; border: 1px solid var(--line); border-radius: 12px; background: rgba(8, 17, 31, .34); }
    .mini .label { color: var(--muted); font-size: 11px; }
    .mini .value { font-size: 24px; font-weight: 730; margin-top: 3px; }
    .filters { display: grid; grid-template-columns: repeat(3, minmax(150px, 1fr)) minmax(220px, 1.6fr) auto; gap: 10px; align-items: end; }
    label { display: grid; gap: 5px; color: var(--muted); font-size: 11px; }
    input, select, button {
      width: 100%;
      min-height: 40px;
      border: 1px solid var(--line);
      border-radius: 9px;
      background: #0b1728;
      color: var(--text);
      padding: 8px 10px;
      font: inherit;
    }
    input:focus, select:focus, button:focus-visible { outline: 2px solid var(--cyan); outline-offset: 2px; }
    button { cursor: pointer; color: var(--cyan); white-space: nowrap; }
    button:hover { background: #12243a; }
    .result-count { color: var(--muted); font-size: 12px; margin: 10px 2px; }
    .empty { text-align: center; color: var(--muted); padding: 28px; }
    ul.limitations { margin: 0; padding-left: 20px; color: var(--muted); }
    ul.limitations li + li { margin-top: 7px; }
    footer { margin-top: 34px; padding-top: 18px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
    @media (max-width: 1100px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } .filters { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 680px) { .grid, .grid.two, .calibration, .filters { grid-template-columns: 1fr; } .hero { padding-top: 30px; } .section-head { display: block; } .section-head p { margin-top: 5px; } }
    @media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
  </style>
</head>
<body>
  <header class="hero">
    <div class="eyebrow">CodeForge · Observability · WP-M4-06</div>
    <h1>任务、节点与证据观测看板</h1>
    <p class="subtitle">从本机实际证据文件重建的离线快照。每个指标保留输入路径、JSON pointer 或行号；缺失输入显示 unknown，不以 0 代替。</p>
    <div class="hero-meta">
      <span>生成时间：<code>${escapeHtml(snapshot.generated_at)}</code></span>
      <span>生成器：<code>${escapeHtml(snapshot.generator)}</code></span>
      <span>记录：<strong>${snapshot.records.length}</strong></span>
      <span>外部依赖：<strong>0</strong></span>
    </div>
    <nav class="nav" aria-label="页面导航">
      <a href="#overview">总览</a><a href="#m4">M4 满编 / 运行时</a><a href="#tasks">任务</a><a href="#budget">预算 / ROI</a><a href="#evaluator">Evaluator</a><a href="#concurrency">并发</a><a href="#validation">验证</a><a href="#inputs">输入溯源</a><a href="#records">明细过滤</a>
    </nav>
  </header>
  <main>
    <section class="notice" aria-label="证据分级提示">
      <div>${badge('synthetic')} ${badge('local')}</div>
      <div>
        <strong>M3 是 synthetic + local，不是真实 LLM 业务交付。</strong>
        <p>report 中 real_llm_calls=${escapeHtml(formatMetricValue(m.evidence.m3_real_llm_calls))}、runtime_ready=${escapeHtml(formatMetricValue(m.evidence.runtime_ready))}。${missingRuntime ? 'state/events.jsonl 缺失，runtime 指标为 unknown。' : 'runtime 事件仅表示本机执行证据。'} real 分类输入数：${escapeHtml(formatMetricValue(m.evidence.real_inputs))}。</p>
        <div class="legend"><span>证据分级：</span>${badge('synthetic')}<span>模拟/估算</span>${badge('local')}<span>本机执行</span>${badge('real')}<span>真实业务/LLM</span>${badge('unknown')}<span>缺失或不可判</span></div>
      </div>
    </section>

    <section class="section" id="overview">
      <div class="section-head"><div><h2>观测总览</h2><p>任务与节点指标来自 M3 报告；事件指标来自 state/m3/events.jsonl。</p></div></div>
      <div class="grid">${cards}</div>
    </section>

    <section class="section" id="m4">
      <div class="section-head"><div><h2>M4 满编演练与运行时边界</h2><p>CF-2026-305：40 个角色全部进入计划，按依赖波次执行；本地峰值并发为 8。hard 16 仅是独立 Registry 配置探针。</p></div>${badge('synthetic')} ${badge('local')}</div>
      <div class="grid">${m4Cards}</div>
      <div class="grid two" style="margin-top:14px">
        <div class="panel">
          <h3>G4-R 尚未通过</h3>
          <p>没有真实 LLM 业务样本，40 个 Evaluator 角色保持 <code>no-real-sample</code>，score 为 null。真实报告导入不是宿主 usage 计量；runtime_ready 仍为 0。</p>
          <div class="source">pilots/m4/evaluator-report.json；state/real/events.jsonl；state/registry-runtime/registry.json</div>
        </div>
        <div class="panel">
          <h3>隔离与生产边界</h3>
          <p>sandbox-v3 的 15 项本地策略测试通过，但 OS、网络、文件隔离均未验证；高危逃逸数量保持 unknown，不宣称生产就绪。</p>
          <div class="source">pilots/m4/sandbox-report.json#/isolation_level；#/os_isolated；#/production_ready；#/os_level_verification</div>
        </div>
      </div>
    </section>

    <section class="section" id="tasks">
      <div class="section-head"><div><h2>任务与状态</h2><p>状态分布：${Object.entries(m.status.tasks).map(([key, item]) => `${escapeHtml(key)}=${escapeHtml(formatMetricValue(item))}`).join(' · ') || 'unknown'}；节点状态：${Object.entries(m.status.nodes).map(([key, item]) => `${escapeHtml(key)}=${escapeHtml(formatMetricValue(item))}`).join(' · ') || 'unknown'}。</p></div>${badge('synthetic')}</div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表"><table>
        <thead><tr><th>task_id</th><th>status</th><th>节点</th><th>预算 used / total</th><th>预算 %</th><th>节省 %</th><th>max running</th><th>Evaluator</th></tr></thead>
        <tbody>${renderTaskRows(snapshot)}</tbody>
      </table></div>
      <div class="panel" style="margin-top:14px">
        <h3>失败与恢复画像</h3>
        <div class="stat-line">
          <span><strong>${escapeHtml(formatMetricValue(m.failures.m3_validation_failed_checks))}</strong>M3 失败检查 ${badge('local')}</span>
          <span><strong>${escapeHtml(formatMetricValue(m.failures.m4_spec_failed_checks))}</strong>M4 失败检查 ${badge('local')}</span>
          <span><strong>${escapeHtml(formatMetricValue(m.failures.failed_nodes))}</strong>失败节点 ${badge('synthetic')}</span>
          <span><strong>${escapeHtml(formatMetricValue(m.failures.task_gate_failures))}</strong>门禁失败 ${badge('synthetic')}</span>
          <span><strong>${escapeHtml(formatMetricValue(m.failures.repair_unrecovered))}</strong>未恢复注入 ${badge('synthetic')}</span>
          <span><strong>${escapeHtml(formatMetricValue(m.failures.expected_negative_security_blocks))}</strong>预期安全阻断 ${badge('synthetic')}</span>
        </div>
        <div class="source">来源：M3-VALIDATION.json#/failed；M4-SPEC-VALIDATION.json#/failed；pilots/report-m3.json#/tasks；pilots/report-m3.json#/repairs/cases；pilots/report-m3.json#/gates/negative_security</div>
      </div>
    </section>

    <section class="section" id="budget">
      <div class="section-head"><div><h2>预算与 ROI</h2><p>Token 与节省率均为合成估算，不代表真实计费。</p></div>${badge('synthetic')}</div>
      <div class="grid two">
        <div class="panel">
          <h3>任务预算</h3>
          <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表"><table>
            <thead><tr><th>task_id</th><th>total</th><th>used</th><th>remaining</th><th>pct</th><th>使用条</th></tr></thead>
            <tbody>${renderBudgetRows(snapshot)}</tbody>
          </table></div>
          <div class="source">pilots/report-m3.json#/tasks/*/budget</div>
        </div>
        <div class="panel">
          <h3>ROI 汇总</h3>
          <div class="calibration">
            <div class="mini"><div class="label">记录</div><div class="value">${escapeHtml(formatMetricValue(m.roi.records))}</div></div>
            <div class="mini"><div class="label">估算 Token</div><div class="value">${escapeHtml(formatMetricValue(m.roi.estimated_tokens))}</div></div>
            <div class="mini"><div class="label">实际 Token</div><div class="value">${escapeHtml(formatMetricValue(m.roi.actual_tokens))}</div></div>
            <div class="mini"><div class="label">节省</div><div class="value">${escapeHtml(formatMetricValue(m.roi.saved_pct))}</div></div>
            <div class="mini"><div class="label">keep</div><div class="value">${escapeHtml(formatMetricValue(m.roi.by_decision.keep))}</div></div>
            <div class="mini"><div class="label">账本一致</div><div class="value">${escapeHtml(formatMetricValue(m.roi.report_matches_ledger))}</div></div>
          </div>
          <div class="source">pilots/m3/roi/ledger.jsonl；pilots/report-m3.json#/roi/summary</div>
        </div>
      </div>
    </section>

    <section class="section" id="evaluator">
      <div class="section-head"><div><h2>Evaluator</h2><p>任务评分、角色活跃度与负向校准；所有 M3 Evaluator 证据为 synthetic。</p></div>${badge('synthetic')}</div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表"><table>
        <thead><tr><th>task_id</th><th>status</th><th>score</th><th>failed nodes</th><th>recovery failures</th><th>saved %</th></tr></thead>
        <tbody>${renderEvaluatorRows(snapshot)}</tbody>
      </table></div>
      <div class="grid two" style="margin-top:14px">
        <div class="panel">
          <h3>角色覆盖</h3>
          <div class="stat-line"><span><strong>${escapeHtml(formatMetricValue(m.evaluator.active_roles))}</strong>active roles</span><span><strong>${escapeHtml(formatMetricValue(m.evaluator.inactive_roles))}</strong>inactive roles</span><span><strong>${escapeHtml(formatMetricValue(m.evaluator.all_passed))}</strong>all tasks passed</span></div>
          <div class="source">pilots/report-m3.json#/evaluator/roles；pilots/report-m3.json#/evaluator/all_tasks_passed</div>
        </div>
        <div class="panel">
          <h3>校准负向控制</h3>
          <div class="calibration">
            <div class="mini"><div class="label">healthy</div><div class="value">${escapeHtml(formatMetricValue(m.evaluator.healthy_score))}</div></div>
            <div class="mini"><div class="label">degraded</div><div class="value">${escapeHtml(formatMetricValue(m.evaluator.degraded_score))}</div></div>
            <div class="mini"><div class="label">delta</div><div class="value">${escapeHtml(formatMetricValue(m.evaluator.calibration_delta))}</div></div>
          </div>
          <div class="source">pilots/m3/evaluator/calibration.json</div>
        </div>
      </div>
    </section>

    <section class="section" id="concurrency">
      <div class="section-head"><div><h2>并发画像</h2><p>本地调度器压缩画像，不是 LLM/API 速率限制证据；hard 12 未实际运行。</p></div>${badge('synthetic')} ${badge('local')}</div>
      <div class="grid">
        ${metricCard('认证并发', m.concurrency.certified, '本地调度器')}
        ${metricCard('soft limit', m.concurrency.soft, '配置值')}
        ${metricCard('hard limit', m.concurrency.hard, '未实际运行')}
        ${metricCard('dispatch p95', m.duration.dispatch_p95_ms, '本地微压测')}
      </div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表" style="margin-top:14px"><table>
        <thead><tr><th>round</th><th>dispatched</th><th>running after</th><th>dispatch ms</th><th>RSS MB</th><th>status</th></tr></thead>
        <tbody>${renderPressureRows(snapshot)}</tbody>
      </table></div>
      <div class="source">pilots/m3/pressure.json#/rounds；pilots/m3/pressure.json#/dispatch_p95_ms</div>
    </section>

    <section class="section" id="validation">
      <div class="section-head"><div><h2>本地验证</h2><p>验证结果为 local；其验证对象包含 synthetic M3 证据。</p></div>${badge('local')}</div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表"><table>
        <thead><tr><th>验证</th><th>分级</th><th>status</th><th>checks</th><th>passed / failed</th></tr></thead>
        <tbody>${renderValidationRows(snapshot)}</tbody>
      </table></div>
    </section>

    <section class="section" id="inputs">
      <div class="section-head"><div><h2>输入与 SHA-256</h2><p>可用 ${escapeHtml(formatMetricValue(m.evidence.inputs_available))} / ${escapeHtml(formatMetricValue(m.evidence.inputs_total))}；缺失 ${escapeHtml(formatMetricValue(m.evidence.inputs_missing))}。缺失文件 sha256 为 unknown。</p></div></div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表"><table>
        <thead><tr><th>input</th><th>path / 说明</th><th>分级</th><th>状态</th><th>sha256</th></tr></thead>
        <tbody>${renderInputRows(snapshot)}</tbody>
      </table></div>
    </section>

    <section class="section" id="records">
      <div class="section-head"><div><h2>明细记录与过滤</h2><p>支持 task_id、agent_id、status 精确过滤及全字段搜索；所有过滤在浏览器本地完成。</p></div></div>
      <div class="panel filters">
        <label>task_id<select id="filter-task"></select></label>
        <label>agent_id<select id="filter-agent"></select></label>
        <label>status<select id="filter-status"></select></label>
        <label>搜索<input id="search" type="search" placeholder="搜索任务、节点、角色、错误、路径…" autocomplete="off"></label>
        <button id="reset-filters" type="button">重置</button>
      </div>
      <div id="result-count" class="result-count" aria-live="polite">正在加载本地记录…</div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="可滚动数据表"><table>
        <thead><tr><th>类型</th><th>task_id</th><th>node</th><th>agent_id</th><th>status</th><th>分级</th><th>详情</th><th>来源</th></tr></thead>
        <tbody id="record-rows"></tbody>
      </table></div>
    </section>

    <section class="section">
      <div class="section-head"><div><h2>限制与口径</h2><p>不将本地或合成证据升级为真实业务结论。</p></div></div>
      <div class="panel"><ul class="limitations">${snapshot.limitations.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul></div>
    </section>

    <footer>
      <span>重建命令：<code>node tools/dashboard.mjs</code></span>
      <span>测试命令：<code>node --test tools/test-dashboard.mjs</code></span>
      <span>单文件离线 HTML · 无 CDN · 无网络请求</span>
    </footer>
  </main>
  <script id="dashboard-data" type="application/json">${serializeForScript(snapshot)}</script>
  <script>${BROWSER_SCRIPT}</script>
</body>
</html>
`;
}

export function writeDashboard({ root = ROOT, generatedAt = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const snapshot = buildSnapshot({ root: resolvedRoot, generatedAt });
  const outputDir = path.join(resolvedRoot, 'dashboard');
  const snapshotPath = path.join(outputDir, 'snapshot.json');
  const htmlPath = path.join(outputDir, 'index.html');
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  fs.writeFileSync(htmlPath, renderHtml(snapshot), 'utf8');
  return {
    ok: true,
    outputs: {
      snapshot: path.relative(resolvedRoot, snapshotPath).split(path.sep).join('/'),
      html: path.relative(resolvedRoot, htmlPath).split(path.sep).join('/'),
    },
    records: snapshot.records.length,
    inputs_available: snapshot.metrics.evidence.inputs_available.value,
    inputs_missing: snapshot.metrics.evidence.inputs_missing.value,
    generated_at: snapshot.generated_at,
  };
}

function parseArgs(argv) {
  const options = { root: ROOT, generatedAt: new Date().toISOString() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      if (!argv[index + 1]) throw new Error('--root requires a path');
      options.root = argv[index + 1];
      index += 1;
    } else if (arg === '--generated-at') {
      if (!argv[index + 1]) throw new Error('--generated-at requires an ISO timestamp');
      options.generatedAt = argv[index + 1];
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/dashboard.mjs [--root <repo>] [--generated-at <ISO>]');
    } else {
      console.log(JSON.stringify(writeDashboard(options), null, 2));
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
