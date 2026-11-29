import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authorizeTools } from './permission-gate.mjs';
import { scanTextForSecrets } from './quality-gate.mjs';
import { appendEvent } from './observability.mjs';
import { runSandboxed, loadSandboxPolicy } from './sandbox-v3.mjs';
import { createHandoff } from './handoff.mjs';
import { createUsageRecord, normalizeHostUsage, sha256File, summarizeUsage } from './usage-meter.mjs';
import { loadJsonSchema, validateJsonSchema } from './schema-validator.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_STATE_ROOT = path.join(ROOT, 'state', 'real');
const DEFAULT_EVENTS_FILE = path.join(ROOT, 'state', 'real', 'events.jsonl');
const DEFAULT_AUDIT_FILE = path.join(ROOT, 'state', 'real', 'audit', 'permissions.jsonl');
const DEFAULT_POLICY_FILE = path.join(ROOT, 'specs', 'm4', 'sandbox-policy.v3.json');
const REQUEST_FIELDS = new Set([
  'schema', 'request_id', 'trace_id', 'task_id', 'node_id', 'role_id', 'stage',
  'objective', 'inputs', 'constraints', 'deliverable', 'acceptance', 'permissions',
  'approval', 'tools', 'model_requested', 'timeout_ms', 'adapter', 'created_at',
]);
const RESPONSE_FIELDS = new Set([
  'schema', 'request_id', 'trace_id', 'status', 'summary', 'evidence', 'changed_files',
  'risks', 'next_action', 'usage', 'error', 'approval', 'execution',
]);
const ENVELOPE_FIELDS = new Set([
  'status', 'summary', 'evidence', 'changed_files', 'risks', 'next_action', 'usage', 'error', 'approval',
]);
const EXECUTION_SOURCES = new Set(['real-host', 'local-command', 'local-verified', 'synthetic', 'not-executed']);
const STATUSES = new Set(['succeeded', 'failed', 'needs_approval', 'rejected']);
const SHELL_META = /[;|&<>`$\n\r]/;
const HOST_REQUEST_SCHEMA = loadJsonSchema(path.join(ROOT, 'specs', 'm4', 'host-request.schema.json'));
const HOST_RESPONSE_SCHEMA = loadJsonSchema(path.join(ROOT, 'specs', 'm4', 'host-response.schema.json'));
const ADAPTER_REQUIRED_TOOLS = Object.freeze({ command: 'terminal', 'evidence-import': 'filesystem.read' });

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isIso(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function safeRelative(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false;
  if (/^([A-Za-z]:[\\/]|\\\\|\/)/.test(value)) return false;
  if (SHELL_META.test(value)) return false;
  const parts = value.split(/[\\/]+/);
  return parts.every((part) => part !== '..' && part !== '.');
}

function stringArray(value, minItems = 0) {
  return Array.isArray(value) && value.length >= minItems && value.every((item) => typeof item === 'string' && item.length > 0);
}

function unknownFields(value, allowed) {
  return Object.keys(value ?? {}).filter((key) => !allowed.has(key));
}

function validatePermissions(permissions, errors) {
  if (!isObject(permissions)) {
    errors.push('permissions must be an object');
    return;
  }
  if (unknownFields(permissions, new Set(['allowed', 'denied', 'requires_approval'])).length) errors.push('permissions has unknown fields');
  for (const field of ['allowed', 'denied', 'requires_approval']) {
    if (!stringArray(permissions[field])) errors.push(`permissions.${field} must be a string array`);
  }
  if (Array.isArray(permissions.allowed) && Array.isArray(permissions.denied)) {
    const overlap = permissions.allowed.filter((tool) => permissions.denied.includes(tool));
    if (overlap.length) errors.push(`permissions allow/deny overlap: ${overlap.join(', ')}`);
  }
  if (Array.isArray(permissions.denied) && Array.isArray(permissions.requires_approval)) {
    const overlap = permissions.denied.filter((tool) => permissions.requires_approval.includes(tool));
    if (overlap.length) errors.push(`permissions deny/approval overlap: ${overlap.join(', ')}`);
  }
}

export function createHostRequest(input = {}) {
  const permissions = input.permissions ?? { allowed: [], denied: [], requires_approval: [] };
  const approvalRequired = input.approval?.required === true;
  return {
    schema: 'codeforge.host-request/v1',
    request_id: input.request_id ?? `req-${crypto.randomUUID()}`,
    trace_id: input.trace_id ?? `tr-${crypto.randomUUID()}`,
    task_id: input.task_id,
    node_id: input.node_id,
    role_id: input.role_id,
    stage: input.stage,
    objective: input.objective,
    inputs: input.inputs ?? [],
    constraints: input.constraints ?? [],
    deliverable: input.deliverable,
    acceptance: input.acceptance ?? [],
    permissions,
    approval: input.approval ?? {
      required: approvalRequired,
      status: approvalRequired ? 'pending' : 'not_required',
      approved_by: null,
      approved_at: null,
      comments: null,
    },
    tools: input.tools ?? permissions.allowed ?? [],
    model_requested: input.model_requested ?? null,
    timeout_ms: input.timeout_ms ?? 30000,
    adapter: input.adapter ?? 'evidence-import',
    created_at: input.created_at ?? new Date().toISOString(),
  };
}

export function validateHostRequest(request) {
  const schemaValidation = validateJsonSchema(request, HOST_REQUEST_SCHEMA);
  const errors = [...schemaValidation.errors];
  if (!isObject(request)) return { ok: false, errors: ['host request must be an object'] };
  if (request.schema !== 'codeforge.host-request/v1') errors.push('request.schema invalid');
  const extra = unknownFields(request, REQUEST_FIELDS);
  if (extra.length) errors.push(`unknown request fields: ${extra.join(', ')}`);
  if (!/^req-[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(request.request_id ?? '')) errors.push('request_id invalid');
  if (!/^tr-[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(request.trace_id ?? '')) errors.push('trace_id invalid');
  if (!/^CF-\d{4}-\d{3}$/.test(request.task_id ?? '')) errors.push('task_id invalid');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(request.node_id ?? '')) errors.push('node_id invalid');
  if (typeof request.role_id !== 'string' || request.role_id.length < 2) errors.push('role_id invalid');
  if (!['plan', 'build', 'gate', 'deliver', 'review'].includes(request.stage)) errors.push('stage invalid');
  for (const field of ['objective', 'deliverable']) {
    if (typeof request[field] !== 'string' || request[field].trim().length < 2) errors.push(`${field} too short`);
  }
  for (const field of ['inputs', 'constraints']) {
    if (!stringArray(request[field])) errors.push(`${field} must be a string array`);
  }
  if (!stringArray(request.acceptance, 1)) errors.push('acceptance must be a non-empty string array');
  if (!stringArray(request.tools) || new Set(request.tools).size !== request.tools.length) errors.push('tools must be a unique string array');
  if (request.model_requested !== null && (typeof request.model_requested !== 'string' || request.model_requested.length > 120)) errors.push('model_requested invalid');
  if (!Number.isInteger(request.timeout_ms) || request.timeout_ms < 1 || request.timeout_ms > 300000) errors.push('timeout_ms invalid');
  if (!['evidence-import', 'command'].includes(request.adapter)) errors.push('adapter invalid');
  if (!isIso(request.created_at)) errors.push('created_at invalid');
  validatePermissions(request.permissions, errors);

  const approval = request.approval;
  if (!isObject(approval)) errors.push('approval must be an object');
  else {
    if (unknownFields(approval, new Set(['required', 'status', 'approved_by', 'approved_at', 'comments'])).length) errors.push('approval has unknown fields');
    if (typeof approval.required !== 'boolean') errors.push('approval.required must be boolean');
    if (!['not_required', 'pending', 'approved', 'rejected'].includes(approval.status)) errors.push('approval.status invalid');
    if (approval.required === false && approval.status !== 'not_required') errors.push('non-required approval must have not_required status');
    if (approval.required === true && approval.status === 'not_required') errors.push('required approval cannot be not_required');
    if (approval.status === 'approved' && (
      typeof approval.approved_by !== 'string' || approval.approved_by.trim().length === 0 || !isIso(approval.approved_at)
    )) errors.push('approved approval requires a non-empty approved_by and approved_at');
    if (approval.status !== 'approved' && (approval.approved_by !== null || approval.approved_at !== null)) {
      errors.push('non-approved approval must not contain approver or approval time');
    }
  }
  return { ok: errors.length === 0, errors };
}

function validateExecution(execution, adapter, errors) {
  if (!isObject(execution)) {
    errors.push('execution must be an object');
    return;
  }
  if (unknownFields(execution, new Set(['source', 'adapter', 'trust', 'started_at', 'ended_at', 'adapter_elapsed_ms'])).length) errors.push('execution has unknown fields');
  if (!EXECUTION_SOURCES.has(execution.source)) errors.push('execution.source invalid');
  if (execution.adapter !== adapter) errors.push('execution.adapter does not match request adapter');
  if (!['operator-attested', 'direct', 'local', 'synthetic'].includes(execution.trust)) errors.push('execution.trust invalid');
  if (!isIso(execution.started_at) || !isIso(execution.ended_at)) errors.push('execution timestamps invalid');
  if (isIso(execution.started_at) && isIso(execution.ended_at) && Date.parse(execution.ended_at) < Date.parse(execution.started_at)) errors.push('execution ended before started');
  if (execution.adapter_elapsed_ms !== null && (!Number.isInteger(execution.adapter_elapsed_ms) || execution.adapter_elapsed_ms < 0)) errors.push('execution.adapter_elapsed_ms invalid');
  if (execution.source === 'real-host' && !['operator-attested', 'direct'].includes(execution.trust)) errors.push('real-host execution requires direct or operator-attested trust');
  if (execution.source === 'local-command' && (adapter !== 'command' || execution.trust !== 'local')) errors.push('local-command execution must be command/local');
  if (execution.source === 'local-verified' && (adapter !== 'evidence-import' || execution.trust !== 'local')) errors.push('local-verified execution must be evidence-import/local');
  if (execution.source === 'synthetic' && execution.trust !== 'synthetic') errors.push('synthetic execution requires synthetic trust');
  if (execution.source === 'not-executed' && execution.trust !== 'local') errors.push('not-executed requires local trust');
}

export function validateHostResponse(response, request = null) {
  const errors = [];
  if (!isObject(response)) return { ok: false, errors: ['host response must be an object'] };
  const normalized = normalizeHostUsage(response.usage);
  if (!normalized.ok) errors.push(...normalized.errors.map((error) => `usage.${error}`));
  const schemaValidation = validateJsonSchema({ ...response, usage: normalized.usage }, HOST_RESPONSE_SCHEMA);
  errors.push(...schemaValidation.errors);
  if (response.schema !== 'codeforge.host-response/v1') errors.push('response.schema invalid');
  const extra = unknownFields(response, RESPONSE_FIELDS);
  if (extra.length) errors.push(`unknown response fields: ${extra.join(', ')}`);
  if (request) {
    if (response.request_id !== request.request_id) errors.push('response request_id mismatch');
    if (response.trace_id !== request.trace_id) errors.push('response trace_id mismatch');
  }
  if (!STATUSES.has(response.status)) errors.push('status invalid');
  if (typeof response.summary !== 'string' || response.summary.trim().length < 2) errors.push('summary too short');
  for (const field of ['evidence', 'changed_files', 'risks']) {
    if (!stringArray(response[field])) errors.push(`${field} must be a string array`);
  }
  if (response.evidence?.some((item) => !safeRelative(item) && !path.isAbsolute(item))) errors.push('evidence contains unsafe path');
  if (response.changed_files?.some((item) => !safeRelative(item))) errors.push('changed_files must be safe relative paths');
  if (typeof response.next_action !== 'string' || response.next_action.trim().length < 2) errors.push('next_action too short');
  if (response.status === 'failed' && !isObject(response.error)) errors.push('failed response requires error');
  if (response.status !== 'failed' && response.error !== null) errors.push('non-failed response must have error=null');
  if (isObject(response.error)) {
    if (unknownFields(response.error, new Set(['code', 'message', 'retryable'])).length) errors.push('error has unknown fields');
    if (typeof response.error.code !== 'string' || typeof response.error.message !== 'string' || typeof response.error.retryable !== 'boolean') errors.push('error fields invalid');
  }
  if (!isObject(response.approval)) errors.push('approval must be an object');
  else {
    if (unknownFields(response.approval, new Set(['required', 'reason', 'approved_by'])).length) errors.push('response approval has unknown fields');
    if (typeof response.approval.required !== 'boolean') errors.push('response approval.required invalid');
    if (response.status === 'needs_approval' && (!response.approval.required || typeof response.approval.reason !== 'string')) errors.push('needs_approval requires approval reason');
  }
  validateExecution(response.execution, request?.adapter ?? response.execution?.adapter, errors);
  if (response.execution?.source === 'local-command' && ['needs_approval', 'rejected'].includes(response.status)) errors.push('command adapter cannot report approval/rejected after execution');
  return { ok: errors.length === 0, errors };
}

function resolveEvidence(evidenceRoot, value) {
  if (typeof value !== 'string' || value.length === 0) return { ok: false, reason: 'evidence path must be a non-empty string' };
  const root = fs.existsSync(evidenceRoot) ? fs.realpathSync(evidenceRoot) : path.resolve(evidenceRoot);
  const candidate = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value);
  if (!inside(root, candidate)) return { ok: false, reason: 'evidence path escapes evidence root' };
  if (!fs.existsSync(candidate)) return { ok: false, reason: 'evidence file does not exist' };
  if (!fs.statSync(candidate).isFile()) return { ok: false, reason: 'evidence path is not a file' };
  const real = fs.realpathSync(candidate);
  if (!inside(root, real)) return { ok: false, reason: 'evidence symlink escapes evidence root' };
  return { ok: true, absolute: real };
}

function scanEvidenceFile(file) {
  try {
    const buffer = fs.readFileSync(file);
    if (buffer.includes(0)) return [{ pattern: 'binary-evidence', sample: '' }];
    return scanTextForSecrets(buffer.toString('utf8'));
  } catch {
    return [{ pattern: 'unreadable-file', sample: '' }];
  }
}

function validateResponseFiles(response, evidenceRoot) {
  const errors = [];
  const files = [];
  const root = fs.existsSync(evidenceRoot) ? fs.realpathSync(evidenceRoot) : path.resolve(evidenceRoot);
  for (const value of response.evidence ?? []) {
    const resolved = resolveEvidence(evidenceRoot, value);
    if (!resolved.ok) errors.push(`evidence ${value}: ${resolved.reason}`);
    else files.push(resolved.absolute);
  }
  for (const value of response.changed_files ?? []) {
    if (!safeRelative(value)) continue;
    const candidate = path.resolve(root, value);
    if (!inside(root, candidate)) {
      errors.push(`changed_files ${value}: path escapes evidence root`);
      continue;
    }
    if (!fs.existsSync(candidate)) continue;
    if (!fs.statSync(candidate).isFile()) continue;
    const real = fs.realpathSync(candidate);
    if (!inside(root, real)) {
      errors.push(`changed_files ${value}: symlink escapes evidence root`);
      continue;
    }
    files.push(real);
  }
  for (const file of [...new Set(files)]) {
    const hits = scanEvidenceFile(file);
    if (hits.some((hit) => hit.pattern === 'binary-evidence')) {
      errors.push(`binary evidence is not safely scannable: ${path.relative(root, file).replaceAll('\\', '/')}`);
    } else if (hits.length) {
      errors.push(`secret-like content detected in evidence file: ${path.relative(root, file).replaceAll('\\', '/')}`);
    }
  }
  return { ok: errors.length === 0, errors, files: [...new Set(files)] };
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}

function publicUsage(usage) {
  return normalizeHostUsage(usage).usage;
}

function baseResponse(request, status, summary, options = {}) {
  const at = options.at ?? new Date().toISOString();
  return {
    schema: 'codeforge.host-response/v1',
    request_id: request.request_id,
    trace_id: request.trace_id,
    status,
    summary,
    evidence: options.evidence ?? [],
    changed_files: options.changed_files ?? [],
    risks: options.risks ?? [],
    next_action: options.next_action ?? 'Review the recorded evidence and continue or stop according to the gate result.',
    usage: options.usage ?? { source: 'unavailable' },
    error: options.error ?? null,
    approval: options.approval ?? { required: false, reason: null, approved_by: null },
    execution: options.execution ?? {
      source: 'not-executed',
      adapter: request.adapter,
      trust: 'local',
      started_at: at,
      ended_at: at,
      adapter_elapsed_ms: 0,
    },
  };
}

function defaultCommandPolicy() {
  const policy = loadSandboxPolicy(DEFAULT_POLICY_FILE);
  return {
    ...policy,
    workspace_root: 'state/real/workspaces',
    report_file: 'state/real/audit/sandbox-report.json',
    audit_file: 'state/real/audit/sandbox.jsonl',
    residual_risks: [
      ...policy.residual_risks,
      'runtime-host command adapter is policy-only and does not provide OS-level file or network isolation',
    ],
  };
}

function parseCommandEnvelope(stdout) {
  const lines = String(stdout).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) throw new Error('command adapter produced no JSON envelope');
  const envelope = JSON.parse(lines.at(-1));
  if (!isObject(envelope)) throw new Error('command adapter envelope must be an object');
  const extra = unknownFields(envelope, ENVELOPE_FIELDS);
  if (extra.length) throw new Error(`command envelope has unknown fields: ${extra.join(', ')}`);
  return envelope;
}

function responseFromEnvelope(request, envelope, startedAt, elapsed) {
  const usage = normalizeHostUsage(envelope.usage);
  if (!usage.ok) throw new Error(usage.errors.join('; '));
  if (usage.usage.source === 'host-reported') throw new Error('command adapter cannot assert host-reported usage');
  return {
    schema: 'codeforge.host-response/v1',
    request_id: request.request_id,
    trace_id: request.trace_id,
    status: envelope.status,
    summary: envelope.summary,
    evidence: envelope.evidence ?? [],
    changed_files: envelope.changed_files ?? [],
    risks: envelope.risks ?? [],
    next_action: envelope.next_action,
    usage: usage.usage,
    error: envelope.error ?? null,
    approval: envelope.approval ?? { required: false, reason: null, approved_by: null },
    execution: {
      source: 'local-command',
      adapter: 'command',
      trust: 'local',
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      adapter_elapsed_ms: elapsed,
    },
  };
}

function persistTrace(directory, request, response, usageRecord, options) {
  writeJsonAtomic(path.join(directory, 'request.json'), request);
  appendEvent(options.eventsFile, {
    event: 'host_request', request_id: request.request_id, trace_id: request.trace_id,
    task_id: request.task_id, node_id: request.node_id, role_id: request.role_id, adapter: request.adapter,
  });
  writeJsonAtomic(path.join(directory, 'response.json'), response);
  writeJsonAtomic(path.join(directory, 'usage.json'), usageRecord);
  const handoff = createHandoff({
    node_id: request.node_id,
    role_id: request.role_id,
    decision: response.summary,
    evidence: response.evidence,
    changed_files: response.changed_files,
    risks: response.risks,
    next_action: response.next_action,
    ...(usageRecord.total_tokens !== null ? { tokens_used: usageRecord.total_tokens } : {}),
  });
  writeJsonAtomic(path.join(directory, 'handoff.json'), handoff);
  const files = ['request.json', 'response.json', 'usage.json', 'handoff.json'].map((name) => ({
    path: name,
    sha256: sha256File(path.join(directory, name)),
  }));
  const manifest = {
    schema: 'codeforge.runtime-trace/v1',
    request_id: request.request_id,
    trace_id: request.trace_id,
    task_id: request.task_id,
    node_id: request.node_id,
    role_id: request.role_id,
    status: response.status,
    execution_source: response.execution.source,
    usage_source: usageRecord.source,
    metrics_complete: usageRecord.metrics_complete,
    files,
    recorded_at: options.at ?? new Date().toISOString(),
  };
  writeJsonAtomic(path.join(directory, 'manifest.json'), manifest);
  appendEvent(options.eventsFile, {
    event: 'host_response', request_id: request.request_id, trace_id: request.trace_id,
    task_id: request.task_id, node_id: request.node_id, role_id: request.role_id,
    status: response.status, execution_source: response.execution.source, usage_source: usageRecord.source,
    metrics_complete: usageRecord.metrics_complete, evidence: response.evidence,
  });
  appendEvent(options.eventsFile, {
    event: 'usage_recorded', request_id: request.request_id, trace_id: request.trace_id,
    task_id: request.task_id, node_id: request.node_id, role_id: request.role_id,
    source: usageRecord.source, total_tokens: usageRecord.total_tokens, cost_usd: usageRecord.cost_usd,
    latency_ms: usageRecord.latency_ms, metrics_complete: usageRecord.metrics_complete,
  });
  return { handoff, manifest };
}

function rejectBeforePersist(directory, request, reason, options) {
  const at = options.at ?? new Date().toISOString();
  writeJsonAtomic(path.join(directory, 'rejection.json'), {
    schema: 'codeforge.runtime-rejection/v1',
    request_id: request.request_id,
    trace_id: request.trace_id,
    task_id: request.task_id,
    node_id: request.node_id,
    role_id: request.role_id,
    reason,
    at,
  });
  appendEvent(options.eventsFile, {
    event: 'host_rejected', request_id: request.request_id, trace_id: request.trace_id,
    task_id: request.task_id, node_id: request.node_id, role_id: request.role_id, reason,
  });
}

export function executeHostRequest(options) {
  const request = options.request;
  const validation = validateHostRequest(request);
  if (!validation.ok) return { ok: false, recorded: false, status: 'invalid_request', errors: validation.errors };
  const team = JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));
  if (!team.members.some((member) => member.id === request.role_id)) {
    return { ok: false, recorded: false, status: 'invalid_request', errors: ['unknown role_id'] };
  }
  if (options.adapter && options.adapter !== request.adapter) {
    return { ok: false, recorded: false, status: 'invalid_request', errors: ['adapter option does not match request.adapter'] };
  }
  const requestHits = scanTextForSecrets(JSON.stringify(request));
  if (requestHits.length) return { ok: false, recorded: false, status: 'rejected', errors: ['secret-like content detected in host request'] };

  const stateRoot = path.resolve(ROOT, options.stateRoot ?? DEFAULT_STATE_ROOT);
  const eventsFile = path.resolve(ROOT, options.eventsFile ?? DEFAULT_EVENTS_FILE);
  const auditFile = path.resolve(ROOT, options.auditFile ?? DEFAULT_AUDIT_FILE);
  const evidenceRoot = path.resolve(ROOT, options.evidenceRoot ?? ROOT);
  const directory = path.join(stateRoot, request.task_id, request.node_id, request.request_id);
  if (fs.existsSync(directory)) return { ok: false, recorded: false, status: 'duplicate_request', errors: ['request_id already has a trace directory'] };
  fs.mkdirSync(directory, { recursive: true });
  const context = { ...options, eventsFile, auditFile, evidenceRoot, at: options.at ?? new Date().toISOString() };

  const card = {
    task_id: request.task_id,
    permissions: request.permissions,
    approval: request.approval,
  };
  const decisions = authorizeTools({
    roleId: request.role_id,
    tools: request.tools,
    card,
    approved: request.approval.status === 'approved',
    auditFile,
    at: context.at,
  });
  const denied = decisions.find((decision) => decision.decision === 'deny');
  const approval = decisions.find((decision) => decision.decision === 'requires_approval');
  let response;
  if (denied) {
    response = baseResponse(request, 'rejected', `Execution denied: ${denied.reason}`, {
      error: null,
      risks: [denied.reason],
      at: context.at,
    });
  } else if (request.approval.required && request.approval.status === 'rejected') {
    response = baseResponse(request, 'rejected', 'Execution denied: request-level approval was rejected.', {
      risks: ['request-level approval rejected'],
      at: context.at,
    });
  } else if (request.approval.required && request.approval.status !== 'approved') {
    response = baseResponse(request, 'needs_approval', `Explicit approval required: request-level approval is ${request.approval.status}.`, {
      approval: { required: true, reason: `request-level approval is ${request.approval.status}`, approved_by: null },
      risks: ['request-level approval pending'],
      at: context.at,
    });
  } else if (approval) {
    response = baseResponse(request, 'needs_approval', `Explicit approval required: ${approval.reason}`, {
      approval: { required: true, reason: approval.reason, approved_by: null },
      at: context.at,
    });
  } else if (!decisions.some((decision) => decision.tool === ADAPTER_REQUIRED_TOOLS[request.adapter] && decision.decision === 'allow')) {
    const requiredTool = ADAPTER_REQUIRED_TOOLS[request.adapter];
    response = baseResponse(request, 'rejected', `Adapter ${request.adapter} requires an explicit allow decision for ${requiredTool}.`, {
      risks: [`missing adapter capability: ${requiredTool}`],
      at: context.at,
    });
  } else if (request.adapter === 'command') {
    const startedAt = context.at;
    const started = Date.now();
    const policy = options.policy ?? (options.policyFile ? loadSandboxPolicy(path.resolve(ROOT, options.policyFile)) : defaultCommandPolicy());
    const workspace = path.resolve(ROOT, options.workspace ?? '');
    if (!options.workspace) {
      response = baseResponse(request, 'failed', 'Command adapter requires a workspace.', {
        error: { code: 'workspace_required', message: 'Command adapter requires a workspace.', retryable: false },
        at: context.at,
      });
    } else if (!options.script || !safeRelative(options.script) || !options.script.endsWith('.js')) {
      response = baseResponse(request, 'failed', 'Command adapter requires a safe workspace-relative .js script.', {
        error: { code: 'script_invalid', message: 'Command adapter requires a safe workspace-relative .js script.', retryable: false },
        at: context.at,
      });
    } else {
      const run = runSandboxed({
        workspace,
        command: 'node',
        args: [options.script],
        timeoutMs: request.timeout_ms,
        policy,
        auditFile: path.resolve(ROOT, options.sandboxAuditFile ?? policy.audit_file ?? 'state/real/audit/sandbox.jsonl'),
      });
      const elapsed = Date.now() - started;
      if (!run.ok) {
        response = baseResponse(request, 'failed', `Sandboxed command failed: ${run.reason}`, {
          error: {
            code: run.timedOut ? 'sandbox_timeout' : (run.denied || run.policyBlocked) ? 'sandbox_denied' : 'command_failed',
            message: run.reason,
            retryable: run.timedOut === true,
          },
          execution: {
            source: 'local-command', adapter: 'command', trust: 'local', started_at: startedAt,
            ended_at: new Date().toISOString(), adapter_elapsed_ms: elapsed,
          },
        });
      } else {
        try {
          if (scanTextForSecrets(run.stdout).length) throw new Error('secret-like content detected in command output');
          response = responseFromEnvelope(request, parseCommandEnvelope(run.stdout), startedAt, elapsed);
        } catch (error) {
          response = baseResponse(request, 'failed', 'Command adapter returned an invalid response envelope.', {
            error: { code: 'invalid_envelope', message: error.message, retryable: false },
            execution: {
              source: 'local-command', adapter: 'command', trust: 'local', started_at: startedAt,
              ended_at: new Date().toISOString(), adapter_elapsed_ms: elapsed,
            },
          });
        }
      }
    }
  } else {
    let imported;
    try {
      imported = options.hostResponse ?? JSON.parse(fs.readFileSync(path.resolve(ROOT, options.responseFile), 'utf8'));
    } catch (error) {
      response = baseResponse(request, 'failed', 'Host response evidence could not be read.', {
        error: { code: 'response_unreadable', message: error.message, retryable: false },
        at: context.at,
      });
    }
    if (imported) {
      const rawHits = scanTextForSecrets(JSON.stringify(imported));
      if (rawHits.length) {
        rejectBeforePersist(directory, request, 'secret-like content detected in imported host response', context);
        return { ok: false, recorded: false, status: 'rejected', errors: ['secret-like content detected in imported host response'], directory };
      }
      response = imported;
      if (response.execution?.source === 'real-host' && options.trustedHostResponse !== true) {
        rejectBeforePersist(directory, request, 'real-host evidence requires explicit trusted import', context);
        return { ok: false, recorded: false, status: 'rejected', errors: ['real-host evidence requires explicit trusted import'], directory };
      }
      if (response.usage?.source === 'host-reported' && options.trustedHostResponse !== true) {
        rejectBeforePersist(directory, request, 'host-reported usage requires explicit trusted import', context);
        return { ok: false, recorded: false, status: 'rejected', errors: ['host-reported usage requires explicit trusted import'], directory };
      }
    }
  }

  const responseValidation = validateHostResponse(response, request);
  if (!responseValidation.ok) {
    rejectBeforePersist(directory, request, 'host response validation failed', context);
    return { ok: false, recorded: false, status: 'invalid_response', errors: responseValidation.errors, response, directory };
  }
  const responseHits = scanTextForSecrets(JSON.stringify(response));
  if (responseHits.length) {
    rejectBeforePersist(directory, request, 'secret-like content detected in host response', context);
    return { ok: false, recorded: false, status: 'rejected', errors: ['secret-like content detected in host response'], directory };
  }
  const fileValidation = validateResponseFiles(response, evidenceRoot);
  if (!fileValidation.ok) {
    rejectBeforePersist(directory, request, 'host response evidence validation failed', context);
    return { ok: false, recorded: false, status: 'invalid_evidence', errors: fileValidation.errors, response, directory };
  }
  response.usage = publicUsage(response.usage);
  const usageResult = createUsageRecord(response.usage, {
    request_id: request.request_id,
    trace_id: request.trace_id,
    task_id: request.task_id,
    node_id: request.node_id,
    role_id: request.role_id,
    status: response.status,
    execution_source: response.execution.source,
    adapter: request.adapter,
    adapter_elapsed_ms: response.execution.adapter_elapsed_ms,
  }, { at: context.at });
  if (!usageResult.ok) {
    rejectBeforePersist(directory, request, 'usage record validation failed', context);
    return { ok: false, recorded: false, status: 'invalid_usage', errors: usageResult.errors, response, directory };
  }
  const persisted = persistTrace(directory, request, response, usageResult.record, context);
  return {
    ok: response.status === 'succeeded',
    recorded: true,
    status: response.status,
    request,
    response,
    usage: usageResult.record,
    handoff: persisted.handoff,
    manifest: persisted.manifest,
    directory,
  };
}

function walkFiles(directory, name, output, depth = 0) {
  if (!fs.existsSync(directory) || depth > 12) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(absolute, name, output, depth + 1);
    else if (entry.isFile() && entry.name === name) output.push(absolute);
  }
}

export function summarizeRuntime(root = DEFAULT_STATE_ROOT) {
  const files = [];
  walkFiles(path.resolve(ROOT, root), 'usage.json', files);
  const records = [];
  const responses = [];
  const invalid = [];
  for (const file of files) {
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      records.push({ file, record });
      const responseFile = path.join(path.dirname(file), 'response.json');
      if (fs.existsSync(responseFile)) responses.push(JSON.parse(fs.readFileSync(responseFile, 'utf8')));
    } catch (error) {
      invalid.push({ file, errors: [error.message] });
    }
  }
  const byStatus = {};
  const byExecutionSource = {};
  for (const response of responses) {
    byStatus[response.status] = (byStatus[response.status] ?? 0) + 1;
    byExecutionSource[response.execution.source] = (byExecutionSource[response.execution.source] ?? 0) + 1;
  }
  return {
    schema: 'codeforge.runtime-summary/v1',
    root: path.relative(ROOT, path.resolve(ROOT, root)).replaceAll('\\', '/'),
    tasks: new Set(records.map((item) => item.record.task_id)).size,
    nodes: new Set(records.map((item) => `${item.record.task_id}:${item.record.node_id}`)).size,
    by_status: byStatus,
    by_execution_source: byExecutionSource,
    usage: summarizeUsage(records),
    invalid,
  };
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
  if (command === 'run') {
    if (!options.request) throw new Error('--request required');
    const request = JSON.parse(fs.readFileSync(path.resolve(ROOT, options.request), 'utf8'));
    const result = executeHostRequest({
      request,
      adapter: options.adapter,
      responseFile: options.response,
      workspace: options.workspace,
      script: options.script,
      policyFile: options['policy-file'],
      stateRoot: options['state-root'],
      eventsFile: options['events-file'],
      auditFile: options['audit-file'],
      evidenceRoot: options['evidence-root'],
      trustedHostResponse: options.trusted === true,
      at: options.at,
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } else if (command === 'validate-request' || command === 'validate-response') {
    if (!options.file) throw new Error('--file required');
    const value = JSON.parse(fs.readFileSync(path.resolve(ROOT, options.file), 'utf8'));
    const result = command === 'validate-request' ? validateHostRequest(value) : validateHostResponse(value);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } else if (command === 'summary') {
    const result = summarizeRuntime(options.root ?? DEFAULT_STATE_ROOT);
    console.log(JSON.stringify(result, null, 2));
    if (result.usage.total_records && result.invalid.length) process.exitCode = 1;
  } else {
    console.error(`unknown command: ${command}`);
    process.exitCode = 1;
  }
}
