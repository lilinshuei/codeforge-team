import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadJsonSchema, validateJsonSchema } from './schema-validator.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const METRIC_FIELDS = [
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'cost_usd',
  'currency',
  'latency_ms',
  'first_token_ms',
  'retries',
  'human_interventions',
  'model_actual',
];
const INTEGER_FIELDS = new Set([
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'latency_ms',
  'first_token_ms',
  'retries',
  'human_interventions',
]);
const ALLOWED_FIELDS = new Set(['source', ...METRIC_FIELDS]);
const USAGE_RECORD_SCHEMA = loadJsonSchema(path.join(ROOT, 'specs', 'm4', 'usage-record.schema.json'));

function unavailableUsage() {
  return {
    source: 'unavailable',
    prompt_tokens: null,
    completion_tokens: null,
    total_tokens: null,
    cost_usd: null,
    currency: null,
    latency_ms: null,
    first_token_ms: null,
    retries: null,
    human_interventions: null,
    model_actual: null,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateMetric(field, value, errors) {
  if (value === null || value === undefined) return;
  if (INTEGER_FIELDS.has(field)) {
    if (!Number.isInteger(value) || value < 0) errors.push(`${field} must be a non-negative integer or null`);
    return;
  }
  if (field === 'cost_usd') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) errors.push('cost_usd must be a non-negative number or null');
    return;
  }
  if (field === 'currency') {
    if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) errors.push('currency must be a three-letter uppercase code or null');
    return;
  }
  if (field === 'model_actual' && (typeof value !== 'string' || value.trim().length === 0 || value.length > 200)) {
    errors.push('model_actual must be a non-empty string of at most 200 characters or null');
  }
}

/**
 * Normalize only usage explicitly supplied by the host. This function never
 * estimates tokens, derives total_tokens, fills zeroes, or invents cost.
 */
export function normalizeHostUsage(input = null) {
  if (input === null || input === undefined) return { ok: true, usage: unavailableUsage(), unknown_fields: [...METRIC_FIELDS] };
  const errors = [];
  if (!isPlainObject(input)) return { ok: false, errors: ['usage must be an object'], usage: unavailableUsage(), unknown_fields: [...METRIC_FIELDS] };
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.has(key)) errors.push(`unknown usage field: ${key}`);
  }
  if (!['host-reported', 'unavailable'].includes(input.source)) errors.push('usage.source must be host-reported or unavailable');

  const usage = unavailableUsage();
  if (input.source === 'host-reported') {
    for (const field of METRIC_FIELDS) {
      const value = input[field] ?? null;
      validateMetric(field, value, errors);
      usage[field] = value;
    }
  } else {
    for (const field of METRIC_FIELDS) {
      if (input[field] !== undefined && input[field] !== null) {
        errors.push(`${field} must be null when usage.source is unavailable`);
      }
    }
  }
  usage.source = input.source;
  if (usage.latency_ms !== null && usage.first_token_ms !== null && usage.first_token_ms > usage.latency_ms) {
    errors.push('first_token_ms cannot exceed latency_ms');
  }
  const unknown_fields = METRIC_FIELDS.filter((field) => usage[field] === null);
  const metrics_complete = usage.source === 'host-reported'
    && usage.total_tokens !== null
    && usage.latency_ms !== null
    && typeof usage.model_actual === 'string'
    && usage.model_actual.length > 0;
  return { ok: errors.length === 0, errors, usage, unknown_fields, metrics_complete };
}

export function createUsageRecord(usageInput, context = {}, options = {}) {
  const normalized = normalizeHostUsage(usageInput);
  if (!normalized.ok) return { ok: false, errors: normalized.errors, record: null };
  const errors = [];
  for (const field of ['request_id', 'trace_id', 'task_id', 'node_id', 'role_id']) {
    if (typeof context[field] !== 'string' || context[field].length === 0) errors.push(`context.${field} required`);
  }
  if (!['succeeded', 'failed', 'needs_approval', 'rejected'].includes(context.status)) errors.push('context.status invalid');
  if (!['real-host', 'local-command', 'local-verified', 'synthetic', 'not-executed'].includes(context.execution_source)) errors.push('context.execution_source invalid');
  if (!['evidence-import', 'command'].includes(context.adapter)) errors.push('context.adapter invalid');
  if (context.adapter_elapsed_ms !== null && context.adapter_elapsed_ms !== undefined
      && (!Number.isInteger(context.adapter_elapsed_ms) || context.adapter_elapsed_ms < 0)) {
    errors.push('context.adapter_elapsed_ms must be a non-negative integer or null');
  }
  if (errors.length) return { ok: false, errors, record: null };

  const recorded_at = options.at ?? new Date().toISOString();
  const record = {
    schema: 'codeforge.usage-record/v1',
    usage_id: options.usageId ?? `use-${crypto.randomUUID()}`,
    request_id: context.request_id,
    trace_id: context.trace_id,
    task_id: context.task_id,
    node_id: context.node_id,
    role_id: context.role_id,
    status: context.status,
    execution_source: context.execution_source,
    adapter: context.adapter,
    ...normalized.usage,
    adapter_elapsed_ms: context.adapter_elapsed_ms ?? null,
    metrics_complete: normalized.metrics_complete,
    unknown_fields: normalized.unknown_fields,
    recorded_at,
  };
  const validation = validateUsageRecord(record);
  return validation.ok
    ? { ok: true, errors: [], record }
    : { ok: false, errors: validation.errors, record: null };
}

export function validateUsageRecord(record) {
  const schemaValidation = validateJsonSchema(record, USAGE_RECORD_SCHEMA);
  const errors = [...schemaValidation.errors];
  if (!isPlainObject(record)) return { ok: false, errors: ['usage record must be an object'] };
  if (record.schema !== 'codeforge.usage-record/v1') errors.push('usage record schema invalid');
  for (const field of ['request_id', 'trace_id', 'task_id', 'node_id', 'role_id', 'usage_id']) {
    if (typeof record[field] !== 'string' || record[field].length === 0) errors.push(`${field} required`);
  }
  if (!/^CF-\d{4}-\d{3}$/.test(record.task_id ?? '')) errors.push('task_id invalid');
  if (!['succeeded', 'failed', 'needs_approval', 'rejected'].includes(record.status)) errors.push('status invalid');
  if (!['real-host', 'local-command', 'local-verified', 'synthetic', 'not-executed'].includes(record.execution_source)) errors.push('execution_source invalid');
  if (!['evidence-import', 'command'].includes(record.adapter)) errors.push('adapter invalid');
  const normalized = normalizeHostUsage({
    source: record.source,
    ...Object.fromEntries(METRIC_FIELDS.map((field) => [field, record[field] ?? null])),
  });
  if (!normalized.ok) errors.push(...normalized.errors.map((error) => `usage.${error}`));
  if (record.metrics_complete !== normalized.metrics_complete) errors.push('metrics_complete does not match usage fields');
  if (!Array.isArray(record.unknown_fields)) errors.push('unknown_fields must be an array');
  else if (JSON.stringify([...record.unknown_fields].sort()) !== JSON.stringify([...normalized.unknown_fields].sort())) {
    errors.push('unknown_fields does not match null usage metrics');
  }
  if (record.adapter_elapsed_ms !== null && (!Number.isInteger(record.adapter_elapsed_ms) || record.adapter_elapsed_ms < 0)) errors.push('adapter_elapsed_ms invalid');
  if (typeof record.recorded_at !== 'string' || Number.isNaN(Date.parse(record.recorded_at))) errors.push('recorded_at invalid');
  return { ok: errors.length === 0, errors };
}

function walkUsageFiles(directory, output, depth = 0) {
  if (!fs.existsSync(directory) || depth > 12) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) walkUsageFiles(absolute, output, depth + 1);
    else if (entry.isFile() && entry.name === 'usage.json') output.push(absolute);
  }
}

export function collectUsageRecords(root = path.join(ROOT, 'state', 'real')) {
  const files = [];
  walkUsageFiles(path.resolve(ROOT, root), files);
  const records = [];
  const invalid = [];
  for (const file of files) {
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const validation = validateUsageRecord(record);
      if (validation.ok) records.push({ file, record });
      else invalid.push({ file, errors: validation.errors });
    } catch (error) {
      invalid.push({ file, errors: [error.message] });
    }
  }
  return { records, invalid, files: files.length };
}

function sumKnown(records, field) {
  const values = records.map((record) => record[field]).filter((value) => typeof value === 'number' && Number.isFinite(value));
  return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
}

export function summarizeUsage(input) {
  const entries = Array.isArray(input) ? input : input?.records ?? [];
  const records = entries.map((item) => item.record ?? item);
  const hostReported = records.filter((record) => record.source === 'host-reported');
  const unavailable = records.filter((record) => record.source === 'unavailable');
  const complete = hostReported.filter((record) => record.metrics_complete === true);
  const allComplete = records.length > 0 && complete.length === records.length;
  const coverage = (field) => records.length ? Number((records.filter((record) => record[field] !== null && record[field] !== undefined).length / records.length).toFixed(4)) : 0;
  const avg = (field) => {
    const values = hostReported.map((record) => record[field]).filter((value) => typeof value === 'number');
    return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
  };
  return {
    schema: 'codeforge.usage-summary/v1',
    total_records: records.length,
    by_source: { 'host-reported': hostReported.length, unavailable: unavailable.length },
    metrics_complete_records: complete.length,
    coverage: {
      total_tokens: coverage('total_tokens'),
      cost_usd: coverage('cost_usd'),
      latency_ms: coverage('latency_ms'),
      retries: coverage('retries'),
      human_interventions: coverage('human_interventions'),
      model_actual: coverage('model_actual'),
    },
    total_tokens: allComplete ? sumKnown(records, 'total_tokens') : null,
    known_total_tokens: sumKnown(records, 'total_tokens'),
    cost_usd: records.length > 0 && coverage('cost_usd') === 1 ? sumKnown(records, 'cost_usd') : null,
    known_cost_usd: sumKnown(records, 'cost_usd'),
    avg_latency_ms: avg('latency_ms'),
    avg_first_token_ms: avg('first_token_ms'),
    note: 'Unknown metrics remain null. known_* sums are partial and must not be presented as complete actuals.',
  };
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const [key, inline] = token.slice(2).split('=', 2);
    if (inline !== undefined) options[key] = inline;
    else if (argv[index + 1] && !argv[index + 1].startsWith('--')) options[key] = argv[++index];
    else options[key] = true;
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const [command = 'summary', ...args] = process.argv.slice(2);
  const options = parseArgs(args);
  if (command === 'summary') {
    const collected = collectUsageRecords(options.root ?? path.join(ROOT, 'state', 'real'));
    console.log(JSON.stringify({ ...summarizeUsage(collected), invalid: collected.invalid, files: collected.files }, null, 2));
    if (collected.invalid.length) process.exitCode = 1;
  } else if (command === 'validate') {
    if (!options.file) throw new Error('--file required');
    const record = JSON.parse(fs.readFileSync(path.resolve(ROOT, options.file), 'utf8'));
    const result = validateUsageRecord(record);
    console.log(JSON.stringify({ ...result, file: options.file, sha256: sha256File(path.resolve(ROOT, options.file)) }, null, 2));
    if (!result.ok) process.exitCode = 1;
  } else {
    console.error(`unknown command: ${command}`);
    process.exitCode = 1;
  }
}
