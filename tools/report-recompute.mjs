import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { summarizeEvents } from './observability.mjs';
import { summarizeRoi, decideRoi } from './roi.mjs';
import { scoreTask } from './evaluator.mjs';
import { dedupePair } from './dedupe.mjs';
import { selectContext } from './context-index.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_OUTPUT = path.join(ROOT, 'handoff', 'm4', 'report-recompute.v1.json');
const M3_TASKS = ['CF-2026-301', 'CF-2026-302', 'CF-2026-303'];
const M2_TASKS = ['CF-2026-201', 'CF-2026-202', 'CF-2026-203'];

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function slash(value) {
  return value.replaceAll('\\', '/');
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function readJson(root, relative) {
  return JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
}

function readJsonl(root, relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        return { malformed: true, raw: line, line: index + 1, error: error.message };
      }
    });
}

function listTaskIds(root, base) {
  if (!fs.existsSync(path.join(root, base))) return [];
  return fs.readdirSync(path.join(root, base), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^CF-\d{4}-\d{3}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function countFiles(directory, predicate = () => true) {
  if (!fs.existsSync(directory)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) count += countFiles(absolute, predicate);
    else if (entry.isFile() && predicate(entry.name)) count += 1;
  }
  return count;
}

function maxRunning(events) {
  const active = new Set();
  let maximum = 0;
  for (const event of events) {
    if (event.malformed || !event.task_id || !event.node_id) continue;
    const key = `${event.task_id}:${event.node_id}`;
    if (event.event === 'start') active.add(key);
    if (event.event === 'complete') active.delete(key);
    maximum = Math.max(maximum, active.size);
  }
  return maximum;
}

function nearestRank(values, percentile) {
  const numbers = values.filter((value) => Number.isFinite(value)).sort((left, right) => left - right);
  if (!numbers.length) return null;
  return numbers[Math.max(0, Math.ceil(percentile / 100 * numbers.length) - 1)];
}

function addCheck(group, id, expected, actual) {
  group.checks.push({ id, expected, actual, ok: stableStringify(expected) === stableStringify(actual) });
}

function baseGroup(id, sources) {
  return { id, sources, checks: [] };
}

function recomputeM0(root) {
  const group = baseGroup('M0', ['M0-VALIDATION.json', 'M0-EXECUTION-REPORT.md']);
  const validation = readJson(root, 'M0-VALIDATION.json');
  const report = fs.readFileSync(path.join(root, 'M0-EXECUTION-REPORT.md'), 'utf8');
  const block = report.match(/```json\s*([\s\S]*?)```/);
  const historical = block ? JSON.parse(block[1]) : null;
  addCheck(group, 'validation_exit_code', 0, validation.exit_code);
  addCheck(group, 'validation_ok', true, validation.ok);
  addCheck(group, 'checks_match_historical_report', historical?.checks, validation.summary?.checks);
  addCheck(group, 'failed_match_historical_report', historical?.failed, validation.summary?.failed);
  addCheck(group, 'input_hashes_complete', true, validation.inputs.every((item) => item.exists && /^[a-f0-9]{64}$/.test(item.sha256 ?? '')));
  group.recomputed = { checks: validation.summary?.checks, failed: validation.summary?.failed, exit_code: validation.exit_code, validator_sha256: validation.validator?.sha256 };
  return group;
}

function recomputeM1(root) {
  const group = baseGroup('M1', ['pilots/report.json', 'state/pilots/**', 'state/checkpoints/CF-2026-10*/**', 'pilots/evidence/**']);
  const report = readJson(root, 'pilots/report.json');
  const ids = listTaskIds(root, 'state/pilots');
  const states = ids.map((id) => readJson(root, `state/pilots/${id}/state.json`));
  const graphs = ids.map((id) => readJson(root, `state/pilots/${id}/task-graph.json`));
  const events = readJsonl(root, 'state/pilots/events.jsonl');
  const summary = summarizeEvents(events);
  const nodes = states.reduce((total, state) => total + state.nodes.length, 0);
  const done = states.reduce((total, state) => total + state.nodes.filter((node) => node.status === 'done').length, 0);
  const checkpoints = ids.reduce((total, id) => total + countFiles(path.join(root, 'state/checkpoints', id)), 0);
  addCheck(group, 'tasks', report.summary.tasks, ids.length);
  addCheck(group, 'nodes', report.summary.nodes, nodes);
  addCheck(group, 'all_nodes_done', report.summary.nodes, done);
  addCheck(group, 'graph_nodes_match_state', true, graphs.every((graph, index) => graph.nodes.length === states[index].nodes.length));
  addCheck(group, 'observability_total', report.observability.total, summary.total);
  addCheck(group, 'observability_nodes', report.observability.nodes, summary.nodes);
  addCheck(group, 'observability_malformed', report.observability.malformed, summary.malformed);
  addCheck(group, 'observability_failures', report.observability.failures, summary.failures);
  group.recomputed = { tasks: ids.length, nodes, done, checkpoints, observability: summary };
  group.note = 'checkpoints is an independent filesystem count; the M1 report does not declare a checkpoint total.';
  return group;
}

function recomputeM2(root) {
  const group = baseGroup('M2', ['pilots/report-m2.json', 'pilots/m2/**', 'state/m2/**', 'state/checkpoints/CF-2026-20*/**']);
  const report = readJson(root, 'pilots/report-m2.json');
  const states = M2_TASKS.map((id) => readJson(root, `state/m2/tasks/${id}/state.json`));
  const graphs = M2_TASKS.map((id) => readJson(root, `state/m2/tasks/${id}/task-graph.json`));
  const events = readJsonl(root, 'state/m2/events.jsonl');
  const summary = summarizeEvents(events);
  const nodes = states.reduce((total, state) => total + state.nodes.length, 0);
  const done = states.reduce((total, state) => total + state.nodes.filter((node) => node.status === 'done').length, 0);
  const checkpoints = M2_TASKS.reduce((total, id) => total + countFiles(path.join(root, 'state/checkpoints', id), (name) => /^node-.*\.json$/.test(name)), 0);
  const handoffs = M2_TASKS.reduce((total, id) => total + countFiles(path.join(root, 'pilots/m2/evidence', id), (name) => /^handoff-.*\.json$/.test(name)), 0);
  addCheck(group, 'tasks', report.summary.tasks, states.length);
  addCheck(group, 'nodes', report.summary.nodes, nodes);
  addCheck(group, 'all_nodes_done', report.summary.nodes, done);
  addCheck(group, 'checkpoints', report.summary.checkpoints, checkpoints);
  addCheck(group, 'handoffs', report.summary.handoffs, handoffs);
  addCheck(group, 'observability_total', report.observability.total, summary.total);
  addCheck(group, 'observability_nodes', report.observability.nodes, summary.nodes);
  addCheck(group, 'observability_malformed', report.observability.malformed, summary.malformed);
  addCheck(group, 'max_observed_concurrency', report.summary.max_observed_concurrency, maxRunning(events));
  const budgetChecks = report.tasks.map((task, index) => {
    const used = states[index].nodes.reduce((total, node) => total + (node.tokens_used ?? 0), 0);
    const usedTotal = task.token_budget?.used_total;
    return { task_id: task.task_id, expected: usedTotal, actual: used, ok: usedTotal === used };
  });
  group.checks.push(...budgetChecks.map((item) => ({ id: `budget_${item.task_id}`, expected: item.expected, actual: item.actual, ok: item.ok })));
  group.recomputed = { tasks: states.length, nodes, done, checkpoints, handoffs, max_running: maxRunning(events), observability: summary, budgets: budgetChecks };
  return group;
}

function recomputeM3Efficiency(root, taskId) {
  const graph = readJson(root, `state/m3/tasks/${taskId}/task-graph.json`);
  const baseline = readJson(root, 'specs/efficiency-profile.v1.json').baseline.m2_stage_baseline_tokens;
  const nodes = graph.nodes.map((node) => {
    const evidence = readJson(root, `pilots/m3/evidence/${taskId}/${node.id}.json`);
    const selectedBytes = evidence.context.files.reduce((total, file) => total + file.bytes, 0);
    const baselineTokens = baseline[node.stage];
    const actualTokens = Math.ceil(selectedBytes / 4) + 500;
    return {
      node_id: node.id,
      stage: node.stage,
      selected_files: evidence.context.files.length,
      selected_bytes: selectedBytes,
      baseline_tokens: baselineTokens,
      actual_tokens: actualTokens,
      saved_pct: Number(((1 - actualTokens / baselineTokens) * 100).toFixed(2)),
      mandatory_misses: evidence.context.missed.length,
    };
  });
  const totals = nodes.reduce((acc, node) => ({
    nodes: acc.nodes + 1,
    selected_files: acc.selected_files + node.selected_files,
    selected_bytes: acc.selected_bytes + node.selected_bytes,
    baseline_tokens: acc.baseline_tokens + node.baseline_tokens,
    actual_tokens: acc.actual_tokens + node.actual_tokens,
    critical_file_misses: acc.critical_file_misses + node.mandatory_misses,
  }), { nodes: 0, selected_files: 0, selected_bytes: 0, baseline_tokens: 0, actual_tokens: 0, critical_file_misses: 0 });
  totals.saved_pct = Number(((1 - totals.actual_tokens / totals.baseline_tokens) * 100).toFixed(2));
  return { nodes, totals };
}

function recomputeM3(root) {
  const group = baseGroup('M3', ['pilots/report-m3.json', 'pilots/m3/**', 'state/m3/**', 'state/checkpoints/CF-2026-30*/**', 'specs/context-index.v1.json']);
  const report = readJson(root, 'pilots/report-m3.json');
  const states = M3_TASKS.map((id) => readJson(root, `state/m3/tasks/${id}/state.json`));
  const graphs = M3_TASKS.map((id) => readJson(root, `state/m3/tasks/${id}/task-graph.json`));
  const events = readJsonl(root, 'state/m3/events.jsonl');
  const summary = summarizeEvents(events);
  const nodes = states.reduce((total, state) => total + state.nodes.length, 0);
  const done = states.reduce((total, state) => total + state.nodes.filter((node) => node.status === 'done').length, 0);
  const checkpoints = M3_TASKS.reduce((total, id) => total + countFiles(path.join(root, 'state/checkpoints', id), (name) => /^node-.*\.json$/.test(name)), 0);
  const handoffs = M3_TASKS.reduce((total, id) => total + countFiles(path.join(root, 'pilots/m3/evidence', id), (name) => /^[A-Z]-handoff\.json$/.test(name)), 0);
  addCheck(group, 'tasks', report.summary.tasks, states.length);
  addCheck(group, 'nodes', 26, nodes);
  addCheck(group, 'all_nodes_done', 26, done);
  addCheck(group, 'checkpoints', 26, checkpoints);
  addCheck(group, 'handoffs', 26, handoffs);
  addCheck(group, 'observability_total', report.observability.total, summary.total);
  addCheck(group, 'observability_nodes', report.observability.nodes, summary.nodes);
  addCheck(group, 'observability_malformed', report.observability.malformed, summary.malformed);
  addCheck(group, 'observability_failures', report.observability.failures, summary.failures);

  const efficiency = {};
  for (const taskId of M3_TASKS) {
    const recomputed = recomputeM3Efficiency(root, taskId);
    const stored = readJson(root, `pilots/m3/evidence/${taskId}/efficiency.json`);
    efficiency[taskId] = recomputed;
    addCheck(group, `efficiency_${taskId}_tokens`, stored.totals.actual_tokens, recomputed.totals.actual_tokens);
    addCheck(group, `efficiency_${taskId}_saved_pct`, stored.totals.saved_pct, recomputed.totals.saved_pct);
    addCheck(group, `efficiency_${taskId}_misses`, stored.totals.critical_file_misses, recomputed.totals.critical_file_misses);
    const reportTask = report.tasks.find((task) => task.task_id === taskId);
    const state = states[M3_TASKS.indexOf(taskId)];
    const used = state.nodes.reduce((total, node) => total + (node.tokens_used ?? 0), 0);
    addCheck(group, `budget_${taskId}_used`, reportTask.budget.used_total, used);
    addCheck(group, `budget_${taskId}_matches_efficiency`, used, recomputed.totals.actual_tokens);
  }

  const ledger = readJsonl(root, 'pilots/m3/roi/ledger.jsonl');
  const roi = summarizeRoi(ledger);
  addCheck(group, 'roi_records', report.summary.roi_records, roi.total);
  addCheck(group, 'roi_estimated', report.roi.summary.estimated_tokens, roi.estimated_tokens);
  addCheck(group, 'roi_actual', report.roi.summary.actual_tokens, roi.actual_tokens);
  addCheck(group, 'roi_delta', report.roi.summary.token_delta, roi.token_delta);
  addCheck(group, 'roi_all_synthetic', true, roi.all_synthetic);

  const evaluator = readJson(root, 'pilots/m3/evaluator/tasks.json');
  const policy = readJson(root, 'specs/evaluator-policy.v1.json');
  const evaluatorScores = evaluator.tasks.map((item) => {
    const recomputed = scoreTask({ task_id: item.task_id, metrics: item.metrics, recovery_cases: item.recovery_cases, at: '2026-01-01T00:00:00.000Z' }, policy);
    addCheck(group, `evaluator_${item.task_id}_score`, item.score, recomputed.score);
    addCheck(group, `evaluator_${item.task_id}_dimensions`, item.dimensions, recomputed.dimensions);
    return { task_id: item.task_id, score: recomputed.score, dimensions: recomputed.dimensions };
  });
  const calibration = readJson(root, 'pilots/m3/evaluator/calibration.json');
  const calibrationScore = scoreTask({ task_id: calibration.evaluation.task_id, metrics: calibration.evaluation.metrics, at: '2026-01-01T00:00:00.000Z' }, policy);
  addCheck(group, 'evaluator_calibration_score', calibration.evaluation.score, calibrationScore.score);

  const duplicate = dedupePair(readJson(root, 'pilots/m3/cards/CF-2026-303.json'), readJson(root, 'pilots/m3/dedupe/CF-2026-304.json'));
  const independent = dedupePair(readJson(root, 'pilots/m3/cards/CF-2026-301.json'), readJson(root, 'pilots/m3/cards/CF-2026-302.json'));
  addCheck(group, 'dedupe_duplicate_score', report.dedupe.duplicate.score, duplicate.score);
  addCheck(group, 'dedupe_duplicate_action', report.dedupe.duplicate.action, duplicate.action);
  addCheck(group, 'dedupe_independent_score', report.dedupe.independent.score, independent.score);
  addCheck(group, 'dedupe_independent_action', report.dedupe.independent.action, independent.action);

  const pressure = readJson(root, 'pilots/m3/pressure.json');
  const p95 = nearestRank(pressure.rounds.map((round) => round.dispatch_ms), 95);
  const peakRss = Math.max(...pressure.rounds.map((round) => round.rss_mb));
  addCheck(group, 'pressure_p95', pressure.dispatch_p95_ms, p95);
  addCheck(group, 'pressure_peak_rss', pressure.peak_rss_mb, peakRss);
  addCheck(group, 'pressure_rejected_ninth', 5, pressure.rounds.filter((round) => round.rejected_ninth).length);

  group.recomputed = {
    tasks: states.length,
    nodes,
    done,
    checkpoints,
    handoffs,
    max_running: maxRunning(events),
    observability: summary,
    efficiency,
    roi: { ...roi, at: undefined },
    evaluator: { tasks: evaluatorScores, calibration_score: calibrationScore.score },
    dedupe: { duplicate_score: duplicate.score, duplicate_action: duplicate.action, independent_score: independent.score, independent_action: independent.action },
    pressure: { dispatch_p95_ms: p95, peak_rss_mb: peakRss },
  };
  return group;
}

function historicalIndexAudit(root) {
  const relative = 'specs/context-index.v1.json';
  const index = readJson(root, relative);
  const counts = Object.fromEntries(['adapters/', 'pilots/', 'state/', 'handoff/', 'dashboard/', 'dist/'].map((prefix) => [prefix, index.files.filter((file) => file.path.startsWith(prefix)).length]));
  const report = readJson(root, 'pilots/report-m3.json');
  const reportText = fs.readFileSync(path.join(root, 'M3-EXECUTION-REPORT.md'), 'utf8');
  const claimsExcluded = /排除[\s\S]*pilots\/[\s\S]*adapters\//.test(reportText) || /排除[\s\S]*adapters\/[\s\S]*pilots\//.test(reportText);
  return {
    path: relative,
    sha256: sha256(fs.readFileSync(path.join(root, relative))),
    schema: index.schema,
    file_count: index.file_count,
    total_bytes: index.total_bytes,
    prefix_counts: counts,
    report_context: report.context,
    report_claims_adapters_and_pilots_excluded: claimsExcluded,
    claim_matches_snapshot: !claimsExcluded || (counts['adapters/'] === 0 && counts['pilots/'] === 0),
    finding: claimsExcluded && (counts['adapters/'] > 0 || counts['pilots/'] > 0)
      ? 'Historical M3 narrative says adapters/ and pilots/ were excluded, but the frozen v1 snapshot contains them. Numbers remain historically frozen; v2 uses an explicit runtime-source profile.'
      : 'No coverage discrepancy detected.',
  };
}

function previewV2(root, indexFile) {
  if (!indexFile || !fs.existsSync(path.join(root, indexFile))) return { status: 'not-run', reason: 'versioned v2 index not found' };
  const index = readJson(root, indexFile);
  const validIndex = (index.schema === 'codeforge.context-index/v2' && index.profile === 'runtime-source-v2')
    || (index.schema === 'codeforge.context-index/v3' && index.profile === 'runtime-source-v3')
    || (index.schema === 'codeforge.context-index/v4' && index.profile === 'runtime-source-v4');
  if (!validIndex) return { status: 'invalid', reason: 'index is not a supported runtime-source v2/v3/v4 profile' };
  const policy = readJson(root, 'specs/efficiency-profile.v1.json');
  const historical = {};
  const rebased = {};
  for (const taskId of M3_TASKS) {
    const graph = readJson(root, `state/m3/tasks/${taskId}/task-graph.json`);
    const old = readJson(root, `pilots/m3/evidence/${taskId}/efficiency.json`);
    const nodes = graph.nodes.map((node) => {
      const selected = selectContext(index, node, { limit: policy.limits.search_hits, mandatory: policy.mandatory_by_stage[node.stage] ?? [] });
      const bytes = selected.selected.reduce((total, file) => total + file.bytes, 0);
      const baseline = policy.baseline.m2_stage_baseline_tokens[node.stage];
      const actual = Math.ceil(bytes / 4) + policy.limits.node_overhead_tokens;
      rebased[`${taskId}:${node.owner_role}`] = actual;
      return { node_id: node.id, selected_files: selected.selected.length, selected_bytes: bytes, baseline_tokens: baseline, actual_tokens: actual, saved_pct: Number(((1 - actual / baseline) * 100).toFixed(2)), mandatory_misses: selected.missed.length };
    });
    const totals = nodes.reduce((acc, node) => ({
      selected_bytes: acc.selected_bytes + node.selected_bytes,
      baseline_tokens: acc.baseline_tokens + node.baseline_tokens,
      actual_tokens: acc.actual_tokens + node.actual_tokens,
      critical_file_misses: acc.critical_file_misses + node.mandatory_misses,
    }), { selected_bytes: 0, baseline_tokens: 0, actual_tokens: 0, critical_file_misses: 0 });
    totals.saved_pct = Number(((1 - totals.actual_tokens / totals.baseline_tokens) * 100).toFixed(2));
    historical[taskId] = { historical_saved_pct: old.totals.saved_pct, v2_saved_pct: totals.saved_pct, historical_actual_tokens: old.totals.actual_tokens, v2_actual_tokens: totals.actual_tokens, critical_file_misses: totals.critical_file_misses, nodes };
  }
  const ledger = readJsonl(root, 'pilots/m3/roi/ledger.jsonl');
  const roiRecords = ledger.map((record) => {
    const actual = rebased[`${record.task_id}:${record.agent_id}`];
    if (!Number.isFinite(actual)) return { id: record.id, rebased: false, reason: 'node mapping missing' };
    const copy = { ...record, actual_tokens: actual };
    return { id: record.id, task_id: record.task_id, agent_id: record.agent_id, historical_actual_tokens: record.actual_tokens, v2_actual_tokens: actual, historical_decision: record.decision, v2_decision: decideRoi(copy), rebased: true };
  });
  const mapped = roiRecords.filter((record) => record.rebased);
  return {
    status: 'preview-only',
    index_file: indexFile,
    content_revision: index.content_revision,
    file_count: index.file_count,
    total_bytes: index.total_bytes,
    tasks: historical,
    roi: {
      mapped_records: mapped.length,
      historical_actual_tokens: ledger.reduce((total, record) => total + record.actual_tokens, 0),
      v2_actual_tokens: mapped.reduce((total, record) => total + record.v2_actual_tokens, 0),
      changed_decisions: mapped.filter((record) => record.historical_decision !== record.v2_decision),
      records: roiRecords,
    },
    warning: 'Preview only. M0-M3 reports, ROI ledger and efficiency evidence are not rewritten. A future pilot must explicitly opt into v2 and emit a new versioned report.',
  };
}

function sourceManifest(root, paths) {
  return [...new Set(paths)].sort().map((relative) => {
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute)) return { path: relative, exists: false, sha256: null, mtime: null };
    const stat = fs.statSync(absolute);
    const buffer = fs.readFileSync(absolute);
    let schema = null;
    let semanticSha256 = null;
    if (path.extname(relative) === '.json') {
      try {
        const parsed = JSON.parse(buffer.toString('utf8'));
        schema = parsed.schema ?? null;
        if (relative === 'M0-VALIDATION.json') {
          const semantic = structuredClone(parsed);
          delete semantic.generated_at;
          delete semantic.duration_ms;
          semanticSha256 = sha256(stableStringify(semantic));
        }
      } catch { schema = 'parse-error'; }
    }
    return { path: relative, exists: true, bytes: stat.size, mtime: stat.mtime.toISOString(), sha256: sha256(buffer), ...(semanticSha256 ? { semantic_sha256: semanticSha256 } : {}), schema };
  });
}

function semanticReportView(report) {
  const value = structuredClone(report);
  delete value.generated_at;
  delete value.content_revision;
  delete value.supersedes;
  value.sources = (value.sources ?? []).map((source) => ({
    path: source.path,
    exists: source.exists,
    schema: source.schema ?? null,
    sha256: source.semantic_sha256 ?? source.sha256,
  }));
  return value;
}

export function buildRecomputeReport({ root = ROOT, generatedAt = new Date().toISOString(), indexFile = 'handoff/m4/context-index.v4.json' } = {}) {
  const resolvedRoot = path.resolve(root);
  const groups = [recomputeM0(resolvedRoot), recomputeM1(resolvedRoot), recomputeM2(resolvedRoot), recomputeM3(resolvedRoot)];
  const checks = groups.flatMap((group) => group.checks);
  const sources = groups.flatMap((group) => group.sources);
  const report = {
    schema: 'codeforge.report-recompute/v1',
    work_package: 'WP-M4-13',
    generated_at: generatedAt,
    ok: checks.every((check) => check.ok),
    summary: { checks: checks.length, passed: checks.filter((check) => check.ok).length, failed: checks.filter((check) => !check.ok).length },
    method: {
      historical_reports_modified: false,
      pilot_rerun: false,
      historical_validators_rerun: false,
      note: 'M1/M2/M3 are recomputed from raw states, graphs, events, node evidence, ROI ledger and policy files. Stored M1/M2/M3 validation JSON is referenced, not regenerated, because those validators rewrite frozen validation files. M0 uses the real JSON-producing rerun.',
    },
    groups,
    historical_index_audit: historicalIndexAudit(resolvedRoot),
    index_refresh_impact: previewV2(resolvedRoot, indexFile),
    sources: sourceManifest(resolvedRoot, sources),
    not_claimed: [
      'No real LLM, production concurrency, OS isolation or G3-R claim is created by recomputation.',
      'A matching historical number does not upgrade synthetic evidence to real evidence.',
      'The v2 index preview is not a new pilot and does not alter historical ROI or efficiency records.',
    ],
  };
  report.content_revision = sha256(stableStringify(semanticReportView(report)));
  return report;
}

export function writeRecomputeReport(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const output = options.output ?? DEFAULT_OUTPUT;
  const destination = path.isAbsolute(output) ? output : path.join(root, output);
  const report = buildRecomputeReport(options);
  let supersedes = null;
  if (fs.existsSync(destination)) {
    const previousBuffer = fs.readFileSync(destination);
    const previous = JSON.parse(previousBuffer.toString('utf8'));
    const previousStable = semanticReportView(previous);
    const currentStable = semanticReportView(report);
    if (stableStringify(previousStable) !== stableStringify(currentStable)) {
      const archive = path.join(path.dirname(destination), `report-recompute.v1.${previous.content_revision ?? sha256(previousBuffer)}.json`);
      if (!fs.existsSync(archive)) fs.copyFileSync(destination, archive);
      supersedes = { path: slash(path.relative(root, archive)), sha256: sha256(previousBuffer) };
      report.supersedes = supersedes;
      report.content_revision = sha256(stableStringify(semanticReportView(report)));
    }
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return { report, output: destination, supersedes };
}

export function parseArgs(argv) {
  const options = { root: ROOT, output: DEFAULT_OUTPUT, generatedAt: new Date().toISOString(), indexFile: 'handoff/m4/context-index.v4.json' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--index') options.indexFile = argv[++index];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || !options.output || !options.indexFile) throw new Error('missing option value');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/report-recompute.mjs [--root <repo>] [--output <report.json>] [--index <v2-index.json>] [--generated-at <ISO>]');
    } else {
      const result = writeRecomputeReport(options);
      console.log(JSON.stringify({ ok: result.report.ok, output: slash(path.relative(options.root, result.output)), summary: result.report.summary, content_revision: result.report.content_revision, sha256: sha256(fs.readFileSync(result.output)), supersedes: result.supersedes, failures: result.report.groups.flatMap((group) => group.checks.filter((check) => !check.ok).map((check) => ({ group: group.id, ...check }))) }, null, 2));
      if (!result.report.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
