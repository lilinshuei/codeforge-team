const THRESHOLDS = [
  { at: 100, status: 'exhausted', action: 'block-new-agents', message: 'Token 预算已耗尽：禁止启动新 Agent，仅允许收尾当前节点' },
  { at: 85, status: 'critical', action: 'shrink-context', message: 'Token 预算达到 85%：强制压缩上下文并停止低优先级探索' },
  { at: 70, status: 'warning', action: 'warn', message: 'Token 预算达到 70%：提示节点减少无关读取' },
];

export function createTokenBudget(card) {
  const spec = card?.token_budget;
  if (!spec) return null;
  const stages = ['plan', 'build', 'gate', 'review', 'deliver'];
  const sum = stages.reduce((total, stage) => total + (spec.by_stage?.[stage] ?? 0), 0);
  if (sum > spec.total) {
    throw new Error(`token_budget.by_stage 合计 ${sum} 超过 total ${spec.total}`);
  }
  const byStage = {};
  for (const stage of stages) {
    byStage[stage] = { limit: spec.by_stage?.[stage] ?? 0, used: 0 };
  }
  return {
    total: spec.total,
    used_total: 0,
    by_stage: byStage,
    status: 'ok',
    warnings: [],
  };
}

export function evaluateBudget(budget) {
  if (!budget) return { status: 'none', pct: 0, threshold: null, blocked: false, message: '未配置 Token 预算' };
  const pct = budget.total > 0 ? (budget.used_total / budget.total) * 100 : 100;
  const threshold = THRESHOLDS.find((item) => pct >= item.at) ?? null;
  return {
    status: threshold?.status ?? 'ok',
    pct: Number(pct.toFixed(2)),
    threshold: threshold?.at ?? null,
    action: threshold?.action ?? 'none',
    blocked: threshold?.status === 'exhausted',
    message: threshold?.message ?? 'Token 预算充足',
  };
}

export function recordTokens(budget, stage, tokens) {
  if (!budget) return evaluateBudget(null);
  const amount = Number.isInteger(tokens) && tokens > 0 ? tokens : 0;
  if (!budget.by_stage[stage]) throw new Error(`unknown budget stage: ${stage}`);
  budget.by_stage[stage].used += amount;
  budget.used_total += amount;
  const evaluation = evaluateBudget(budget);
  budget.status = evaluation.status;
  if (evaluation.threshold && !budget.warnings.includes(evaluation.message)) {
    budget.warnings.push(evaluation.message);
  }
  if (budget.by_stage[stage].used > budget.by_stage[stage].limit) {
    const message = `${stage} 阶段 Token 已超支：${budget.by_stage[stage].used}/${budget.by_stage[stage].limit}`;
    if (!budget.warnings.includes(message)) budget.warnings.push(message);
  }
  return evaluation;
}

export function canStartNewNode(budget) {
  const evaluation = evaluateBudget(budget);
  return {
    allowed: !evaluation.blocked,
    reason: evaluation.blocked ? evaluation.message : 'ok',
    budget: evaluation,
  };
}

export function contextLimitForBudget(budget, limits = {}) {
  const normal = limits.search_hits ?? limits.normal ?? 5;
  const shrink = limits.shrink_hits ?? limits.shrink ?? 3;
  const evaluation = evaluateBudget(budget);
  return {
    limit: evaluation.status === 'critical' || evaluation.status === 'exhausted' ? shrink : normal,
    shrunk: evaluation.status === 'critical' || evaluation.status === 'exhausted',
    status: evaluation.status,
    pct: evaluation.pct,
    blocked: evaluation.blocked,
  };
}

export function budgetSummary(budget) {
  if (!budget) return null;
  const evaluation = evaluateBudget(budget);
  return {
    total: budget.total,
    used_total: budget.used_total,
    remaining: Math.max(0, budget.total - budget.used_total),
    pct: evaluation.pct,
    status: evaluation.status,
    blocked: evaluation.blocked,
    warnings: budget.warnings.length,
    by_stage: Object.fromEntries(
      Object.entries(budget.by_stage).map(([stage, value]) => [
        stage,
        { ...value, pct: value.limit > 0 ? Number(((value.used / value.limit) * 100).toFixed(2)) : 0 },
      ]),
    ),
  };
}

export const BUDGET_THRESHOLDS = THRESHOLDS;