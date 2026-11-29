# CodeForge 2.0 指标字典 v1

- 版本：v1.0.0
- 冻结日期：2026-11-23
- 基线文件：[`baseline-v1.json`](./baseline-v1.json)
- 原则：**能采集才写指标；没有原始证据的值一律标 `unmeasured`，不估算、不把规划值当结果。**

## 1. 任务指标

| ID | 指标 | 单位 | 定义 | 公式 / 采集点 | 来源 | 主责 | 基线 |
|---|---|---|---|---|---|---|---|
| `task.cycle_time_minutes` | 任务周期 | 分钟 | 从任务卡创建到交付门禁通过 | `deliver_gate_at - task_card.created_at` | 任务卡 + 状态文件 + 门禁记录 | 齐程 | unmeasured |
| `task.lead_time_minutes` | 任务前置时间 | 分钟 | 从受理到首次可运行构建 | `first_build_at - task_card.created_at` | 构建日志 + 状态文件 | 程启 | unmeasured |
| `task.intake_to_plan_minutes` | 受理到计划 | 分钟 | 需求确认到 PLAN Gate 通过 | `plan_gate_at - intake_at` | 任务卡 + 门禁记录 | 闻需 | unmeasured |
| `task.plan_to_build_minutes` | 计划到构建 | 分钟 | PLAN Gate 到首个 BUILD Gate | `first_build_gate_at - plan_gate_at` | 门禁记录 | 程启 | unmeasured |
| `task.build_to_gate_minutes` | 构建到质量门禁 | 分钟 | 构建完成到 TEST/SECURITY Gate | `security_gate_at - first_build_at` | 构建日志 + 门禁记录 | 卫衡 | unmeasured |
| `task.gate_to_deliver_minutes` | 门禁到交付 | 分钟 | 质量门禁通过到 DELIVER Gate | `deliver_gate_at - security_gate_at` | 门禁记录 | 颜作 | unmeasured |

## 2. 质量指标

| ID | 指标 | 单位 | 定义 | 公式 / 采集点 | 来源 | 主责 | 基线 |
|---|---|---|---|---|---|---|---|
| `quality.first_pass_rate` | 一次通过率 | % | 首次门禁即通过的任务占比 | `首次通过任务数 / 总任务数 × 100` | 门禁记录 | 守关 | unmeasured |
| `quality.rework_rate` | 返工率 | % | 进入返工/回退的任务占比 | `返工任务数 / 总任务数 × 100` | 状态文件 + 门禁记录 | 卫衡 | unmeasured |
| `quality.defect_escape_rate` | 缺陷逃逸率 | % | 交付后发现的缺陷占比 | `交付后缺陷数 / (交付前 + 交付后缺陷数) × 100` | 缺陷记录 | 验真 | unmeasured |
| `quality.test_pass_rate` | 测试通过率 | % | 自动化测试通过用例占比 | `通过用例 / 执行用例 × 100` | 测试报告 | 机验 | unmeasured |
| `quality.gate_block_rate` | 门禁阻断率 | % | 被门禁阻断的构建占比 | `阻断次数 / 门禁检查次数 × 100` | 门禁记录 | 守关 | unmeasured |
| `quality.mttr_minutes` | 平均恢复时间 | 分钟 | 从失败到恢复的平均时间 | `Σ(恢复时间) / 恢复次数` | 状态文件 + 日志 | 布阵 | unmeasured |

## 3. Agent 指标

| ID | 指标 | 单位 | 定义 | 公式 / 采集点 | 来源 | 主责 | 基线 |
|---|---|---|---|---|---|---|---|
| `agent.task_completion_rate` | 任务完成率 | % | 分配后完成并通过验收的占比 | `验收通过任务数 / 分配任务数 × 100` | 任务卡 + 验收记录 | 沈砺 | unmeasured |
| `agent.self_reported_vs_verified` | 自报与验收差 | % | 自报完成但证据不足的比例 | `证据不足的“完成” / 自报完成 × 100` | 交付包 + 证据审计 | 卫衡 | unmeasured |
| `agent.tool_error_rate` | 工具错误率 | % | 工具调用失败占比 | `失败调用 / 总调用 × 100` | 工具日志 | 连城 | unmeasured |
| `agent.permission_denied_count` | 越权拒绝次数 | 次 | 被权限系统拒绝的调用次数 | `权限拒绝事件计数` | 权限日志 | 卫衡 | unmeasured |
| `agent.retry_count` | 重试次数 | 次 | 节点/任务重试总次数 | `Σ attempts - 成功节点数` | 状态文件 | 承重 | unmeasured |
| `agent.token_cost_usd` | Token 成本 | USD | 单任务/单 Agent 的模型费用 | `Σ(input_tokens × 单价 + output_tokens × 单价)` | 宿主 usage 日志 | 谋商 | unmeasured |
| `agent.active_minutes` | 活跃时长 | 分钟 | Agent 实际执行时长 | `Σ(node.ended_at - node.started_at)` | 状态文件 | 齐程 | unmeasured |

## 4. 运行时指标

| ID | 指标 | 单位 | 定义 | 公式 / 采集点 | 来源 | 主责 | 基线 |
|---|---|---|---|---|---|---|---|
| `runtime.active_agents` | 活跃 Agent | 个 | 当前 running 的 Agent 数 | `count(status=running)` | 调度器 | 程启 | unmeasured |
| `runtime.queued_agents` | 排队 Agent | 个 | Ready 但未获得槽位的 Agent 数 | `count(status=ready)` | 调度器 | 程启 | unmeasured |
| `runtime.blocked_agents` | 阻塞 Agent | 个 | 因依赖/审批/错误阻塞的 Agent 数 | `count(status=blocked)` | 调度器 | 程启 | unmeasured |
| `runtime.concurrency_used` | 实际并发 | 个 | 当前占用执行槽位的 Agent 数 | `active_agents` | 调度器 | 程启 | unmeasured |
| `runtime.cpu_pct` | CPU 使用率 | % | 运行时进程/容器 CPU 占比 | OS/容器采样 | 监控 | 布阵 | unmeasured |
| `runtime.ram_mb` | 内存使用 | MB | 运行时进程/容器常驻内存 | OS/容器采样 | 监控 | 布阵 | unmeasured |
| `runtime.gpu_pct` | GPU 使用率 | % | GPU 利用率（如启用本地模型） | GPU 采样 | 监控 | 布阵 | unmeasured |
| `runtime.api_concurrency_used` | API 并发占用 | 个 | 当前占用的模型 API 并发 | `Σ provider_inflight` | 模型网关 | 连城 | unmeasured |
| `runtime.worktree_disk_mb` | 工作树磁盘 | MB | 所有 worktree 占用磁盘 | `Σ du(worktree)` | 文件系统 | 布阵 | unmeasured |
| `runtime.checkpoint_count` | 检查点数 | 个 | 当前任务可用检查点数量 | `count(checkpoints)` | 状态文件 | 承重 | unmeasured |
| `runtime.recovery_time_seconds` | 恢复时间 | 秒 | 从崩溃到恢复执行的耗时 | `resume_at - crash_at` | 状态文件 + 日志 | 承重 | unmeasured |

## 5. 组织指标

| ID | 指标 | 单位 | 定义 | 公式 / 采集点 | 来源 | 主责 | 基线 |
|---|---|---|---|---|---|---|---|
| `org.spec_coverage` | Spec 覆盖率 | % | 已有 v2 Spec 的角色占比 | `spec_draft_or_active / 40 × 100` | Registry | 承重 | 12.5%（5/40） |
| `org.registry_drift_count` | Registry 漂移 | 处 | Registry 与 team.json 不一致的字段数 | CI 对比结果 | CI | 承重 | unmeasured |
| `org.wave_progress` | 波次进度 | 人 | 已完成对应门禁的累计人数 | `Σ wave_completed` | 台账 | 齐程 | 5 人进入 M0（spec-drafted） |
| `org.full_tier_count` | 全量档人数 | 人 | 全量档进入计划的角色数 | `count(tier=full)` | 任务卡 | 沈砺 | 40（计划口径，非并发） |

## 6. 使用规则

1. **先有事件，再有指标。** 没有任务卡、状态文件、门禁记录或日志的指标，不造数。
2. **按任务和角色双维度聚合。** 任务维度看交付效率，角色维度看能力与返工。
3. **成本必须可追溯到模型与调用。** 无法拆分的费用记在任务级，不摊派给个人。
4. **权限拒绝是正向信号。** 越权拒绝次数高不一定代表 Agent 差，可能代表权限边界在起作用。
5. **M1 先采 5 个试点任务。** 没有 5 个完整样本前，不做 Agent 排名。
6. **基线只增不改。** 口径变化时新建 `baseline-v2`，保留 v1 以支持对比。