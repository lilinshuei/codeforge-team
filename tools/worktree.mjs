import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WORKSPACE_ROOT = path.join(ROOT, 'state', 'm2', 'workspaces');
const MANIFEST = '.codeforge-workspace.json';

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_');
}

function listFiles(dir, prefix = '') {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (relative === MANIFEST) continue;
    if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files.sort();
}

function hashFile(file) {
  return sha256(fs.readFileSync(file));
}

export function workspacePath(taskId, nodeId, root = WORKSPACE_ROOT) {
  return path.join(root, safeSegment(taskId), safeSegment(nodeId));
}

export function createWorkspace(options) {
  const root = options.workspaceRoot ? path.resolve(ROOT, options.workspaceRoot) : WORKSPACE_ROOT;
  const dir = workspacePath(options.taskId, options.nodeId, root);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const baseline = {};
  for (const relative of options.baseFiles ?? []) {
    const source = path.resolve(ROOT, relative);
    if (!fs.existsSync(source)) continue;
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    baseline[relative.replaceAll('\\', '/')] = hashFile(source);
  }
  const manifest = {
    schema: 'codeforge.workspace/v1',
    task_id: options.taskId,
    node_id: options.nodeId,
    role_id: options.roleId,
    isolated: true,
    baseline,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { dir, manifest };
}

export function workspaceDiff(workspace) {
  const manifestPath = path.join(workspace, MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const current = listFiles(workspace);
  const baseline = manifest.baseline ?? {};
  const added = current.filter((file) => !(file in baseline));
  const modified = current.filter((file) => file in baseline && hashFile(path.join(workspace, file)) !== baseline[file]);
  const deleted = Object.keys(baseline).filter((file) => !current.includes(file));
  return {
    workspace,
    node_id: manifest.node_id,
    role_id: manifest.role_id,
    added,
    modified,
    deleted,
    changed: [...added, ...modified, ...deleted].sort(),
    files: current,
  };
}

export function mergeWorkspace(options) {
  const diff = workspaceDiff(options.workspace);
  const target = path.resolve(ROOT, options.targetDir ?? `state/m2/merge/${diff.node_id}`);
  fs.mkdirSync(target, { recursive: true });
  const manifestPath = path.join(options.workspace, MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const baseline = manifest.baseline ?? {};
  const conflicts = [];

  for (const file of [...diff.added, ...diff.modified]) {
    const targetFile = path.join(target, file);
    if (fs.existsSync(targetFile)) {
      const baseHash = baseline[file];
      const targetHash = hashFile(targetFile);
      if (targetHash !== baseHash) conflicts.push({ file, reason: 'target changed since baseline' });
    }
  }
  for (const file of diff.deleted) {
    const targetFile = path.join(target, file);
    if (fs.existsSync(targetFile)) {
      const baseHash = baseline[file];
      if (!baseHash || hashFile(targetFile) !== baseHash) conflicts.push({ file, reason: 'target differs from baseline' });
    }
  }

  if (conflicts.length && !options.allowOverwrite) {
    return { ok: false, target, conflicts, applied: [] };
  }

  for (const file of [...diff.added, ...diff.modified]) {
    const source = path.join(options.workspace, file);
    const destination = path.join(target, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
  }
  for (const file of diff.deleted) {
    fs.rmSync(path.join(target, file), { force: true });
  }

  const merged = {
    schema: 'codeforge.merge-manifest/v1',
    source_node: diff.node_id,
    role_id: diff.role_id,
    target: path.relative(ROOT, target).replaceAll('\\', '/'),
    applied: diff.changed,
    conflicts,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(target, `.merge-${safeSegment(diff.node_id)}.json`), `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return { ok: true, target, conflicts, applied: diff.changed };
}

export function cleanupWorkspace(workspace) {
  fs.rmSync(workspace, { recursive: true, force: true });
}

export function workspaceSummary(workspace) {
  const diff = workspaceDiff(workspace);
  return {
    workspace: path.relative(ROOT, workspace).replaceAll('\\', '/'),
    node_id: diff.node_id,
    role_id: diff.role_id,
    files: diff.files.length,
    added: diff.added.length,
    modified: diff.modified.length,
    deleted: diff.deleted.length,
  };
}