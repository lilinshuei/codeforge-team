import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resumeTask, requeueBlocked, startNode, completeNode } from './orchestrator.mjs';
import { createNodeCheckpoint, verifyNodeCheckpoints } from './checkpoint.mjs';
import { validateHandoff } from './handoff.mjs';
import { runSandboxed } from './sandbox.mjs';
import { routeRoleDynamic } from './model-router.mjs';
import { selectContext } from './context-index.mjs';
import { mergeWorkspace } from './worktree.mjs';
import { dedupePair, mergeCards } from './dedupe.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'auto-repair-policy.v1.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function resolveTaskDir(input) {
  return path.isAbsolute(input) ? input : path.resolve(ROOT, input);
}

function statePaths(taskDir) {
  return {
    state: path.join(taskDir, 'state.json'),
    graph: path.join(taskDir, 'task-graph.json'),
  };
}

function readTask(taskDir) {
  const paths = statePaths(taskDir);
  return {
    taskDir,
    state: readJson(paths.state),
    graph: readJson(paths.graph),
  };
}

function writeTask(taskDir, task) {
  const paths = statePaths(taskDir);
  writeJson(paths.state, task.state);
  writeJson(paths.graph, task.graph);
}

function findNode(task, nodeId) {
  return {
    stateNode: task.state.nodes.find((node) => node.node_id === nodeId),
    graphNode: task.graph.nodes.find((node) => node.id === nodeId),
  };
}

function pickDoneNode(task, preferred) {
  if (preferred) return preferred;
  const done = task.state.nodes.filter((node) => node.status === 'done');
  return done.at(-1)?.node_id ?? null;
}

export function loadAutoRepairPolicy(file = POLICY_FILE) {
  return readJson(file);
}

export const FAULT_IDS = loadAutoRepairPolicy().faults.map((fault) => fault.id);

function injectFault(faultId, context) {
  if (faultId === 'orphan_running') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode, graphNode } = findNode(task, nodeId);
    stateNode.status = 'running';
    stateNode.started_at = new Date().toISOString();
    stateNode.error = 'injected orphan: no active executor';
    graphNode.status = 'running';
    task.state.status = 'running';
    task.state.resume.safe_to_resume = false;
    writeTask(context.taskDir, task);
    return { ok: true, details: { node_id: nodeId, injected: 'done -> running' } };
  }

  if (faultId === 'missing_checkpoint') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const checkpointPath = stateNode.checkpoint_path ?? `state/checkpoints/${task.state.task_id}/node-${nodeId}.json`;
    const absolute = path.resolve(ROOT, checkpointPath);
    if (fs.existsSync(absolute)) fs.rmSync(absolute, { force: true });
    task.state.checkpoints = task.state.checkpoints.filter((item) => item.id !== `node-${nodeId}`);
    stateNode.checkpoint_path = null;
    writeTask(context.taskDir, task);
    return { ok: true, details: { node_id: nodeId, removed: checkpointPath } };
  }

  if (faultId === 'stale_checkpoint') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const checkpointPath = stateNode.checkpoint_path;
    const checkpoint = readJson(path.resolve(ROOT, checkpointPath));
    const artifact = checkpoint.artifacts.find((item) => item.exists);
    const absolute = path.resolve(ROOT, artifact.path);
    context.backups = context.backups ?? {};
    context.backups[artifact.path] = fs.readFileSync(absolute, 'utf8');
    fs.writeFileSync(absolute, `${context.backups[artifact.path]}\ntampered by fault injection\n`, 'utf8');
    return { ok: true, details: { node_id: nodeId, artifact: artifact.path, checkpoint: checkpointPath } };
  }

  if (faultId === 'invalid_handoff') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    if (!stateNode.handoff) {
      stateNode.handoff = {
        schema: 'codeforge.handoff/v1',
        node_id: nodeId,
        role_id: 'test-automation-engineer',
        decision: 'fault lab baseline',
        evidence: [],
        changed_files: [],
        risks: [],
        next_action: 'continue',
      };
    }
    delete stateNode.handoff.next_action;
    writeTask(context.taskDir, task);
    return { ok: true, details: { node_id: nodeId, removed: 'next_action' } };
  }

  if (faultId === 'broken_artifact') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const checkpoint = readJson(path.resolve(ROOT, stateNode.checkpoint_path));
    const artifact = checkpoint.artifacts.find((item) => item.exists);
    const absolute = path.resolve(ROOT, artifact.path);
    const backup = `${absolute}.bak`;
    fs.copyFileSync(absolute, backup);
    fs.rmSync(absolute, { force: true });
    return { ok: true, details: { node_id: nodeId, artifact: artifact.path, backup: path.relative(ROOT, backup).replaceAll('\\', '/') } };
  }

  if (faultId === 'merge_conflict') {
    const outcome = mergeWorkspace({ workspace: context.merge.workspace, targetDir: context.merge.targetDir });
    context.merge.detected = outcome;
    return {
      ok: !outcome.ok && outcome.conflicts.length > 0,
      details: { conflicts: outcome.conflicts, target: outcome.target },
    };
  }

  if (faultId === 'sandbox_timeout') {
    const result = runSandboxed({
      workspace: context.sandbox.workspace,
      command: 'node',
      args: [context.sandbox.script],
      timeoutMs: context.sandbox.shortMs,
      policyFile: context.sandbox.policyFile,
    });
    context.sandbox.shortResult = result;
    return { ok: result.timedOut, details: result };
  }

  if (faultId === 'model_unavailable') {
    const decision = routeRoleDynamic(
      context.routing.routing,
      context.routing.roleId,
      context.routing.tier,
      {
        forcedUnavailable: context.routing.forcedUnavailable ?? [context.routing.primary],
        approved: false,
      },
    );
    context.routing.decision = decision;
    return {
      ok: decision.availability[context.routing.primary]?.available === false,
      details: { primary: context.routing.primary, availability: decision.availability },
    };
  }

  if (faultId === 'context_miss') {
    const selection = selectContext(context.context.index, context.context.node, {
      limit: context.context.limit,
      mandatory: [],
      exclude: context.context.mandatory,
    });
    context.context.selection = selection;
    const selectedPaths = new Set(selection.selected.map((item) => item.path));
    const missed = context.context.mandatory.filter((item) => !selectedPaths.has(item));
    return { ok: missed.length > 0, details: { missed, selected: selection.selected.map((item) => item.path) } };
  }

  if (faultId === 'duplicate_task') {
    const result = dedupePair(context.dedupe.canonical, context.dedupe.candidate, context.dedupe.options);
    context.dedupe.result = result;
    return { ok: result.action === 'merge', details: { score: result.score, action: result.action } };
  }

  return { ok: false, details: { error: `no injector for ${faultId}` } };
}

function detectFault(faultId, context) {
  if (faultId === 'orphan_running') {
    const task = readTask(context.taskDir);
    const running = task.state.nodes.filter((node) => node.status === 'running').map((node) => node.node_id);
    return { detected: running.length > 0, details: { running } };
  }
  if (faultId === 'missing_checkpoint') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const checkpointPath = stateNode.checkpoint_path ?? `state/checkpoints/${task.state.task_id}/node-${nodeId}.json`;
    const exists = fs.existsSync(path.resolve(ROOT, checkpointPath));
    return { detected: !exists, details: { node_id: nodeId, checkpoint: checkpointPath, exists } };
  }
  if (faultId === 'stale_checkpoint' || faultId === 'broken_artifact') {
    const check = verifyNodeCheckpoints(context.taskDir);
    const failed = check.checks.filter((item) => !item.checkpoint || !item.hashes);
    return { detected: failed.length > 0, details: { failed } };
  }
  if (faultId === 'invalid_handoff') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const validation = validateHandoff(stateNode.handoff);
    return { detected: !validation.ok, details: { node_id: nodeId, errors: validation.errors } };
  }
  if (faultId === 'merge_conflict') {
    const outcome = context.merge.detected ?? mergeWorkspace({ workspace: context.merge.workspace, targetDir: context.merge.targetDir });
    return { detected: !outcome.ok && outcome.conflicts.length > 0, details: { conflicts: outcome.conflicts } };
  }
  if (faultId === 'sandbox_timeout') {
    return { detected: Boolean(context.sandbox.shortResult?.timedOut), details: context.sandbox.shortResult };
  }
  if (faultId === 'model_unavailable') {
    const decision = context.routing.decision;
    const primaryDown = decision?.availability?.[context.routing.primary]?.available === false;
    return { detected: primaryDown, details: { status: decision?.status, selected: decision?.selected } };
  }
  if (faultId === 'context_miss') {
    const selectedPaths = new Set((context.context.selection?.selected ?? []).map((item) => item.path));
    const missed = context.context.mandatory.filter((item) => !selectedPaths.has(item));
    return { detected: missed.length > 0, details: { missed } };
  }
  if (faultId === 'duplicate_task') {
    const result = context.dedupe.result;
    return { detected: result?.action === 'merge', details: { score: result?.score, action: result?.action } };
  }
  return { detected: false, details: { error: `no detector for ${faultId}` } };
}

function repairFault(faultId, context) {
  if (faultId === 'orphan_running') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { graphNode, stateNode } = findNode(task, nodeId);
    const handoff = stateNode.handoff ?? null;
    const evidence = graphNode.outputs.filter((item) => fs.existsSync(path.resolve(ROOT, item)));
    const resumed = resumeTask({ task: context.taskDir, force: true, eventsFile: context.eventsFile });
    const requeued = requeueBlocked({ task: context.taskDir, reason: 'orphan repaired', eventsFile: context.eventsFile });
    const started = startNode({ task: context.taskDir, node: nodeId, eventsFile: context.eventsFile });
    const completed = started.ok
      ? completeNode({ task: context.taskDir, node: nodeId, evidence, handoff, tokensUsed: 0, eventsFile: context.eventsFile })
      : { ok: false, error: started.error };
    if (completed.ok) createNodeCheckpoint(context.taskDir, nodeId);
    return { repaired: Boolean(completed.ok), details: { resumed, requeued, started, completed } };
  }
  if (faultId === 'missing_checkpoint') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const created = createNodeCheckpoint(context.taskDir, nodeId);
    return { repaired: created.ok, details: created };
  }
  if (faultId === 'stale_checkpoint') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    for (const [artifact, content] of Object.entries(context.backups ?? {})) {
      fs.writeFileSync(path.resolve(ROOT, artifact), content, 'utf8');
    }
    const created = createNodeCheckpoint(context.taskDir, nodeId);
    return { repaired: created.ok, details: { restored: Object.keys(context.backups ?? {}), checkpoint: created } };
  }
  if (faultId === 'invalid_handoff') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const downstream = task.graph.nodes.filter((node) => node.depends_on.includes(nodeId)).map((node) => node.id);
    stateNode.handoff.next_action = downstream.length
      ? `continue to ${downstream.join(', ')}`
      : 'task complete; deliver evidence';
    writeTask(context.taskDir, task);
    return { repaired: true, details: { node_id: nodeId, next_action: stateNode.handoff.next_action } };
  }
  if (faultId === 'broken_artifact') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const checkpoint = readJson(path.resolve(ROOT, stateNode.checkpoint_path));
    const restored = [];
    for (const artifact of checkpoint.artifacts) {
      const absolute = path.resolve(ROOT, artifact.path);
      const backup = `${absolute}.bak`;
      if (fs.existsSync(backup)) {
        fs.copyFileSync(backup, absolute);
        fs.rmSync(backup, { force: true });
        restored.push(artifact.path);
      }
    }
    const created = createNodeCheckpoint(context.taskDir, nodeId);
    return { repaired: created.ok && restored.length > 0, details: { restored, checkpoint: created } };
  }
  if (faultId === 'merge_conflict') {
    const targetFile = path.resolve(context.merge.targetDir, context.merge.file);
    const sourceFile = path.resolve(context.merge.workspace, context.merge.file);
    const targetLines = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8').split(/\r?\n/) : [];
    const sourceLines = fs.readFileSync(sourceFile, 'utf8').split(/\r?\n/);
    const merged = [...new Set([...targetLines, ...sourceLines])].filter((line) => line.length > 0);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, `${merged.join('\n')}\n`, 'utf8');
    const audit = {
      schema: 'codeforge.merge-conflict-resolution/v1',
      strategy: 'union_merge',
      file: context.merge.file,
      target: path.relative(ROOT, targetFile).replaceAll('\\', '/'),
      lines: merged.length,
      at: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(context.merge.targetDir, 'merge-conflict-resolution.json'), `${JSON.stringify(audit, null, 2)}\n`, 'utf8');
    return { repaired: true, details: audit };
  }
  if (faultId === 'sandbox_timeout') {
    const result = runSandboxed({
      workspace: context.sandbox.workspace,
      command: 'node',
      args: [context.sandbox.script],
      timeoutMs: context.sandbox.longMs,
      policyFile: context.sandbox.policyFile,
    });
    context.sandbox.longResult = result;
    return { repaired: result.ok, details: result };
  }
  if (faultId === 'model_unavailable') {
    const decision = routeRoleDynamic(
      context.routing.routing,
      context.routing.roleId,
      context.routing.tier,
      {
        forcedUnavailable: context.routing.forcedUnavailable ?? [context.routing.primary],
        approved: true,
      },
    );
    context.routing.repairedDecision = decision;
    return {
      repaired: !decision.blocked && Boolean(decision.selected) && decision.selected !== context.routing.primary,
      details: { selected: decision.selected, requires_approval: decision.requires_approval, blocked: decision.blocked },
    };
  }
  if (faultId === 'context_miss') {
    const selection = selectContext(context.context.index, context.context.node, {
      limit: context.context.limit,
      mandatory: context.context.mandatory,
    });
    context.context.repairedSelection = selection;
    return { repaired: selection.missed.length === 0, details: { missed: selection.missed, selected: selection.selected.map((item) => item.path) } };
  }
  if (faultId === 'duplicate_task') {
    const merge = mergeCards(context.dedupe.canonical, context.dedupe.candidate, context.dedupe.options);
    context.dedupe.merge = merge;
    return { repaired: merge.cancelled.status === 'cancelled', details: merge.summary };
  }
  return { repaired: false, details: { error: `no repair for ${faultId}` } };
}

function verifyFault(faultId, context) {
  if (faultId === 'orphan_running') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const running = task.state.nodes.filter((node) => node.status === 'running').length;
    return { ok: running === 0 && stateNode.status === 'done', details: { running, status: stateNode.status } };
  }
  if (faultId === 'missing_checkpoint') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const exists = Boolean(stateNode.checkpoint_path && fs.existsSync(path.resolve(ROOT, stateNode.checkpoint_path)));
    const check = verifyNodeCheckpoints(context.taskDir);
    return { ok: exists && check.ok, details: { checkpoint: stateNode.checkpoint_path, verify_ok: check.ok } };
  }
  if (faultId === 'stale_checkpoint' || faultId === 'broken_artifact') {
    const check = verifyNodeCheckpoints(context.taskDir);
    return { ok: check.ok, details: check };
  }
  if (faultId === 'invalid_handoff') {
    const task = readTask(context.taskDir);
    const nodeId = pickDoneNode(task, context.nodeId);
    const { stateNode } = findNode(task, nodeId);
    const validation = validateHandoff(stateNode.handoff);
    return { ok: validation.ok, details: validation };
  }
  if (faultId === 'merge_conflict') {
    const targetFile = path.resolve(context.merge.targetDir, context.merge.file);
    const content = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : '';
    const source = fs.readFileSync(path.resolve(context.merge.workspace, context.merge.file), 'utf8');
    const sourceLines = source.split(/\r?\n/).filter(Boolean);
    return {
      ok: sourceLines.every((line) => content.includes(line)) && !content.includes('<<<<<<<'),
      details: { target: path.relative(ROOT, targetFile).replaceAll('\\', '/') },
    };
  }
  if (faultId === 'sandbox_timeout') {
    return { ok: Boolean(context.sandbox.longResult?.ok), details: context.sandbox.longResult };
  }
  if (faultId === 'model_unavailable') {
    const decision = context.routing.repairedDecision;
    return {
      ok: Boolean(decision && !decision.blocked && decision.selected && decision.selected !== context.routing.primary),
      details: { selected: decision?.selected, blocked: decision?.blocked },
    };
  }
  if (faultId === 'context_miss') {
    const selection = context.context.repairedSelection;
    return {
      ok: Boolean(selection && selection.missed.length === 0 && selection.selected.length > 0),
      details: { missed: selection?.missed, selected: selection?.selected?.map((item) => item.path) },
    };
  }
  if (faultId === 'duplicate_task') {
    const merge = context.dedupe.merge;
    return {
      ok: Boolean(merge && merge.cancelled.status === 'cancelled' && merge.canonical.dedupe?.merged_task_ids?.length),
      details: merge?.summary,
    };
  }
  return { ok: false, details: { error: `no verifier for ${faultId}` } };
}

export function runRepairCase(faultId, context) {
  const injection = injectFault(faultId, context);
  const detection = detectFault(faultId, context);
  if (!injection.ok || !detection.detected) {
    return {
      schema: 'codeforge.repair-case/v1',
      fault_id: faultId,
      injected: injection.ok,
      detected: detection.detected,
      repaired: false,
      injection,
      detection,
      at: new Date().toISOString(),
    };
  }
  const repair = repairFault(faultId, context);
  const verification = verifyFault(faultId, context);
  return {
    schema: 'codeforge.repair-case/v1',
    fault_id: faultId,
    strategy: loadAutoRepairPolicy().faults.find((fault) => fault.id === faultId)?.strategy ?? null,
    injected: true,
    detected: true,
    repaired: Boolean(repair.repaired && verification.ok),
    injection,
    detection,
    repair,
    verification,
    at: new Date().toISOString(),
  };
}

export function summarizeRepairs(cases, policy = loadAutoRepairPolicy()) {
  const repaired = cases.filter((item) => item.repaired).length;
  return {
    schema: 'codeforge.repair-report/v1',
    total: cases.length,
    injected: cases.filter((item) => item.injected).length,
    detected: cases.filter((item) => item.detected).length,
    repaired,
    failed: cases.filter((item) => !item.repaired).map((item) => item.fault_id),
    min_required: 8,
    meets_requirement: repaired >= 8 && cases.length >= policy.faults.length,
    strategy_coverage: policy.faults.length,
    synthetic: true,
    at: new Date().toISOString(),
  };
}

export const AUTO_REPAIR_POLICY_FILE = POLICY_FILE;