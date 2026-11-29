import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'orchestration-v4-policy.json');

function loadPolicy(file) {
  return JSON.parse(fs.readFileSync(file ?? DEFAULT_POLICY, 'utf8'));
}

function validEvidence(evidence) {
  return Array.isArray(evidence) && evidence.length > 0 && evidence.every((item) =>
    typeof item.path === 'string' && item.path.length > 0 && /^[a-f0-9]{64}$/.test(item.sha256 ?? '')
  );
}

export function createRoleLifecycle(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const file = path.resolve(root, options.stateFile ?? 'state/m4/role-lifecycle.json');
  const policy = options.policy ?? loadPolicy(options.policyFile);
  const projection = options.projection ?? JSON.parse(fs.readFileSync(path.join(root, 'specs', 'agent-registry.v2.json'), 'utf8'));
  const ensure = () => {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    const state = {
      schema: 'codeforge.role-lifecycle/v1',
      policy_version: policy.version,
      roles: projection.agents.map((agent) => ({
        role_id: agent.id,
        state: policy.role_lifecycle.initial_state,
        updated_at: null,
        evidence: [],
        approved_by: null,
        history: []
      })),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    return state;
  };
  const write = (state) => {
    const temporary = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, file);
  };
  return {
    status() { return ensure(); },
    transition(input) {
      const state = ensure();
      const role = state.roles.find((entry) => entry.role_id === input.role_id);
      if (!role) return { ok: false, error: 'unknown role' };
      if (!(policy.role_lifecycle.transitions[role.state] ?? []).includes(input.to)) return { ok: false, error: `invalid transition ${role.state} -> ${input.to}` };
      if (policy.role_lifecycle.require_evidence && !validEvidence(input.evidence)) return { ok: false, error: 'evidence with sha256 is required' };
      if (policy.role_lifecycle.require_approver && (typeof input.approved_by !== 'string' || !input.approved_by.trim())) return { ok: false, error: 'approver is required' };
      const event = {
        from: role.state,
        to: input.to,
        evidence: input.evidence,
        approved_by: input.approved_by,
        reason: input.reason ?? '',
        at: input.at ?? new Date().toISOString(),
      };
      role.state = input.to;
      role.updated_at = event.at;
      role.evidence = input.evidence;
      role.approved_by = input.approved_by;
      role.history.push(event);
      write(state);
      return { ok: true, role };
    }
  };
}
