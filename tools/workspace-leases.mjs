import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'orchestration-v4-policy.json');

function loadPolicy(file) {
  return JSON.parse(fs.readFileSync(file ?? DEFAULT_POLICY, 'utf8'));
}

function safePath(value) {
  if (typeof value !== 'string' || !value || path.isAbsolute(value)) return false;
  return value.split(/[\\/]/).every((part) => part && part !== '.' && part !== '..');
}

export function createLeaseManager(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const file = path.resolve(root, options.stateFile ?? 'state/m4/workspace-leases.json');
  const policy = options.policy ?? loadPolicy(options.policyFile);
  const now = options.now ?? (() => new Date());
  const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { schema: 'codeforge.workspace-leases/v1', leases: [] };
  const write = (state) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, file);
  };
  const expire = (at = now()) => {
    const state = read();
    const before = state.leases.length;
    state.leases = state.leases.filter((lease) => Date.parse(lease.expires_at) > at.getTime());
    if (state.leases.length !== before) write(state);
    return before - state.leases.length;
  };
  return {
    status(at = now()) {
      expire(at);
      return read();
    },
    acquire(input, at = now()) {
      if (!input.task_id || !input.node_id || !input.role_id || !safePath(input.path) || !['read', 'write'].includes(input.mode)) {
        return { ok: false, error: 'invalid lease request' };
      }
      expire(at);
      const state = read();
      const leaseId = input.lease_id ?? `lease-${crypto.randomUUID()}`;
      const existing = state.leases.find((lease) => lease.lease_id === leaseId);
      if (existing) return { ok: true, lease: existing, duplicate: true };
      const conflicts = state.leases.filter((lease) => lease.path === input.path && (
        input.mode === 'write' || lease.mode === 'write' || policy.workspace_leases.read_read_compatible === false
      ));
      if (conflicts.length) return { ok: false, error: 'workspace lease conflict', conflicts };
      const lease = {
        lease_id: leaseId,
        task_id: input.task_id,
        node_id: input.node_id,
        role_id: input.role_id,
        path: input.path,
        mode: input.mode,
        acquired_at: at.toISOString(),
        expires_at: new Date(at.getTime() + (input.ttl_ms ?? policy.workspace_leases.default_ttl_ms)).toISOString(),
      };
      state.leases.push(lease);
      write(state);
      return { ok: true, lease, duplicate: false };
    },
    release(leaseId, roleId, at = now()) {
      expire(at);
      const state = read();
      const index = state.leases.findIndex((lease) => lease.lease_id === leaseId);
      if (index < 0) return { ok: false, error: 'lease not found' };
      if (state.leases[index].role_id !== roleId) return { ok: false, error: 'wrong owner' };
      const [lease] = state.leases.splice(index, 1);
      write(state);
      return { ok: true, lease };
    },
    expire(at = now()) {
      return { ok: true, expired: expire(at) };
    }
  };
}
