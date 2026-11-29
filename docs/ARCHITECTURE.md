# 架构说明

CodeForge 3.0 把「团队」拆成四层：**组织协议**、**Skill 镜像**、**规格与策略**、**本地运行时工具**。协议定义谁负责什么、怎么交接、什么算完成；其余层只负责把同一套定义变成可加载、可校验、可运行的东西。

```text
             ┌──────────────────────────────────────────┐
             │              组织协议（稳定）              │
             │  指挥链 · 六阶段 · 任务卡 · 交付包 · 门禁   │
             └──────────────────────────────────────────┘
                                │
        ┌───────────────┬───────┴───────┬───────────────┐
        │               │               │               │
   原生子 Agent      Skill 驱动      角色扮演       宿主适配层
   （保真最高）      （保真中）      （最通用）      （可替换）
                                │
             ┌──────────────────┴──────────────────┐
             │ M1/M4 规格 · 策略 · Schema · 上下文索引 │
             └──────────────────┬──────────────────┘
                                │
             ┌──────────────────┴──────────────────┐
             │ 本地运行时：调度、门禁、证据、上下文引擎 │
             └─────────────────────────────────────┘
```

## 1. 三层汇报，不是扁平 40 人

40 个角色都直接向主代理汇报，会撑爆主上下文，也很难判断谁该等谁。三层结构解决三个问题：

1. **上下文隔离**：组长只汇总本组，主理人只收组级交付包。
2. **契约稳定**：跨组依赖必须经主理人中转，避免两个组私下改接口。
3. **责任可追溯**：每张任务卡都有 `from` / `to` / `acceptance`，问题能定位到阶段和角色。

硬规则见 [`protocol/ORCHESTRATION.md`](../protocol/ORCHESTRATION.md) 和 Skill 镜像 [`references/protocol/ORCHESTRATION.md`](../references/protocol/ORCHESTRATION.md)。

## 2. 六阶段与判档

| 阶段 | 解决的问题 | 失败模式 |
|---|---|---|
| 受理分级 | 目标是否可观察、范围是否有边界 | 需求含糊就开工，越做越大 |
| 立项方案 | 每条需求是否有验收口径 | 做完了才发现不是用户要的 |
| 架构实现 | 是否有真实可启动的入口 | 只有片段代码，没有可运行系统 |
| 质量门禁 | 正确性、安全性、性能是否有证据 | 自己说「没问题」 |
| 体验交付 | 用户是否能操作、文档是否能照做 | 功能能跑，但没人会用 |
| 终验复盘 | 验收清单是否逐项有结论 | 遗留风险无人认领 |

六维各 0~3 分，总分 0~18：0~5 精简、6~11 标准、12~18 全量。执行中出现「≥3 组有交付物 / 任务卡 ≥9 / 生产或安全要求」自动升档并广播。

**全量档是「40 人进计划」，不是 40 个并发。** 并发上限始终由宿主决定。

## 3. 证据链

交付包固定包含任务 ID、负责人、状态、产物路径、证据清单、逐条验收结果、遗留风险和下一棒建议。

「带证据」防三种失败：把一次成功当成稳定、把局部通过当成整体通过、把「我检查了」当成检查结果。

## 4. 3.0 技术骨架

### M1：Registry、Task Graph 与编排

- `specs/agent-registry.v1.json`：角色与汇报关系。
- `specs/task-graph.schema.json`：任务依赖图。
- `tools/orchestrator.mjs`：plan / validate / status / start / complete / resume。
- `tools/scheduler.mjs`：Ready / Wait / Blocked 与 soft/hard 并发。

### M2：工作区、权限与记忆

- 目录级 worktree、sandbox 策略、permission gate、只读 memory、checkpoint、context index v0、token budget、结构化 handoff。

### M3：质量、自愈与效率

- 动态模型路由与 fallback、五类质量门禁、自动修复实验、Evaluator、任务去重、ROI 台账和检索式上下文效率试点。

### M4：宿主契约与发布证据

- host request/response schema、context pack、organization memory、release evidence、registry runtime、tool schemas。
- M4 规格独立版本化，不覆盖 M1。

### 3.0 上下文引擎

`tools/context-engine.mjs` 组装 Context Pack：来源 SHA-256、敏感度、TTL、可见度、必读文件和预算。必读缺失、哈希不符、敏感文件未授权或超预算时 fail-closed。成本账本把字节估算与真实 usage 分开，宿主指标未知时保持 `unavailable` / `null`。

### 4.0 编排候选

`decision-gateway.mjs`、`security-router.mjs`、`workspace-leases.mjs`、`merge-queue.mjs`、`role-lifecycle.mjs`、`dynamic-cells.mjs` 提供决策账本、安全路由、文件租约、中立合并、角色生命周期和动态工作单元。它们只规划与审计，不自动启动 40 个进程。

## 5. 双目录镜像

仓库同时保留运行时根目录和 Skill 镜像：

| 运行时根 | Skill 镜像 |
|---|---|
| `team.json` | `references/team.json` |
| `agents/` | `references/agents/` |
| `protocol/` | `references/protocol/` |
| `ONBOARDING.md` | `references/ONBOARDING.md` |

内容必须一致，CI 会做哈希比较。`specs/` 与 `references/specs/`、`specs/m4/` 与 `references/m4/` 是不同用途的规格集，不要求完全相同的文件列表。

## 6. 运行模式

| 能力 | A 原生 | B Skill | C 角色扮演 |
|---|---|---|---|
| 角色提示词 | 完整 | 完整 | 完整 |
| 独立上下文 | 有 | 部分 | 无 |
| 真并行 | 有 | 视宿主 | 无 |
| 三层汇报 | 原生/代转 | 代转 | 显式切换 |
| 工具权限隔离 | 平台级 | 提示词级 | 提示词级 |
| 证据链与门禁 | 完整 | 完整 | 完整 |

能用 A 不用 B，能用 B 不用 C；但交付契约和验收门禁必须一致。

## 7. 边界与非目标

- `runtime_ready=0`：本地工具是技术骨架，不是生产编排器。
- 试点证据是合成或本地生成，不是真实 LLM 多 Agent 业务交付。
- 沙箱是策略白名单，不是 OS 隔离。
- 动态路由使用本地健康数据，不是供应商 API 健康证明。
- 不替代人工验收；高危动作必须由人确认。
- 不保证 40 个角色同时在线；保证的是「有任务卡、有交付物或有理由」。
