import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MATRIX = JSON.parse(fs.readFileSync(path.join(ROOT, 'specs', 'permission-matrix.json'), 'utf8'));
const MATRIX_BY_ID = new Map(MATRIX.roles.map((row) => [row.role_id, row]));
const TOOLS = new Set(MATRIX.tools.map((tool) => (typeof tool === 'string' ? tool : tool.id)));
const HIGH_RISK = new Set(MATRIX.high_risk);

export function appendAudit(auditFile, entry) {
  if (!auditFile) return;
  const absolute = path.isAbsolute(auditFile) ? auditFile : path.resolve(ROOT, auditFile);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.appendFileSync(absolute, `${JSON.stringify(entry)}\n`, 'utf8');
}

export function authorize(options) {
  const { roleId, tool, card } = options;
  const at = options.at ?? new Date().toISOString();
  const taskId = card?.task_id ?? options.taskId ?? null;
  const auditFile = options.auditFile;
  const base = { at, task_id: taskId, role_id: roleId, tool, decision: 'deny', reason: '' };

  const finish = (decision, reason, extra = {}) => {
    const result = { ...base, decision, reason, ...extra };
    appendAudit(auditFile, result);
    return { ...result, ok: decision === 'allow' };
  };

  if (!TOOLS.has(tool)) return finish('deny', 'unknown tool');
  const row = MATRIX_BY_ID.get(roleId);
  if (!row) return finish('deny', 'unknown role');

  const cardAllowed = card?.permissions?.allowed ?? [];
  const cardDenied = card?.permissions?.denied ?? [];
  const cardApproval = card?.permissions?.requires_approval ?? [];
  const approved = options.approved === true && card?.approval?.status === 'approved';

  if (cardDenied.includes(tool)) return finish('deny', 'denied by task card');
  if (row.deny.includes(tool)) return finish('deny', 'denied by role matrix');
  if (HIGH_RISK.has(tool)) {
    if (approved && (cardApproval.includes(tool) || row.requires_approval.includes(tool))) {
      return finish('allow', 'high-risk approved and task-scoped', { high_risk: true });
    }
    if (cardApproval.includes(tool) || row.requires_approval.includes(tool)) {
      return finish('requires_approval', 'high-risk tool requires explicit approval', { high_risk: true });
    }
    return finish('deny', 'high-risk tool not approved');
  }
  if (!row.allow.includes(tool)) return finish('deny', 'tool not in role allow list');
  if (row.requires_approval.includes(tool)) {
    return approved
      ? finish('allow', 'role approval granted', { requires_approval: true })
      : finish('requires_approval', 'role requires approval', { requires_approval: true });
  }
  if (cardApproval.includes(tool)) {
    return approved
      ? finish('allow', 'task approval granted', { requires_approval: true })
      : finish('requires_approval', 'task requires approval', { requires_approval: true });
  }
  if (!cardAllowed.includes(tool)) return finish('deny', 'tool not in task allowed scope');
  return finish('allow', 'role allow + task scope');
}

export function authorizeTools(options) {
  return options.tools.map((tool) => authorize({ ...options, tool }));
}

export function readAudit(auditFile) {
  const absolute = path.isAbsolute(auditFile) ? auditFile : path.resolve(ROOT, auditFile);
  if (!fs.existsSync(absolute)) return [];
  return fs
    .readFileSync(absolute, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function auditSummary(entries) {
  const byDecision = {};
  for (const entry of entries) byDecision[entry.decision] = (byDecision[entry.decision] ?? 0) + 1;
  return {
    total: entries.length,
    by_decision: byDecision,
    denied: entries.filter((entry) => entry.decision === 'deny').map((entry) => `${entry.role_id}:${entry.tool}`),
    approvals: entries.filter((entry) => entry.decision === 'requires_approval').length,
  };
}

export const PERMISSION_HIGH_RISK = [...HIGH_RISK];