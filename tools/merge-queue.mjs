import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mergeWorkspace } from './worktree.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'orchestration-v4-policy.json');

function loadPolicy(file) {
  return JSON.parse(fs.readFileSync(file ?? DEFAULT_POLICY, 'utf8'));
}

export function createMergeQueue(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const file = path.resolve(root, options.stateFile ?? 'state/m4/merge-queue.json');
  const policy = options.policy ?? loadPolicy(options.policyFile);
  const read = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { schema: 'codeforge.merge-queue/v1', items: [] };
  const write = (state) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(temporary, file);
  };
  return {
    status() { return read(); },
    submit(input) {
      if (!input.task_id || !input.source_node || !input.author_role || !input.workspace || !input.target_dir) return { ok: false, error: 'invalid merge submission' };
      if (input.author_role === policy.merge_queue.neutral_role) return { ok: false, error: 'neutral merge role cannot author the feature' };
      const state = read();
      const id = `merge-${crypto.randomUUID()}`;
      const item = {
        merge_id: id,
        task_id: input.task_id,
        source_node: input.source_node,
        author_role: input.author_role,
        workspace: input.workspace,
        target_dir: input.target_dir,
        evidence: input.evidence ?? [],
        tests_passed: input.tests_passed === true,
        status: 'submitted',
        approved_by: null,
        merged_at: null,
        created_at: new Date().toISOString(),
      };
      state.items.push(item);
      write(state);
      return { ok: true, item };
    },
    approve(mergeId, roleId) {
      if (!policy.merge_queue.required_approver_roles.includes(roleId)) return { ok: false, error: 'approver role not allowed' };
      const state = read();
      const item = state.items.find((entry) => entry.merge_id === mergeId);
      if (!item) return { ok: false, error: 'merge item not found' };
      if (item.status !== 'submitted') return { ok: false, error: 'only submitted items can be approved' };
      item.status = 'approved';
      item.approved_by = roleId;
      write(state);
      return { ok: true, item };
    },
    merge(mergeId, roleId) {
      if (roleId !== policy.merge_queue.neutral_role) return { ok: false, error: 'only neutral merge role can merge' };
      const state = read();
      const item = state.items.find((entry) => entry.merge_id === mergeId);
      if (!item) return { ok: false, error: 'merge item not found' };
      if (item.status !== 'approved') return { ok: false, error: 'merge item is not approved' };
      if (policy.merge_queue.require_tests_passed && !item.tests_passed) return { ok: false, error: 'tests have not passed' };
      const result = mergeWorkspace({ workspace: item.workspace, targetDir: item.target_dir });
      if (!result.ok) return { ok: false, error: 'merge conflict', conflicts: result.conflicts };
      item.status = 'merged';
      item.merged_at = new Date().toISOString();
      item.applied = result.applied;
      write(state);
      return { ok: true, item, applied: result.applied };
    }
  };
}
