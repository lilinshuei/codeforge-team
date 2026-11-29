import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SPECS = path.join(ROOT, 'specs');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const routingV1 = readJson(path.join(SPECS, 'model-routing.v1.json'));
const concurrencyV1 = readJson(path.join(SPECS, 'concurrency-policy.v1.json'));

const routingV2 = {
  ...routingV1,
  schema: 'codeforge.model-routing/v2',
  version: '2.0.0',
  milestone: 'M3',
  generated_at: new Date().toISOString(),
  source: 'specs/model-routing.v1.json',
  dynamic: {
    health_failure_threshold: 2,
    cooldown_checks: 2,
    max_attempts: 3,
    fallback_requires_reason: true,
    no_silent_downgrade: true,
    critical_requires_approval: true,
    rank: {
      fast: 1,
      multimodal: 2,
      coding: 3,
      'high-accuracy': 4,
      reasoning: 5,
    },
    never_downgrade_roles: routingV1.no_downgrade_roles,
    rules: [
      'primary 健康时只走 primary，不预切换',
      '连续失败达到 health_failure_threshold 后，primary 标记 unavailable',
      '非关键角色可以走 fallback，但必须写 fallback 原因',
      '关键角色走低档 fallback 时 requires_approval=true，不得静默降档',
      '全部候选不可用时 blocked=true，不伪造成功',
      '动态路由只改变模型选择，不改变角色、权限或门禁',
    ],
  },
};

const concurrencyV2 = {
  ...concurrencyV1,
  schema: 'codeforge.concurrency-policy/v2',
  version: '2.0.0',
  milestone: 'M3',
  description:
    'M3 的认证并发 / soft / hard 三层策略。认证 8 来自本地调度压测画像；12 是配置硬上限，不是调度目标，也不是 2.0/3.0 承诺。',
  layers: { certified: 8, soft: 8, hard: 12 },
  by_tier: {
    lite: { certified: 2, soft: 2, hard: 3 },
    standard: { certified: 8, soft: 8, hard: 12 },
    full: { certified: 8, soft: 8, hard: 12 },
  },
  by_stage: {
    plan: { soft: 8, hard: 12 },
    build: { soft: 8, hard: 12 },
    gate: { soft: 6, hard: 8 },
    review: { soft: 4, hard: 8 },
    deliver: { soft: 4, hard: 8 },
  },
  rules: [
    'effective_soft = min(graph.policy.max_concurrency, policy.by_tier[tier].soft, policy.by_stage[stage].soft)',
    'effective_hard = min(graph.policy.hard_limit ?? policy.by_tier[tier].hard, policy.by_tier[tier].hard, policy.layers.hard)',
    'soft 不得超过 hard；任务卡与任务图的 hard 仍封顶 8',
    '运行中节点数达到 effective_soft 时不再派发新节点',
    'hard 12 只用于拒绝越界配置，不是调度目标',
    '把 soft 提升到 certified 以上属于实验，必须打标、记录并回退',
  ],
  evidence_required_for_promotion: [
    '本地调度压测画像（轮次、峰值并发、拒绝次数、失败率）',
    '进程 CPU 与 RSS 采样',
    '队列等待 P95 与节点完成 P95',
    '真实 LLM / API 速率限制与重试次数',
    '人工介入次数与回滚次数',
  ],
  notes: [
    'M3 认证 8 是本地调度器证据，不等于真实 LLM 多 Agent 负载。',
    'hard 12 是配置上限；任务卡与任务图仍封顶 8。',
    '40 人全量不等于 40 并发；组织规模与执行并发是两件事。',
    'API 配额、真实 Token 与生产 P95 仍未测量，G3-R 不宣称通过。',
  ],
};

writeJson(path.join(SPECS, 'model-routing.v2.json'), routingV2);
writeJson(path.join(SPECS, 'concurrency-policy.v2.json'), concurrencyV2);

console.log(
  JSON.stringify(
    {
      ok: true,
      routing: 'specs/model-routing.v2.json',
      routes: Object.keys(routingV2.role_routes).length,
      concurrency: concurrencyV2.layers,
    },
    null,
    2,
  ),
);