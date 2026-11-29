import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MATRIX_FILE = path.join(ROOT, 'specs', 'permission-matrix.json');
export const ORGANIZATION_MEMORY_SCHEMA = 'codeforge.organization-memory/v2';
export const DEFAULT_ORGANIZATION_MEMORY_FILE = path.join(ROOT, 'state', 'organization-memory', 'entries.jsonl');
export const ORGANIZATION_APPROVER_ROLES = Object.freeze(['quality-security-lead', 'codeforge-team-lead']);

const MATRIX = JSON.parse(fs.readFileSync(MATRIX_FILE, 'utf8'));
const ROLE_BY_ID = new Map(MATRIX.roles.map((role) => [role.role_id, role]));
const GROUPS = new Set(MATRIX.roles.map((role) => role.group));
const SCOPES = new Set(['project', 'group', 'organization']);
const STATUSES = new Set(['pending', 'approved', 'rejected', 'revoked', 'expired']);
const PROVENANCE_KINDS = new Set(['synthetic', 'human', 'tool', 'system']);
const ENTRY_KEYS = new Set([
  'schema', 'id', 'title', 'text', 'tags', 'scope', 'project_id', 'group_id',
  'provenance', 'confidence', 'synthetic', 'owner_role', 'created_at',
  'expires_at', 'status', 'proposed_by', 'decision',
]);

const SECRET_PATTERNS = Object.freeze([
  {
    id: 'labeled-secret',
    pattern: /(?<![A-Za-z0-9])(?:password|passwd|pwd|api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-]?key)?|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|token)\b\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s,;]+)/gi,
  },
  {
    id: 'bearer-token',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/i,
  },
  {
    id: 'provider-key',
    pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    id: 'aws-access-key',
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  },
  {
    id: 'private-key',
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  },
  {
    id: 'credential-url',
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/gi,
  },
  {
    id: 'production-credential',
    pattern: /\b(?:production|prod)\b[^\n]{0,40}\b(?:password|api[_-]?key|token|credential)s?\b\s*[:=]\s*\S+/gi,
  },
  {
    id: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIsoDateTime(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/);
  if (!match || Number.isNaN(Date.parse(value))) return false;
  const date = new Date(`${match[1]}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === match[1];
}

function atMillis(value = new Date()) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

function nowIso(options) {
  return options.at === undefined ? new Date().toISOString() : new Date(atMillis(options.at)).toISOString();
}

function resolveFile(file) {
  return path.isAbsolute(file) ? file : path.resolve(ROOT, file);
}

function ok(entry, extra = {}) {
  return { ok: true, entry, ...extra };
}

function fail(error, errors = []) {
  return { ok: false, error, errors };
}

function knownRole(roleId) {
  return typeof roleId === 'string' && ROLE_BY_ID.has(roleId);
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(value);
}

function validGroupId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

export function scanTextForSecrets(text) {
  const value = String(text ?? '');
  const hits = [];
  const seen = new Set();
  for (const { id, pattern } of SECRET_PATTERNS) {
    const expression = new RegExp(pattern.source, pattern.flags);
    if (expression.test(value) && !seen.has(id)) {
      seen.add(id);
      hits.push(id);
    }
  }
  return hits;
}

export function sanitizeMemoryText(text) {
  let output = String(text ?? '');
  const redactions = [];
  for (const { id, pattern } of SECRET_PATTERNS) {
    const expression = new RegExp(pattern.source, pattern.flags);
    if (expression.test(output)) {
      if (!redactions.includes(id)) redactions.push(id);
      output = output.replace(expression, id === 'private-key' ? '[REDACTED_PRIVATE_KEY]' : '[REDACTED_SECRET]');
    }
  }
  return { text: output, redactions };
}

function sanitizeEntry(entry) {
  const output = structuredClone(entry);
  const redactions = [];
  for (const key of ['title', 'text']) {
    const result = sanitizeMemoryText(output[key]);
    output[key] = result.text;
    redactions.push(...result.redactions);
  }
  output.tags = output.tags.map((tag) => {
    const result = sanitizeMemoryText(tag);
    redactions.push(...result.redactions);
    return result.text;
  });
  const source = sanitizeMemoryText(output.provenance.source);
  output.provenance.source = source.text;
  redactions.push(...source.redactions);
  output.provenance.evidence = (output.provenance.evidence ?? []).map((item) => {
    const result = sanitizeMemoryText(item);
    redactions.push(...result.redactions);
    return result.text;
  });
  return { entry: output, redactions: [...new Set(redactions)] };
}

export function validateOrganizationMemoryEntry(value) {
  const errors = [];
  if (!isObject(value)) return { ok: false, errors: ['entry must be an object'] };
  for (const key of Object.keys(value)) {
    if (!ENTRY_KEYS.has(key)) errors.push(`unexpected field: ${key}`);
  }
  for (const key of ENTRY_KEYS) {
    if (!Object.hasOwn(value, key)) errors.push(`missing required field: ${key}`);
  }
  if (value.schema !== ORGANIZATION_MEMORY_SCHEMA) errors.push('schema invalid');
  if (typeof value.id !== 'string' || !/^OMEM-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.id)) errors.push('id invalid');
  if (typeof value.title !== 'string' || value.title.trim().length < 4 || value.title.length > 240) errors.push('title invalid');
  if (typeof value.text !== 'string' || value.text.trim().length < 10 || value.text.length > 20000) errors.push('text invalid');
  if (!Array.isArray(value.tags) || value.tags.length < 1 || value.tags.length > 20 || value.tags.some((tag) => typeof tag !== 'string' || tag.trim().length < 2 || tag.length > 80)) {
    errors.push('tags invalid');
  } else if (new Set(value.tags).size !== value.tags.length) {
    errors.push('tags must be unique');
  }
  if (!SCOPES.has(value.scope)) errors.push('scope invalid');
  if (value.project_id !== null && !validId(value.project_id)) errors.push('project_id invalid');
  if (value.group_id !== null && !validGroupId(value.group_id)) errors.push('group_id invalid');
  if (value.scope === 'project' && !validId(value.project_id)) errors.push('project scope requires project_id');
  if (value.scope === 'group' && !validGroupId(value.group_id)) errors.push('group scope requires group_id');
  if (value.scope === 'organization' && (value.project_id !== null || value.group_id !== null)) errors.push('organization scope cannot have project_id or group_id');
  if (!isObject(value.provenance)) {
    errors.push('provenance invalid');
  } else {
    if (!PROVENANCE_KINDS.has(value.provenance.kind)) errors.push('provenance.kind invalid');
    if (typeof value.provenance.source !== 'string' || value.provenance.source.trim().length < 1 || value.provenance.source.length > 500) errors.push('provenance.source invalid');
    if (value.provenance.evidence !== undefined && (!Array.isArray(value.provenance.evidence) || value.provenance.evidence.length > 20 || value.provenance.evidence.some((item) => typeof item !== 'string' || item.trim().length < 1 || item.length > 500))) {
      errors.push('provenance.evidence invalid');
    }
    for (const key of Object.keys(value.provenance)) {
      if (!['kind', 'source', 'evidence'].includes(key)) errors.push(`unexpected provenance field: ${key}`);
    }
  }
  if (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) errors.push('confidence invalid');
  if (typeof value.synthetic !== 'boolean') errors.push('synthetic invalid');
  if (!knownRole(value.owner_role)) errors.push('owner_role unknown');
  if (!isIsoDateTime(value.created_at)) errors.push('created_at invalid');
  if (!isIsoDateTime(value.expires_at)) errors.push('expires_at invalid');
  if (isIsoDateTime(value.created_at) && isIsoDateTime(value.expires_at) && Date.parse(value.expires_at) <= Date.parse(value.created_at)) errors.push('expires_at must be after created_at');
  if (!STATUSES.has(value.status)) errors.push('status invalid');
  if (!knownRole(value.proposed_by)) errors.push('proposed_by unknown');
  if (value.status === 'pending') {
    if (value.decision !== null) errors.push('pending decision must be null');
  } else {
    if (!isObject(value.decision)) {
      errors.push('decision required');
    } else {
      const expectedAction = { approved: 'approve', rejected: 'reject', revoked: 'revoke', expired: 'expire' }[value.status];
      if (value.decision.action !== expectedAction) errors.push('decision action does not match status');
      if (value.status === 'expired') {
        if (value.decision.actor_role !== null) errors.push('expire actor_role must be null');
      } else if (!knownRole(value.decision.actor_role)) {
        errors.push('decision actor_role unknown');
      }
      if (!isIsoDateTime(value.decision.at)) errors.push('decision.at invalid');
      if (value.decision.reason !== undefined && value.decision.reason !== null && (typeof value.decision.reason !== 'string' || value.decision.reason.length > 500)) errors.push('decision.reason invalid');
      for (const key of Object.keys(value.decision)) {
        if (!['action', 'actor_role', 'at', 'reason'].includes(key)) errors.push(`unexpected decision field: ${key}`);
      }
    }
  }
  const secretHits = scanTextForSecrets(JSON.stringify(value));
  if (secretHits.length > 0) errors.push(`secret-like content rejected: ${secretHits.join(', ')}`);
  return { ok: errors.length === 0, errors };
}

function normalizeEntry(input) {
  if (!isObject(input)) return null;
  const provenance = typeof input.provenance === 'string'
    ? { kind: 'synthetic', source: input.provenance }
    : input.provenance;
  return {
    schema: ORGANIZATION_MEMORY_SCHEMA,
    id: input.id ?? `OMEM-${crypto.randomUUID()}`,
    title: input.title,
    text: input.text,
    tags: Array.isArray(input.tags) ? [...input.tags] : input.tags,
    scope: input.scope,
    project_id: input.project_id ?? null,
    group_id: input.group_id ?? null,
    provenance: isObject(provenance) ? { ...provenance } : provenance,
    confidence: input.confidence,
    synthetic: input.synthetic,
    owner_role: input.owner_role,
    created_at: input.created_at,
    expires_at: input.expires_at,
    status: input.status ?? 'pending',
    proposed_by: input.proposed_by ?? input.owner_role,
    decision: input.decision ?? null,
  };
}

export function loadOrganizationMemoryHistory(file = DEFAULT_ORGANIZATION_MEMORY_FILE) {
  const target = resolveFile(file);
  if (!fs.existsSync(target)) return [];
  const records = [];
  const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`organization memory JSONL malformed at line ${index + 1}`);
    }
    const validation = validateOrganizationMemoryEntry(value);
    if (!validation.ok) throw new Error(`organization memory record invalid at line ${index + 1}: ${validation.errors.join('; ')}`);
    records.push(value);
  });
  return records;
}

export function loadOrganizationMemory(file = DEFAULT_ORGANIZATION_MEMORY_FILE) {
  const latest = new Map();
  for (const record of loadOrganizationMemoryHistory(file)) latest.set(record.id, record);
  return [...latest.values()];
}

function appendRecord(entry, file) {
  const validation = validateOrganizationMemoryEntry(entry);
  if (!validation.ok) return fail('entry validation failed', validation.errors);
  const serialized = JSON.stringify(entry);
  if (scanTextForSecrets(serialized).length > 0) return fail('secret-like content rejected');
  const target = resolveFile(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const descriptor = fs.openSync(target, 'a', 0o600);
  try {
    fs.writeFileSync(descriptor, `${serialized}\n`, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Windows does not expose POSIX modes; the file remains local to the workspace.
  }
  return ok(entry);
}

function findEntry(id, file) {
  if (typeof id !== 'string' || id.length < 1) return { failure: fail('id required') };
  const entry = loadOrganizationMemory(file).find((item) => item.id === id);
  if (!entry) return { failure: fail('memory entry not found') };
  return { entry };
}

function assertProposalScope(entry, actorRole) {
  const owner = ROLE_BY_ID.get(entry.owner_role);
  if (entry.scope === 'group') {
    if (!GROUPS.has(entry.group_id)) return 'unknown group_id';
    if (entry.group_id !== owner.group) return 'owner_role cannot propose outside its own group';
    if (entry.project_id !== null && entry.group_id !== owner.group) return 'project group mismatch';
  }
  if (entry.scope === 'project' && entry.group_id !== null && entry.group_id !== owner.group) return 'owner_role cannot attach another group';
  if (entry.scope === 'organization' && !ORGANIZATION_APPROVER_ROLES.includes(actorRole) && actorRole !== entry.owner_role) return 'actor and owner_role must match';
  return null;
}

export function proposeMemory(input, options = {}) {
  const actorRole = options.actor_role ?? input?.owner_role;
  if (!knownRole(actorRole)) return fail('actor role unknown');
  if (actorRole !== input?.owner_role) return fail('proposer must use its own owner_role');
  const entry = normalizeEntry({ ...input, status: 'pending', proposed_by: actorRole, decision: null });
  if (!entry) return fail('entry must be an object');
  let prepared = entry;
  let redactions = [];
  if (options.sanitize === true) {
    const sanitized = sanitizeEntry(entry);
    prepared = sanitized.entry;
    redactions = sanitized.redactions;
  }
  const validation = validateOrganizationMemoryEntry(prepared);
  if (!validation.ok) return fail('entry validation failed', validation.errors);
  const scopeError = assertProposalScope(prepared, actorRole);
  if (scopeError) return fail(scopeError);
  const file = options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
  if (loadOrganizationMemory(file).some((item) => item.id === prepared.id)) return fail('memory id already exists');
  const result = appendRecord(prepared, file);
  return result.ok ? ok(result.entry, { status: 'pending', persisted: true, redactions }) : result;
}

function validateApprover(entry, approverRole) {
  if (!knownRole(approverRole)) return 'approver role unknown';
  if (entry.scope === 'organization' && !ORGANIZATION_APPROVER_ROLES.includes(approverRole)) {
    return 'organization memory requires quality-security-lead or codeforge-team-lead approval';
  }
  return null;
}

export function approveMemory(id, options = {}) {
  const approverRole = options.approver_role ?? options.actor_role;
  const file = options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
  const found = findEntry(id, file);
  if (found.failure) return found.failure;
  const entry = found.entry;
  if (entry.status !== 'pending') return fail('only pending memory can be approved');
  const approverError = validateApprover(entry, approverRole);
  if (approverError) return fail(approverError);
  const at = nowIso(options);
  if (Date.parse(entry.expires_at) <= Date.parse(at)) return fail('memory has expired and cannot be approved');
  const approved = {
    ...entry,
    status: 'approved',
    decision: { action: 'approve', actor_role: approverRole, at, reason: options.reason ?? null },
  };
  return appendRecord(approved, file);
}

export function rejectMemory(id, options = {}) {
  const actorRole = options.actor_role;
  const file = options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
  if (!knownRole(actorRole)) return fail('actor role unknown');
  const found = findEntry(id, file);
  if (found.failure) return found.failure;
  if (found.entry.status !== 'pending') return fail('only pending memory can be rejected');
  const rejected = {
    ...found.entry,
    status: 'rejected',
    decision: { action: 'reject', actor_role: actorRole, at: nowIso(options), reason: options.reason ?? null },
  };
  return appendRecord(rejected, file);
}

export function revokeMemory(id, options = {}) {
  const actorRole = options.actor_role;
  const file = options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
  if (!knownRole(actorRole)) return fail('actor role unknown');
  const found = findEntry(id, file);
  if (found.failure) return found.failure;
  const entry = found.entry;
  if (!['pending', 'approved'].includes(entry.status)) return fail('only pending or approved memory can be revoked');
  if (actorRole !== entry.owner_role && actorRole !== 'codeforge-team-lead') return fail('only owner_role or codeforge-team-lead can revoke');
  const revoked = {
    ...entry,
    status: 'revoked',
    decision: { action: 'revoke', actor_role: actorRole, at: nowIso(options), reason: options.reason ?? null },
  };
  return appendRecord(revoked, file);
}

export function writeMemory(input, options = {}) {
  if (options.approved !== true) return fail('unapproved memory write is not allowed');
  const approverRole = options.approver_role ?? options.actor_role;
  if (!knownRole(input?.owner_role)) return fail('owner role unknown');
  const entry = normalizeEntry({ ...input, status: 'pending', proposed_by: input.owner_role, decision: null });
  if (!entry) return fail('entry must be an object');
  const validation = validateOrganizationMemoryEntry(entry);
  if (!validation.ok) return fail('entry validation failed', validation.errors);
  const approverError = validateApprover(entry, approverRole);
  if (approverError) return fail(approverError);
  const file = options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
  if (loadOrganizationMemory(file).some((item) => item.id === entry.id)) return fail('memory id already exists');
  const at = nowIso(options);
  if (Date.parse(entry.expires_at) <= Date.parse(at)) return fail('memory has expired and cannot be written');
  return appendRecord({
    ...entry,
    status: 'approved',
    decision: { action: 'approve', actor_role: approverRole, at, reason: options.reason ?? null },
  }, file);
}

export function isMemoryExpired(entry, at = new Date()) {
  return isIsoDateTime(entry?.expires_at) && Date.parse(entry.expires_at) <= atMillis(at);
}

export function expireMemory(id, options = {}) {
  const file = options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
  const at = nowIso(options);
  const entries = loadOrganizationMemory(file);
  const candidates = entries.filter((entry) =>
    ['pending', 'approved'].includes(entry.status) &&
    Date.parse(entry.expires_at) <= Date.parse(at) &&
    (id === undefined || entry.id === id));
  if (id !== undefined && candidates.length === 0) {
    const found = entries.find((entry) => entry.id === id);
    if (!found) return fail('memory entry not found');
    if (found.status === 'expired') return ok(found, { expired: [], count: 0 });
    return fail('memory is not expired at the supplied time');
  }
  const expired = [];
  for (const entry of candidates) {
    const record = {
      ...entry,
      status: 'expired',
      decision: { action: 'expire', actor_role: null, at, reason: options.reason ?? null },
    };
    const result = appendRecord(record, file);
    if (!result.ok) return result;
    expired.push(record);
  }
  return ok(null, { expired: expired.map((entry) => entry.id), count: expired.length });
}

function tokenize(text) {
  const lower = String(text).toLowerCase();
  const words = lower.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const chinese = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const grams = [];
  for (const chunk of chinese) {
    for (let index = 0; index < chunk.length - 1; index += 1) grams.push(chunk.slice(index, index + 2));
  }
  return [...new Set([...words, ...chinese, ...grams])];
}

function inReadScope(entry, context) {
  if (context.organization) return true;
  if (entry.scope === 'organization') return Boolean(context.groupId || context.projectId);
  if (context.groupId) {
    if (entry.scope === 'group') {
      return entry.group_id === context.groupId &&
        (!context.projectId || entry.project_id === null || entry.project_id === context.projectId);
    }
    if (entry.scope === 'project') return Boolean(context.projectId) && entry.project_id === context.projectId;
  }
  if (context.projectId && entry.scope === 'project') return entry.project_id === context.projectId;
  return false;
}

export function searchMemory(entries, query, options = {}) {
  const source = entries ?? loadOrganizationMemory(options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE);
  const context = {
    projectId: options.projectId ?? options.project_id ?? options.project ?? null,
    groupId: options.groupId ?? options.group_id ?? options.group ?? null,
    organization: options.organization === true,
  };
  const terms = tokenize(query);
  const limit = options.limit ?? 5;
  if (terms.length === 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) return [];
  const at = options.at ?? new Date();
  const scored = [];
  for (const entry of source) {
    if (entry.status !== 'approved' || isMemoryExpired(entry, at) || !inReadScope(entry, context)) continue;
    const tags = entry.tags.map((tag) => tag.toLowerCase());
    const title = entry.title.toLowerCase();
    const text = entry.text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (tags.some((tag) => tag === term || tag.includes(term))) score += 4;
      if (title.includes(term)) score += 2;
      if (text.includes(term)) score += 1;
      if (entry.provenance.source.toLowerCase().includes(term)) score += 1;
    }
    if (score > 0) {
      scored.push({
        id: entry.id,
        title: entry.title,
        text: entry.text,
        tags: entry.tags,
        scope: entry.scope,
        project_id: entry.project_id,
        group_id: entry.group_id,
        confidence: entry.confidence,
        synthetic: entry.synthetic,
        owner_role: entry.owner_role,
        created_at: entry.created_at,
        expires_at: entry.expires_at,
        provenance: entry.provenance,
        source: entry.provenance.source,
        sources: [entry.provenance.source, ...(entry.provenance.evidence ?? [])],
        score,
      });
    }
  }
  return scored.sort((a, b) => b.score - a.score || b.confidence - a.confidence || a.id.localeCompare(b.id)).slice(0, limit);
}

export const searchOrganizationMemory = searchMemory;

export function organizationMemoryStatus(options = {}) {
  const entries = loadOrganizationMemory(options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE);
  const at = options.at ?? new Date();
  const counts = { pending: 0, approved: 0, rejected: 0, revoked: 0, expired: 0 };
  const byScope = { project: 0, group: 0, organization: 0 };
  let active = 0;
  let expiringSoon = 0;
  for (const entry of entries) {
    counts[entry.status] += 1;
    byScope[entry.scope] += 1;
    if (entry.status === 'approved' && !isMemoryExpired(entry, at)) {
      active += 1;
      if (Date.parse(entry.expires_at) - atMillis(at) <= 7 * 24 * 60 * 60 * 1000) expiringSoon += 1;
    }
  }
  return {
    schema: 'codeforge.organization-memory-status/v2',
    file: resolveFile(options.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE),
    at: at instanceof Date ? at.toISOString() : new Date(atMillis(at)).toISOString(),
    total: entries.length,
    active,
    by_status: counts,
    by_scope: byScope,
    expiring_soon: expiringSoon,
  };
}

const BOOLEAN_FLAGS = new Set(['sanitize', 'synthetic', 'approved', 'organization', 'help']);
const VALUE_FLAGS = new Set([
  'file', 'actor', 'approver', 'input', 'json', 'query', 'project', 'group',
  'role', 'limit', 'at', 'reason', 'title', 'text', 'scope', 'owner-role',
  'confidence', 'provenance', 'created-at', 'expires-at', 'ttl-hours', 'tags',
]);

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      if (argv[index + 1] === undefined || argv[index + 1].startsWith('--')) throw new Error(`missing value for --${key}`);
      flags[key] = argv[++index];
    } else {
      throw new Error(`unknown option: --${key}`);
    }
  }
  return { command: positionals[0] ?? 'status', id: positionals[1], flags };
}

function readJsonInput(flags) {
  if (flags.input) return JSON.parse(fs.readFileSync(resolveFile(flags.input), 'utf8'));
  if (flags.json) return JSON.parse(flags.json);
  const createdAt = flags['created-at'] ?? new Date().toISOString();
  let expiresAt = flags['expires-at'];
  if (!expiresAt && flags['ttl-hours']) {
    const hours = Number(flags['ttl-hours']);
    if (!Number.isFinite(hours) || hours <= 0) throw new Error('ttl-hours must be positive');
    expiresAt = new Date(Date.parse(createdAt) + hours * 60 * 60 * 1000).toISOString();
  }
  return {
    title: flags.title,
    text: flags.text,
    tags: flags.tags ? flags.tags.split(',').map((tag) => tag.trim()).filter(Boolean) : undefined,
    scope: flags.scope,
    project_id: flags.project,
    group_id: flags.group,
    owner_role: flags['owner-role'],
    confidence: flags.confidence === undefined ? undefined : Number(flags.confidence),
    synthetic: flags.synthetic === true,
    provenance: flags.provenance === undefined ? undefined : JSON.parse(flags.provenance),
    created_at: createdAt,
    expires_at: expiresAt,
  };
}

function searchContext(flags) {
  const roleId = flags.role ?? flags.actor;
  const role = roleId ? ROLE_BY_ID.get(roleId) : null;
  if (roleId && !role) throw new Error('search role unknown');
  let groupId = flags.group ?? null;
  if (!groupId && role && role.group !== 'executive') groupId = role.group;
  if (role && role.group !== 'executive' && groupId && groupId !== role.group) throw new Error('group search outside own group is denied');
  return {
    roleId,
    groupId,
    projectId: flags.project ?? null,
    organization: flags.organization === true || (role?.group === 'executive' && !flags.project && !flags.group),
  };
}

function usage() {
  return {
    commands: ['propose', 'approve', 'reject', 'search', 'expire', 'revoke', 'write', 'status'],
    input: 'propose/write accept --input <json-file>, --json <json>, or field flags; JSON may also wrap the entry in {"entry": ...}',
    required_entry_fields: ['provenance', 'confidence', 'scope', 'owner_role', 'created_at', 'expires_at'],
    examples: [
      'node tools/organization-memory.mjs status --file state/organization-memory/entries.jsonl',
      'node tools/organization-memory.mjs approve <id> --actor quality-security-lead --file <jsonl>',
      'node tools/organization-memory.mjs search "release gate" --role qa-engineer --project P --file <jsonl>',
    ],
  };
}

export function runCli(argv = process.argv.slice(2)) {
  try {
    const { command, id, flags } = parseArgs(argv);
    const file = flags.file ?? DEFAULT_ORGANIZATION_MEMORY_FILE;
    if (flags.help || command === 'help') return { ok: true, result: usage() };
    let result;
    if (command === 'propose' || command === 'write') {
      const raw = readJsonInput(flags);
      const input = isObject(raw.entry) ? raw.entry : raw;
      const options = { file, sanitize: flags.sanitize === true, at: flags.at };
      if (command === 'write') {
        result = writeMemory(input, {
          ...options,
          approved: flags.approved === true,
          approver_role: flags.approver ?? flags.actor ?? flags.role,
        });
      } else {
        result = proposeMemory(input, { ...options, actor_role: flags.actor ?? flags.role ?? input.owner_role });
      }
    } else if (command === 'approve') {
      result = approveMemory(id, { file, approver_role: flags.approver ?? flags.actor ?? flags.role, at: flags.at, reason: flags.reason });
    } else if (command === 'reject') {
      result = rejectMemory(id, { file, actor_role: flags.actor ?? flags.role, at: flags.at, reason: flags.reason });
    } else if (command === 'revoke') {
      result = revokeMemory(id, { file, actor_role: flags.actor ?? flags.role, at: flags.at, reason: flags.reason });
    } else if (command === 'expire') {
      result = expireMemory(id, { file, at: flags.at, reason: flags.reason });
    } else if (command === 'search') {
      const query = flags.query ?? id;
      const context = searchContext(flags);
      const results = searchMemory(undefined, query, {
        file,
        groupId: context.groupId,
        projectId: context.projectId,
        organization: context.organization,
        limit: flags.limit === undefined ? 5 : Number(flags.limit),
        at: flags.at,
      });
      result = { ok: true, query, context, count: results.length, results };
    } else if (command === 'status') {
      result = { ok: true, result: organizationMemoryStatus({ file, at: flags.at }) };
    } else {
      return fail(`unknown command: ${command}`);
    }
    return result;
  } catch (error) {
    const message = error instanceof SyntaxError ? 'invalid JSON input' : String(error.message ?? error);
    return fail(message);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const result = runCli();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
