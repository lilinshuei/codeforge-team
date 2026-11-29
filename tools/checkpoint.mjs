import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function resolveTaskDir(input) {
  return path.isAbsolute(input) ? input : path.resolve(ROOT, input);
}

export function createNodeCheckpoint(taskDirInput, nodeId, options = {}) {
  const taskDir = resolveTaskDir(taskDirInput);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const state = readJson(path.join(taskDir, 'state.json'));
  const node = graph.nodes.find((item) => item.id === nodeId);
  const stateNode = state.nodes.find((item) => item.node_id === nodeId);
  if (!node || !stateNode) return { ok: false, error: `unknown node: ${nodeId}` };
  if (stateNode.status !== 'done') return { ok: false, error: `node ${nodeId} is ${stateNode.status}, checkpoint requires done` };

  const checkpointId = `node-${nodeId}`;
  const relative = `state/checkpoints/${graph.task_id}/${checkpointId}.json`;
  const absolute = path.join(ROOT, relative);
  const artifacts = (stateNode.artifacts ?? []).map((file) => {
    const full = path.resolve(ROOT, file);
    return {
      path: file,
      exists: fs.existsSync(full),
      sha256: fs.existsSync(full) ? sha256File(full) : null,
    };
  });
  const payload = {
    schema: 'codeforge.node-checkpoint/v1',
    task_id: graph.task_id,
    graph_id: graph.graph_id,
    node_id: nodeId,
    role_id: node.owner_role,
    stage: node.stage,
    status: stateNode.status,
    attempts: stateNode.attempts,
    handoff: stateNode.handoff ?? null,
    artifacts,
    tokens_used: stateNode.tokens_used ?? 0,
    nodes_done: state.nodes.filter((item) => item.status === 'done').map((item) => item.node_id).sort(),
    created_at: options.now ?? new Date().toISOString(),
  };
  writeJson(absolute, payload);

  const existing = state.checkpoints.find((item) => item.id === checkpointId);
  if (existing) {
    existing.created_at = payload.created_at;
    existing.path = relative;
  } else {
    state.checkpoints.push({
      id: checkpointId,
      created_at: payload.created_at,
      path: relative,
      reason: `节点 ${nodeId} 完成`,
      nodes_done: [nodeId],
    });
  }
  stateNode.checkpoint_path = relative;
  state.updated_at = payload.created_at;
  writeJson(path.join(taskDir, 'state.json'), state);
  return { ok: true, node_id: nodeId, path: relative, artifacts: artifacts.length };
}

export function verifyNodeCheckpoints(taskDirInput) {
  const taskDir = resolveTaskDir(taskDirInput);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const state = readJson(path.join(taskDir, 'state.json'));
  const done = state.nodes.filter((item) => item.status === 'done');
  const checks = [];
  for (const stateNode of done) {
    const checkpoint = state.checkpoints.find((item) => item.id === `node-${stateNode.node_id}`);
    const absolute = checkpoint ? path.resolve(ROOT, checkpoint.path) : null;
    const valid = Boolean(absolute && fs.existsSync(absolute));
    let hashesOk = false;
    if (valid) {
      const payload = readJson(absolute);
      hashesOk = (payload.artifacts ?? []).every((artifact) => {
        if (!artifact.exists) return true;
        const full = path.resolve(ROOT, artifact.path);
        return fs.existsSync(full) && sha256File(full) === artifact.sha256;
      });
    }
    checks.push({ node_id: stateNode.node_id, checkpoint: valid, hashes: hashesOk });
  }
  return {
    ok: checks.length === done.length && checks.every((item) => item.checkpoint && item.hashes),
    done_nodes: done.length,
    checks,
  };
}

export function recoveryPlan(taskDirInput) {
  const taskDir = resolveTaskDir(taskDirInput);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const state = readJson(path.join(taskDir, 'state.json'));
  const checkpoints = state.checkpoints.filter((item) => item.id?.startsWith('node-'));
  const done = new Set(state.nodes.filter((item) => item.status === 'done').map((item) => item.node_id));
  const checkpointed = new Set(checkpoints.flatMap((item) => item.nodes_done ?? []));
  const missing = [...done].filter((id) => !checkpointed.has(id));
  const pending = state.nodes.filter((item) => ['pending', 'ready'].includes(item.status)).map((item) => item.node_id);
  const blocked = state.nodes.filter((item) => ['blocked', 'failed'].includes(item.status)).map((item) => item.node_id);
  return {
    ok: missing.length === 0,
    nodes: graph.nodes.length,
    done: done.size,
    checkpoints: checkpoints.length,
    missing_checkpoints: missing,
    pending,
    blocked,
    last_checkpoint: checkpoints.at(-1)?.path ?? null,
    safe_to_resume: state.resume.safe_to_resume,
  };
}

export function strongKillRecovery(taskDirInput, runningNodeId, options = {}) {
  const taskDir = resolveTaskDir(taskDirInput);
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const state = readJson(path.join(taskDir, 'state.json'));
  const stateNode = state.nodes.find((item) => item.node_id === runningNodeId);
  if (!stateNode) return { ok: false, error: `unknown node: ${runningNodeId}` };
  stateNode.status = 'running';
  stateNode.started_at = options.now ?? new Date().toISOString();
  stateNode.error = 'simulated hard kill';
  state.status = 'running';
  state.resume.safe_to_resume = false;
  state.updated_at = stateNode.started_at;
  const graphNode = graph.nodes.find((item) => item.id === runningNodeId);
  if (graphNode) graphNode.status = 'running';
  writeJson(path.join(taskDir, 'state.json'), state);
  writeJson(path.join(taskDir, 'task-graph.json'), graph);
  return {
    ok: true,
    node_id: runningNodeId,
    done_before_crash: state.nodes.filter((item) => item.status === 'done').length,
    checkpoints_before_crash: state.checkpoints.filter((item) => item.id?.startsWith('node-')).length,
  };
}