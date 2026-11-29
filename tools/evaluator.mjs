import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { validateHandoff } from './handoff.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'evaluator-policy.v1.json');
const TEAM_FILE = path.join(ROOT, 'team.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function loadEvaluatorPolicy(file = POLICY_FILE) {
  return readJson(file);
}

export function loadTeamRoles(file = TEAM_FILE) {
  return readJson(file).members.map((member) => member.id);
}

function clamp(value) {
  return Math.max(0, Math.min(100, Number(value.toFixed(2))));
}

export function gradeFor(score, policy = loadEvaluatorPolicy()) {
  const item = policy.grades.find((entry) => score >= entry.min);
  return item?.grade ?? 'D';
}

export function scoreTask(input, policy = loadEvaluatorPolicy()) {
  const metrics = input.metrics;
  const delivery = clamp(metrics.completion_rate * 60 + metrics.gate_pass_rate * 40);
  const evidence = clamp(metrics.handoff_rate * 40 + metrics.checkpoint_rate * 40 + metrics.test_evidence_rate * 20);
  const efficiencyBase = Math.min(100, (metrics.saved_pct / 40) * 80 + 20);
  const efficiency = clamp(metrics.budget_status === 'exhausted' ? efficiencyBase * 0.5 : efficiencyBase);
  const reliability = clamp(
    Math.max(0, 100 - metrics.failed_nodes * 15 - metrics.recovery_failures * 25) * (0.7 + metrics.recovery_rate * 0.3),
  );
  const compliance = clamp(
    (metrics.security_pass ? 70 : 20) + (metrics.approval_pass ? 15 : 0) + (metrics.permission_violations === 0 ? 15 : 0),
  );
  const dimensions = { delivery, evidence, efficiency, reliability, compliance };
  const weightTotal = Object.values(policy.weights).reduce((total, weight) => total + weight, 0);
  const score = Number(
    (
      Object.entries(policy.weights)
        .reduce((total, [key, weight]) => total + dimensions[key] * weight, 0) / weightTotal
    ).toFixed(2),
  );
  return {
    schema: 'codeforge.evaluation/v1',
    task_id: input.task_id,
    dimensions,
    weights: policy.weights,
    score,
    grade: gradeFor(score, policy),
    passed: score >= policy.pass_score,
    metrics,
    recovery_cases: input.recovery_cases ?? [],
    synthetic: true,
    at: input.at ?? new Date().toISOString(),
    formula:
      'delivery=完成率*60+门禁通过率*40; evidence=handoff*40+checkpoint*40+test证据*20; efficiency=min(100,saved/40*80+20) 且预算耗尽减半; reliability=max(0,100-失败*15-恢复失败*25)*(0.7+恢复率*0.3); compliance=security70+approval15+无权限违规15',
  };
}

export function scoreRoles(teamRoles, taskResults, policy = loadEvaluatorPolicy()) {
  const entries = [];
  for (const roleId of teamRoles) {
    const samples = [];
    for (const task of taskResults) {
      const stat = task.role_stats?.[roleId];
      if (!stat || stat.nodes_done === 0) continue;
      samples.push({ task, stat });
    }
    if (!samples.length) {
      entries.push({
        schema: 'codeforge.role-evaluation/v1',
        role_id: roleId,
        active: false,
        samples: 0,
        score: policy.role_scoring.inactive_score,
        grade: null,
        dimensions: null,
        task_ids: [],
        tokens_used: 0,
        nodes_done: 0,
        gates_passed: 0,
        recovery_cases: 0,
        synthetic: true,
      });
      continue;
    }
    const nodesDone = samples.reduce((sum, item) => sum + item.stat.nodes_done, 0);
    const nodesTotal = samples.reduce((sum, item) => sum + item.stat.nodes_total, 0);
    const handoffOk = samples.reduce((sum, item) => sum + item.stat.handoff_ok, 0);
    const checkpointOk = samples.reduce((sum, item) => sum + item.stat.checkpoint_ok, 0);
    const tokens = samples.reduce((sum, item) => sum + item.stat.tokens_used, 0);
    const delivery = clamp((nodesDone / nodesTotal) * 100);
    const evidence = clamp(((handoffOk + checkpointOk) / (nodesDone * 2)) * 100);
    const average = (key) =>
      samples.reduce((sum, item) => sum + item.task.dimensions[key], 0) / samples.length;
    const efficiency = clamp(average('efficiency'));
    const reliability = clamp(average('reliability'));
    const compliance = clamp(average('compliance'));
    const dimensions = { delivery, evidence, efficiency, reliability, compliance };
    const weightTotal = Object.values(policy.weights).reduce((total, weight) => total + weight, 0);
    const score = Number(
      (
        Object.entries(policy.weights)
          .reduce((total, [key, weight]) => total + dimensions[key] * weight, 0) / weightTotal
      ).toFixed(2),
    );
    entries.push({
      schema: 'codeforge.role-evaluation/v1',
      role_id: roleId,
      active: true,
      samples: samples.length,
      score,
      grade: gradeFor(score, policy),
      dimensions,
      task_ids: samples.map((item) => item.task.task_id),
      tokens_used: tokens,
      nodes_done: nodesDone,
      gates_passed: samples.reduce((sum, item) => sum + (item.task.gates_passed ?? 0), 0),
      recovery_cases: samples.reduce((sum, item) => sum + (item.stat.recovery_cases ?? 0), 0),
      synthetic: true,
    });
  }
  return {
    schema: 'codeforge.role-evaluation-report/v1',
    total_roles: teamRoles.length,
    active_roles: entries.filter((entry) => entry.active).length,
    inactive_roles: entries.filter((entry) => !entry.active).length,
    entries,
    at: new Date().toISOString(),
  };
}

export function roleStatsForTask(taskDirInput) {
  const taskDir = path.isAbsolute(taskDirInput) ? taskDirInput : path.resolve(ROOT, taskDirInput);
  const state = readJson(path.join(taskDir, 'state.json'));
  const graph = readJson(path.join(taskDir, 'task-graph.json'));
  const stats = {};
  for (const node of graph.nodes) {
    const stateNode = state.nodes.find((item) => item.node_id === node.id);
    const stat = (stats[node.owner_role] = stats[node.owner_role] ?? {
      nodes_total: 0,
      nodes_done: 0,
      handoff_ok: 0,
      checkpoint_ok: 0,
      tokens_used: 0,
      recovery_cases: 0,
    });
    stat.nodes_total += 1;
    if (stateNode?.status === 'done') {
      stat.nodes_done += 1;
      if (validateHandoff(stateNode.handoff).ok) stat.handoff_ok += 1;
      if (stateNode.checkpoint_path && fs.existsSync(path.resolve(ROOT, stateNode.checkpoint_path))) {
        const checkpoint = readJson(path.resolve(ROOT, stateNode.checkpoint_path));
        const hashesOk = (checkpoint.artifacts ?? []).every((artifact) => {
          if (!artifact.exists) return true;
          const full = path.resolve(ROOT, artifact.path);
          return fs.existsSync(full) && crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') === artifact.sha256;
        });
        if (hashesOk) stat.checkpoint_ok += 1;
      }
      stat.tokens_used += stateNode.tokens_used ?? 0;
    }
  }
  return stats;
}

export function validateEvaluation(evaluation, policy = loadEvaluatorPolicy()) {
  const errors = [];
  if (!evaluation || evaluation.schema !== 'codeforge.evaluation/v1') errors.push('schema invalid');
  for (const key of Object.keys(policy.weights)) {
    if (typeof evaluation?.dimensions?.[key] !== 'number') errors.push(`dimension missing: ${key}`);
  }
  if (evaluation) {
    const weightTotal = Object.values(policy.weights).reduce((total, weight) => total + weight, 0);
    const recomputed = Number(
      (
        Object.entries(policy.weights)
          .reduce((total, [key, weight]) => total + evaluation.dimensions[key] * weight, 0) / weightTotal
      ).toFixed(2),
    );
    if (Math.abs(recomputed - evaluation.score) > 0.01) errors.push('score is not recomputable');
    if (evaluation.passed !== (evaluation.score >= policy.pass_score)) errors.push('passed flag inconsistent');
  }
  return { ok: errors.length === 0, errors };
}

export const EVALUATOR_POLICY_FILE = POLICY_FILE;