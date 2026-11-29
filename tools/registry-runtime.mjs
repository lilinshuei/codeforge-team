import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_STATE_FILE = path.join(ROOT, 'state', 'registry-runtime', 'registry.json');
const DEFAULT_PROJECTION_FILE = path.join(ROOT, 'specs', 'agent-registry.v2.json');
const SCHEMA = 'codeforge.runtime-registry/v1';
const EVIDENCE_SCHEMA = 'codeforge.execution-evidence/v1';
const HEALTH_VALUES = new Set(['unknown', 'offline', 'stale', 'online', 'degraded', 'verified-local']);
const RUNNABLE_HEALTH = new Set(['online', 'verified-local']);
const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const STATUS_ALIASES = Object.freeze({
  success: 'succeeded',
  succeeded: 'succeeded',
  completed: 'succeeded',
  complete: 'succeeded',
  done: 'succeeded',
  failed: 'failed',
  failure: 'failed',
  timeout: 'failed',
  timed_out: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
});
const EVIDENCE_INPUT_FIELDS = new Set([
  'request_id',
  'trace_id',
  'task_id',
  'node_id',
  'role_id',
  'status',
  'evidence_path',
  'source',
  'usage',
]);
const USAGE_FIELDS = new Set([
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'reported_by',
  'model',
  'cost_usd',
  'duration_ms',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

function ok(result = {}) {
  return { ok: true, ...result };
}

function fail(code, message, details = undefined) {
  return { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } };
}

function normalizeStatus(value) {
  if (typeof value !== 'string') return null;
  return STATUS_ALIASES[value.trim().toLowerCase()] ?? null;
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function toIso(value, fallback) {
  const candidate = value ?? fallback;
  const date = candidate instanceof Date ? candidate : new Date(candidate);
  if (Number.isNaN(date.getTime())) throw new TypeError('timestamp must be a valid ISO-8601 date-time');
  return date.toISOString();
}

function validateUsage(value) {
  if (!isPlainObject(value)) return { error: 'usage must be an object' };
  for (const key of Object.keys(value)) {
    if (!USAGE_FIELDS.has(key)) return { error: `usage contains unknown field: ${key}` };
  }
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens']) {
    if (!Number.isInteger(value[key]) || value[key] < 0) {
      return { error: `usage.${key} must be a non-negative integer` };
    }
  }
  if (value.reported_by !== 'host') return { error: 'usage.reported_by must be host' };
  if (value.total_tokens !== value.input_tokens + value.output_tokens) {
    return { error: 'usage.total_tokens must equal input_tokens + output_tokens' };
  }
  if (value.model !== undefined && (typeof value.model !== 'string' || value.model.trim().length === 0)) {
    return { error: 'usage.model must be a non-empty string when present' };
  }
  if (value.cost_usd !== undefined && (typeof value.cost_usd !== 'number' || !Number.isFinite(value.cost_usd) || value.cost_usd < 0)) {
    return { error: 'usage.cost_usd must be a non-negative finite number when present' };
  }
  if (value.duration_ms !== undefined && (!Number.isInteger(value.duration_ms) || value.duration_ms < 0)) {
    return { error: 'usage.duration_ms must be a non-negative integer when present' };
  }
  return { value: { ...value } };
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function loadProjection(file = DEFAULT_PROJECTION_FILE) {
  const projectionFile = path.isAbsolute(file) ? file : path.resolve(ROOT, file);
  const raw = fs.readFileSync(projectionFile);
  const projection = JSON.parse(raw.toString('utf8'));
  if (projection.schema !== 'codeforge.agent-registry/v2') {
    throw new Error('projection schema must be codeforge.agent-registry/v2');
  }
  if (!Array.isArray(projection.agents) || projection.agents.length !== 40) {
    throw new Error('projection must contain exactly 40 roles');
  }
  const ids = new Set();
  for (const agent of projection.agents) {
    if (!validId(agent.id) || ids.has(agent.id)) throw new Error(`invalid or duplicate projected role: ${agent.id}`);
    ids.add(agent.id);
    if (!Number.isInteger(agent.max_concurrent) || agent.max_concurrent < 0) {
      throw new Error(`${agent.id}: max_concurrent must be a non-negative integer`);
    }
    if (typeof agent.concurrency_allowed !== 'boolean') {
      throw new Error(`${agent.id}: concurrency_allowed must be boolean`);
    }
  }
  return {
    file: projectionFile,
    sha256: sha256(raw),
    roles: projection.agents.map((agent) => ({
      role_id: agent.id,
      group: agent.group,
      max_concurrent: agent.max_concurrent,
      concurrency_allowed: agent.concurrency_allowed,
    })),
  };
}

export function createInitialState(projection, options = {}) {
  const now = typeof options.now === 'function' ? options.now() : options.now;
  const projectedAt = toIso(options.at, now ?? new Date().toISOString());
  return {
    schema: SCHEMA,
    registry_version: '1.0.0',
    projected_at: projectedAt,
    projection: {
      path: projection.file,
      sha256: projection.sha256,
      role_count: projection.roles.length,
    },
    policy: {
      max_active_permits: options.maxActivePermits ?? 8,
      stale_after_ms: options.staleAfterMs ?? 120000,
    },
    roles: projection.roles.map((role) => ({
      ...role,
      health: 'unknown',
      health_reason: 'no-heartbeat-no-evidence',
      health_since: projectedAt,
      runtime_ready: false,
      runtime_ready_revoked_at: null,
      last_heartbeat: null,
      last_seen_at: null,
      current_task: null,
      active_permits: [],
      readiness_evidence: null,
    })),
    permits: [],
    evidence: [],
    heartbeats: [],
  };
}

function validateLoadedState(state, projection) {
  if (!isPlainObject(state) || state.schema !== SCHEMA) throw new Error('runtime registry schema mismatch');
  if (state.projection?.sha256 !== projection.sha256 || state.projection?.role_count !== 40) {
    throw new Error('runtime registry projection drift; frozen projection changed');
  }
  if (!Array.isArray(state.roles) || state.roles.length !== 40) throw new Error('runtime registry must contain 40 roles');
  const projectedById = new Map(projection.roles.map((role) => [role.role_id, role]));
  const seen = new Set();
  for (const role of state.roles) {
    const projected = projectedById.get(role.role_id);
    if (!projected || seen.has(role.role_id)) throw new Error(`invalid runtime role: ${role.role_id}`);
    seen.add(role.role_id);
    if (role.group !== projected.group || role.max_concurrent !== projected.max_concurrent || role.concurrency_allowed !== projected.concurrency_allowed) {
      throw new Error(`${role.role_id}: runtime projection fields were modified`);
    }
    if (!HEALTH_VALUES.has(role.health) || typeof role.runtime_ready !== 'boolean') {
      throw new Error(`${role.role_id}: invalid health/runtime_ready state`);
    }
    if (!Array.isArray(role.active_permits)) throw new Error(`${role.role_id}: active_permits must be an array`);
  }
  if (seen.size !== 40) throw new Error('runtime registry role projection is incomplete');
  if (!Number.isInteger(state.policy?.max_active_permits) || state.policy.max_active_permits < 1 || state.policy.max_active_permits > 40) {
    throw new Error('policy.max_active_permits must be an integer in 1..40');
  }
  if (!Number.isInteger(state.policy?.stale_after_ms) || state.policy.stale_after_ms < 1) {
    throw new Error('policy.stale_after_ms must be a positive integer');
  }
  for (const key of ['permits', 'evidence', 'heartbeats']) {
    if (!Array.isArray(state[key])) throw new Error(`runtime registry ${key} must be an array`);
  }
}

function roleView(role, policy, at) {
  const age = role.last_seen_at ? Math.max(0, Date.parse(at) - Date.parse(role.last_seen_at)) : null;
  return {
    ...role,
    active_permit_count: role.active_permits.length,
    heartbeat_age_ms: role.last_heartbeat ? Math.max(0, Date.parse(at) - Date.parse(role.last_heartbeat)) : null,
    stale: age !== null && age >= policy.stale_after_ms && !['unknown', 'offline', 'stale'].includes(role.health),
  };
}

function evidenceIdentity(input) {
  return [input.request_id, input.trace_id, input.task_id, input.node_id, input.role_id].join('\n');
}

function evidenceIdFor(input, digest) {
  return `ev-${sha256(`${input.source}\n${evidenceIdentity(input)}\n${digest}`)}`;
}

function readEvidenceEnvelope(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('evidence_path must point to a regular file');
  if (stat.size === 0) throw new Error('evidence file is empty');
  if (stat.size > MAX_EVIDENCE_BYTES) throw new Error('evidence file exceeds 10 MiB');
  const raw = fs.readFileSync(file);
  const text = raw.toString('utf8').replace(/^\uFEFF/, '');
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error('evidence file is not valid JSON');
  }
  if (!isPlainObject(envelope)) throw new Error('evidence envelope must be an object');
  if (envelope.schema !== EVIDENCE_SCHEMA) throw new Error(`evidence schema must be ${EVIDENCE_SCHEMA}`);
  return { envelope, digest: sha256(raw), bytes: raw.length };
}

function matchEnvelope(input, envelope) {
  for (const key of ['request_id', 'trace_id', 'task_id', 'node_id', 'role_id', 'source']) {
    if (envelope[key] !== input[key]) throw new Error(`evidence envelope ${key} does not match import request`);
  }
  if (normalizeStatus(envelope.status) !== input.status) {
    throw new Error('evidence envelope status does not match import request');
  }
}

function normalizeEvidenceInput(input) {
  if (!isPlainObject(input)) return { error: 'execution evidence input must be an object' };
  for (const key of Object.keys(input)) {
    if (!EVIDENCE_INPUT_FIELDS.has(key)) return { error: `execution evidence contains unknown field: ${key}` };
  }
  for (const key of ['request_id', 'trace_id', 'task_id', 'node_id', 'role_id', 'evidence_path']) {
    if (typeof input[key] !== 'string' || input[key].trim().length === 0) {
      return { error: `${key} must be a non-empty string` };
    }
  }
  if (input.evidence_path.length > 4096) return { error: 'evidence_path is too long' };
  for (const key of ['request_id', 'trace_id', 'task_id', 'node_id', 'role_id']) {
    if (!validId(input[key])) return { error: `${key} has an invalid format` };
  }
  if (!['real-host', 'local-verified'].includes(input.source)) {
    return { error: 'source must be real-host or local-verified; synthetic/unknown are rejected' };
  }
  const status = normalizeStatus(input.status);
  if (!status) return { error: 'status must describe succeeded, failed, or cancelled execution' };
  let usage = null;
  if (input.usage !== undefined) {
    const checked = validateUsage(input.usage);
    if (checked.error) return { error: checked.error };
    usage = checked.value;
  }
  return {
    value: {
      request_id: input.request_id,
      trace_id: input.trace_id,
      task_id: input.task_id,
      node_id: input.node_id,
      role_id: input.role_id,
      status,
      evidence_path: input.evidence_path,
      source: input.source,
      usage,
    },
  };
}

function sameJson(left, right) {
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (isPlainObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    return value;
  };
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

export class RuntimeRegistry {
  constructor(options = {}) {
    this.root = path.resolve(options.root ?? ROOT);
    this.stateFile = path.isAbsolute(options.stateFile ?? DEFAULT_STATE_FILE)
      ? path.resolve(options.stateFile ?? DEFAULT_STATE_FILE)
      : path.resolve(this.root, options.stateFile ?? DEFAULT_STATE_FILE);
    this.projectionFile = path.isAbsolute(options.projectionFile ?? DEFAULT_PROJECTION_FILE)
      ? path.resolve(options.projectionFile ?? DEFAULT_PROJECTION_FILE)
      : path.resolve(this.root, options.projectionFile ?? DEFAULT_PROJECTION_FILE);
    this.now = options.now ?? (() => new Date().toISOString());
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
    this.lockStaleMs = options.lockStaleMs ?? 30000;
    this.initialOptions = {
      maxActivePermits: options.maxActivePermits ?? 8,
      staleAfterMs: options.staleAfterMs ?? 120000,
    };
    if (!Number.isInteger(this.initialOptions.maxActivePermits) || this.initialOptions.maxActivePermits < 1 || this.initialOptions.maxActivePermits > 40) {
      throw new TypeError('maxActivePermits must be an integer in 1..40');
    }
    if (!Number.isInteger(this.initialOptions.staleAfterMs) || this.initialOptions.staleAfterMs < 1) {
      throw new TypeError('staleAfterMs must be a positive integer');
    }
  }

  _at(value) {
    const fallback = typeof this.now === 'function' ? this.now() : this.now;
    return toIso(value, fallback);
  }

  _acquireLock() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const lock = `${this.stateFile}.lock`;
    const started = Date.now();
    while (true) {
      try {
        fs.mkdirSync(lock);
        try {
          fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }), 'utf8');
        } catch (error) {
          fs.rmSync(lock, { recursive: true, force: true });
          throw error;
        }
        return lock;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        let owner = null;
        let lockStat = null;
        try {
          owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
          lockStat = fs.statSync(lock);
        } catch {
          // A partially-created lock is retried until the normal timeout.
        }
        if (owner && !processAlive(owner.pid)) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
        if (!owner && lockStat && Date.now() - lockStat.mtimeMs > this.lockStaleMs) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
        if (Date.now() - started >= this.lockTimeoutMs) throw new Error(`runtime registry lock timeout: ${lock}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }

  _transaction(mutator) {
    const lock = this._acquireLock();
    try {
      const projection = loadProjection(this.projectionFile);
      const existed = fs.existsSync(this.stateFile);
      const before = existed ? fs.readFileSync(this.stateFile, 'utf8') : null;
      const state = existed ? JSON.parse(before) : createInitialState(projection, { ...this.initialOptions, at: this._at() });
      validateLoadedState(state, projection);
      const result = mutator(state, projection);
      const serialized = `${JSON.stringify(state, null, 2)}\n`;
      if (before !== serialized) writeJsonAtomic(this.stateFile, state);
      return result;
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  }

  _findRole(state, roleId) {
    return state.roles.find((role) => role.role_id === roleId);
  }

  _verifyStoredEvidence(record) {
    if (!record || record.source !== 'real-host' || record.status !== 'succeeded') return false;
    const usage = validateUsage(record.usage);
    if (usage.error) return false;
    try {
      const file = path.isAbsolute(record.evidence_path) ? record.evidence_path : path.resolve(this.root, record.evidence_path);
      const { envelope, digest } = readEvidenceEnvelope(file);
      if (digest !== record.evidence_sha256 || envelope.schema !== EVIDENCE_SCHEMA) return false;
      const input = {
        request_id: record.request_id,
        trace_id: record.trace_id,
        task_id: record.task_id,
        node_id: record.node_id,
        role_id: record.role_id,
        status: record.status,
        source: record.source,
      };
      matchEnvelope(input, envelope);
      const envelopeUsage = validateUsage(envelope.usage);
      return !envelopeUsage.error && sameJson(envelopeUsage.value, record.usage);
    } catch {
      return false;
    }
  }

  _reconcileReadiness(state, at) {
    for (const role of state.roles) {
      if (!role.runtime_ready) {
        if (role.readiness_evidence) role.readiness_evidence = null;
        continue;
      }
      const record = state.evidence.find((item) => item.evidence_id === role.readiness_evidence?.evidence_id);
      const reference = role.readiness_evidence;
      const referenceMatches = record && reference
        && record.role_id === role.role_id
        && reference.evidence_path === record.evidence_path
        && reference.evidence_sha256 === record.evidence_sha256;
      if (referenceMatches && this._verifyStoredEvidence(record)) continue;
      role.runtime_ready = false;
      role.readiness_evidence = null;
      role.runtime_ready_revoked_at = at;
      if (role.health === 'online') {
        role.health = 'degraded';
        role.health_reason = 'execution-evidence-invalid';
        role.health_since = at;
      }
    }
  }

  status(options = {}) {
    return this._transaction((state) => {
      const at = this._at(options.at);
      this._reconcileReadiness(state, at);
      let roles = state.roles.map((role) => roleView(role, state.policy, at));
      if (options.roleId !== undefined) {
        if (!validId(options.roleId)) return fail('invalid-role', 'role_id has an invalid format');
        roles = roles.filter((role) => role.role_id === options.roleId);
        if (roles.length === 0) return fail('unknown-role', `unknown role: ${options.roleId}`);
      }
      const allRoles = state.roles.map((role) => roleView(role, state.policy, at));
      const byHealth = Object.fromEntries([...HEALTH_VALUES].map((health) => [health, allRoles.filter((role) => role.health === health).length]));
      const activePermits = state.permits.filter((permit) => permit.status === 'active');
      return ok({
        command: 'status',
        at,
        state_file: this.stateFile,
        projection: state.projection,
        policy: state.policy,
        summary: {
          total: allRoles.length,
          by_health: byHealth,
          runtime_ready: allRoles.filter((role) => role.runtime_ready).length,
          bound: allRoles.filter((role) => role.current_task).length,
          active_permits: activePermits.length,
          available_permits: Math.max(0, state.policy.max_active_permits - activePermits.length),
          stale_candidates: allRoles.filter((role) => role.stale).length,
        },
        roles,
      });
    });
  }

  heartbeat(roleId, options = {}) {
    return this._transaction((state) => {
      if (!validId(roleId)) return fail('invalid-role', 'role_id has an invalid format');
      const role = this._findRole(state, roleId);
      if (!role) return fail('unknown-role', `unknown role: ${roleId}`);
      const health = options.health ?? 'online';
      if (!['online', 'degraded', 'offline'].includes(health)) {
        return fail('invalid-health', 'heartbeat health must be online, degraded, or offline');
      }
      const at = this._at(options.at);
      const heartbeatId = options.heartbeatId ?? `hb-${crypto.randomUUID()}`;
      if (!validId(heartbeatId)) return fail('invalid-heartbeat-id', 'heartbeat_id has an invalid format');
      const existing = state.heartbeats.find((item) => item.heartbeat_id === heartbeatId);
      if (existing) {
        if (existing.role_id === roleId && existing.at === at && existing.health === health) {
          return ok({ command: 'heartbeat', duplicate: true, role: roleView(role, state.policy, at) });
        }
        return fail('heartbeat-id-conflict', 'heartbeat_id was already used for different heartbeat data');
      }
      if (role.last_seen_at && Date.parse(at) < Date.parse(role.last_seen_at)) {
        return fail('out-of-order-heartbeat', 'heartbeat timestamp is older than last_seen_at');
      }
      const previousHealth = role.health;
      role.health = health;
      role.health_reason = health === 'offline' ? 'host-reported-offline' : health === 'degraded' ? 'host-reported-degraded' : 'heartbeat-received';
      if (previousHealth !== health) role.health_since = at;
      role.last_heartbeat = at;
      role.last_seen_at = at;
      state.heartbeats.push({ heartbeat_id: heartbeatId, role_id: roleId, at, health });
      return ok({ command: 'heartbeat', duplicate: false, role: roleView(role, state.policy, at) });
    });
  }

  bind(roleId, options = {}) {
    return this._transaction((state) => {
      if (!validId(roleId)) return fail('invalid-role', 'role_id has an invalid format');
      const role = this._findRole(state, roleId);
      if (!role) return fail('unknown-role', `unknown role: ${roleId}`);
      if (!validId(options.taskId)) return fail('invalid-task', 'task_id has an invalid format');
      if (options.nodeId !== undefined && options.nodeId !== null && !validId(options.nodeId)) {
        return fail('invalid-node', 'node_id has an invalid format');
      }
      const task = { task_id: options.taskId, node_id: options.nodeId ?? null, bound_at: this._at(options.at) };
      if (role.current_task) {
        if (role.current_task.task_id === task.task_id && role.current_task.node_id === task.node_id) {
          return ok({ command: 'bind', duplicate: true, role: roleView(role, state.policy, this._at()) });
        }
        return fail('role-already-bound', `${roleId} is already bound to ${role.current_task.task_id}`);
      }
      const owner = state.roles.find((item) => item.current_task?.task_id === task.task_id);
      if (owner) return fail('task-already-bound', `${task.task_id} is already bound to ${owner.role_id}`);
      role.current_task = task;
      return ok({ command: 'bind', duplicate: false, role: roleView(role, state.policy, this._at()) });
    });
  }

  unbind(roleId, options = {}) {
    return this._transaction((state) => {
      if (!validId(roleId)) return fail('invalid-role', 'role_id has an invalid format');
      const role = this._findRole(state, roleId);
      if (!role) return fail('unknown-role', `unknown role: ${roleId}`);
      if (!role.current_task) return fail('not-bound', `${roleId} has no task binding`);
      if (options.taskId !== undefined && role.current_task.task_id !== options.taskId) {
        return fail('task-mismatch', `${roleId} is not bound to ${options.taskId}`);
      }
      if (options.nodeId !== undefined && role.current_task.node_id !== options.nodeId) {
        return fail('node-mismatch', 'node_id does not match the current binding');
      }
      if (role.active_permits.length > 0) return fail('active-permits', 'release active permits before unbinding');
      const previous = role.current_task;
      role.current_task = null;
      return ok({ command: 'unbind', previous, role: roleView(role, state.policy, this._at()) });
    });
  }

  acquire(roleId, options = {}) {
    return this._transaction((state) => {
      if (!validId(roleId)) return fail('invalid-role', 'role_id has an invalid format');
      const role = this._findRole(state, roleId);
      if (!role) return fail('unknown-role', `unknown role: ${roleId}`);
      if (!role.concurrency_allowed || role.max_concurrent === 0) return fail('concurrency-disallowed', `${roleId} is not allowed to execute`);
      if (!RUNNABLE_HEALTH.has(role.health)) return fail('role-not-runnable', `${roleId} health is ${role.health}`);
      if (!validId(options.taskId)) return fail('invalid-task', 'task_id has an invalid format');
      if (!role.current_task || role.current_task.task_id !== options.taskId) {
        return fail('binding-required', `${roleId} must be bound to ${options.taskId} before acquire`);
      }
      if (options.nodeId !== undefined && role.current_task.node_id !== options.nodeId) {
        return fail('node-mismatch', 'node_id does not match the current binding');
      }
      const at = this._at(options.at);
      const permitId = options.permitId ?? `permit-${crypto.randomUUID()}`;
      if (!validId(permitId)) return fail('invalid-permit-id', 'permit_id has an invalid format');
      const existing = state.permits.find((permit) => permit.permit_id === permitId);
      if (existing) {
        if (existing.status === 'active' && existing.role_id === roleId && existing.task_id === options.taskId && existing.node_id === role.current_task.node_id) {
          return ok({ command: 'acquire', duplicate: true, permit: existing, role: roleView(role, state.policy, at) });
        }
        return fail('permit-id-conflict', 'permit_id was already used for different permit data');
      }
      if (role.active_permits.length >= role.max_concurrent) {
        return fail('role-concurrency-cap', `${roleId} already holds ${role.max_concurrent} permit(s)`);
      }
      const activeCount = state.permits.filter((permit) => permit.status === 'active').length;
      if (activeCount >= state.policy.max_active_permits) {
        return fail('concurrency-cap', `global concurrency cap ${state.policy.max_active_permits} reached`);
      }
      const permit = {
        permit_id: permitId,
        role_id: roleId,
        task_id: options.taskId,
        node_id: role.current_task.node_id,
        status: 'active',
        acquired_at: at,
        released_at: null,
      };
      state.permits.push(permit);
      role.active_permits.push(permitId);
      return ok({ command: 'acquire', duplicate: false, permit, role: roleView(role, state.policy, at) });
    });
  }

  release(roleId, permitId, options = {}) {
    return this._transaction((state) => {
      if (!validId(roleId)) return fail('invalid-role', 'role_id has an invalid format');
      if (!validId(permitId)) return fail('invalid-permit-id', 'permit_id has an invalid format');
      const role = this._findRole(state, roleId);
      if (!role) return fail('unknown-role', `unknown role: ${roleId}`);
      const permit = state.permits.find((item) => item.permit_id === permitId);
      if (!permit) return fail('unknown-permit', `unknown permit: ${permitId}`);
      if (permit.role_id !== roleId) return fail('permit-role-mismatch', 'permit belongs to another role');
      const at = this._at(options.at);
      if (permit.status === 'released') {
        return ok({ command: 'release', duplicate: true, permit, role: roleView(role, state.policy, at) });
      }
      permit.status = 'released';
      permit.released_at = at;
      role.active_permits = role.active_permits.filter((id) => id !== permitId);
      return ok({ command: 'release', duplicate: false, permit, role: roleView(role, state.policy, at) });
    });
  }

  stale(options = {}) {
    return this._transaction((state) => {
      const at = this._at(options.at);
      const threshold = options.staleAfterMs ?? state.policy.stale_after_ms;
      if (!Number.isInteger(threshold) || threshold < 1) return fail('invalid-threshold', 'stale_after_ms must be a positive integer');
      if (options.roleId !== undefined && !this._findRole(state, options.roleId)) {
        return fail('unknown-role', `unknown role: ${options.roleId}`);
      }
      const changed = [];
      for (const role of state.roles) {
        if (options.roleId !== undefined && role.role_id !== options.roleId) continue;
        if (!role.last_seen_at || ['unknown', 'offline', 'stale'].includes(role.health)) continue;
        if (Date.parse(at) - Date.parse(role.last_seen_at) < threshold) continue;
        role.health = 'stale';
        role.health_reason = 'heartbeat-timeout';
        role.health_since = at;
        changed.push(role.role_id);
      }
      return ok({
        command: 'stale',
        at,
        threshold_ms: threshold,
        changed,
        roles: state.roles.map((role) => roleView(role, state.policy, at)),
      });
    });
  }

  /**
   * Import one execution envelope. The request and JSON file must agree on
   * request_id/trace_id/task_id/node_id/role_id/status/source. Only real-host
   * succeeded evidence with host-reported usage can promote runtime_ready.
   * Relative evidence paths resolve against the registry root.
   */
  importExecutionEvidence(input) {
    const normalized = normalizeEvidenceInput(input);
    if (normalized.error) return fail('invalid-evidence', normalized.error);
    const evidence = normalized.value;
    return this._transaction((state) => {
      const role = this._findRole(state, evidence.role_id);
      if (!role) return fail('unknown-role', `unknown role: ${evidence.role_id}`);
      const file = path.isAbsolute(evidence.evidence_path) ? evidence.evidence_path : path.resolve(this.root, evidence.evidence_path);
      let parsed;
      try {
        parsed = readEvidenceEnvelope(file);
      } catch (error) {
        return fail('unreadable-evidence', error instanceof Error ? error.message : String(error));
      }
      try {
        matchEnvelope(evidence, parsed.envelope);
      } catch (error) {
        return fail('evidence-mismatch', error instanceof Error ? error.message : String(error));
      }
      let usage = evidence.usage;
      if (parsed.envelope.usage !== undefined) {
        const checked = validateUsage(parsed.envelope.usage);
        if (checked.error) return fail('invalid-usage', checked.error);
        if (usage && !sameJson(usage, checked.value)) return fail('evidence-mismatch', 'usage does not match evidence envelope');
        usage = checked.value;
      } else if (usage) {
        return fail('evidence-mismatch', 'usage is present in request but missing from evidence envelope');
      }
      const evidenceId = evidenceIdFor(evidence, parsed.digest);
      const existing = state.evidence.find((item) => item.evidence_id === evidenceId);
      if (existing) return ok({ command: 'import-evidence', duplicate: true, evidence: existing, role: roleView(role, state.policy, this._at()) });
      const identity = evidenceIdentity(evidence);
      if (state.evidence.some((item) => evidenceIdentity(item) === identity)) {
        return fail('evidence-conflict', 'request/trace/task/node/role identity already has different evidence content');
      }
      const at = this._at();
      let outcome = 'execution-recorded';
      let promoted = false;
      if (evidence.source === 'local-verified') {
        role.health = 'verified-local';
        role.health_reason = 'local-verified-execution';
        role.health_since = at;
        outcome = 'verified-local';
      } else if (evidence.status === 'succeeded') {
        role.health = 'online';
        role.health_reason = usage ? 'real-host-success' : 'real-host-success-usage-incomplete';
        role.health_since = at;
        if (usage) {
          role.runtime_ready = true;
          role.runtime_ready_revoked_at = null;
          promoted = true;
          outcome = 'runtime-ready-promoted';
        } else {
          outcome = 'recorded-without-readiness';
        }
      } else {
        role.health = 'degraded';
        role.health_reason = evidence.status === 'failed' ? 'real-host-execution-failed' : 'real-host-execution-cancelled';
        role.health_since = at;
      }
      role.last_seen_at = role.last_seen_at && Date.parse(role.last_seen_at) > Date.parse(at) ? role.last_seen_at : at;
      const record = {
        evidence_id: evidenceId,
        request_id: evidence.request_id,
        trace_id: evidence.trace_id,
        task_id: evidence.task_id,
        node_id: evidence.node_id,
        role_id: evidence.role_id,
        status: evidence.status,
        evidence_path: file,
        evidence_sha256: parsed.digest,
        evidence_bytes: parsed.bytes,
        source: evidence.source,
        usage,
        imported_at: at,
        outcome,
        promoted_runtime_ready: promoted,
      };
      state.evidence.push(record);
      if (promoted) {
        role.readiness_evidence = {
          evidence_id: evidenceId,
          evidence_path: file,
          evidence_sha256: parsed.digest,
          imported_at: at,
        };
      }
      return ok({ command: 'import-evidence', duplicate: false, evidence: record, role: roleView(role, state.policy, at) });
    });
  }
}

export function importExecutionEvidence(input, options = {}) {
  return new RuntimeRegistry(options).importExecutionEvidence(input);
}

function parseFlags(argv) {
  const flags = {};
  const aliases = {
    role: 'roleId',
    task: 'taskId',
    node: 'nodeId',
    permit: 'permitId',
    'permit-id': 'permitId',
    'heartbeat-id': 'heartbeatId',
    'stale-after-ms': 'staleAfterMs',
    'max-active-permits': 'maxActivePermits',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`);
    flags[aliases[key] ?? key] = value;
    index += 1;
  }
  return flags;
}

function registryFromFlags(flags) {
  return new RuntimeRegistry({
    stateFile: flags.state,
    projectionFile: flags.projection,
    now: flags.now,
    staleAfterMs: flags.staleAfterMs === undefined ? undefined : Number(flags.staleAfterMs),
    maxActivePermits: flags.maxActivePermits === undefined ? undefined : Number(flags.maxActivePermits),
  });
}

function runCli(argv) {
  if (argv.length === 0 || argv.includes('--help')) {
    return ok({
      command: 'help',
      commands: ['status', 'heartbeat', 'bind', 'unbind', 'acquire', 'release', 'stale', 'import-evidence'],
      evidence_input: ['request_id', 'trace_id', 'task_id', 'node_id', 'role_id', 'status', 'evidence_path', 'source', 'usage?'],
    });
  }
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  const registry = registryFromFlags(flags);
  switch (command) {
    case 'status':
      return registry.status({ roleId: flags.roleId, at: flags.at });
    case 'heartbeat':
      return registry.heartbeat(flags.roleId, { heartbeatId: flags.heartbeatId, health: flags.health, at: flags.at });
    case 'bind':
      return registry.bind(flags.roleId, { taskId: flags.taskId, nodeId: flags.nodeId, at: flags.at });
    case 'unbind':
      return registry.unbind(flags.roleId, { taskId: flags.taskId, nodeId: flags.nodeId });
    case 'acquire':
      return registry.acquire(flags.roleId, { taskId: flags.taskId, nodeId: flags.nodeId, permitId: flags.permitId, at: flags.at });
    case 'release':
      return registry.release(flags.roleId, flags.permitId, { at: flags.at });
    case 'stale':
      return registry.stale({ roleId: flags.roleId, at: flags.at, staleAfterMs: flags.staleAfterMs === undefined ? undefined : Number(flags.staleAfterMs) });
    case 'import-evidence': {
      if (!flags.input) return fail('missing-input', 'import-evidence requires --input <request.json>');
      const inputFile = path.resolve(flags.input);
      return registry.importExecutionEvidence(readJson(inputFile));
    }
    default:
      return fail('unknown-command', `unknown command: ${command}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const result = runCli(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify(fail('cli-error', error instanceof Error ? error.message : String(error)), null, 2));
    process.exitCode = 1;
  }
}
