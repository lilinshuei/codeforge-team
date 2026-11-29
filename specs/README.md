# CodeForge 2.0 规格与编排包（M0 + M1 + M2 + M3 + M4）

- 阶段：M0 基线与规格；M1 编排骨架；M2 调度与隔离技术骨架；M3 门禁、自愈、效率与治理技术骨架；M4 已完成 40/40 Agent Spec
- 日期：2026-11-24
- 状态：M0 规格已冻结为 v1.0.0 基线；M1、M2、M3 技术校验通过；M4 Spec 校验 707/0；真实运行时与业务验收未宣称

## 文件

| 文件 | 阶段 | 用途 |
|---|---|---|
| `agent-spec.schema.json` | M0 | Agent Specification v2：身份、模型、工具、权限、工作区、记忆、预算、门禁、输出 |
| `agent-registry.schema.json` | M0 | Registry v1：运行时角色目录、健康、任务、并发许可 |
| `task-card-v2.schema.json` | M0 | 任务卡 v2：目标、范围、六维评分、路由、权限、证据、审批 |
| `task-graph.schema.json` | M0 | 任务图 v2：依赖、并行、重试、回滚、超时、审批 |
| `state.schema.json` | M0 | 状态 v2：节点状态、检查点、决策、产物、预算、恢复 |
| `permission-matrix.json` / `.csv` | M0 | 40 角色 allow / deny / requires_approval 基线 |
| `agent-registry.v0.json` | M0 | 40 人 Registry 投影；M0 只有 5 份 draft Spec |
| `baseline-v1.json` | M0 | v1.0.0 冻结基线：已知事实、能力缺口、未采集指标 |
| `metrics-dictionary.md` | M0 | 指标定义、公式、来源、主责 |
| `metrics-baseline.csv` | M0 | 指标基线台账，可直接用 Excel 打开 |
| `qoder-adapter.md` | M0 | Qoder 1+4 + 35 Skill 的 Runtime-lite 说明 |
| `../M0-EXECUTION-REPORT.md` | M0 | M0 十项任务、校验结果、G0 结论与 M1 入口 |
| `agents/*.spec.json` | M0 + M1 | 10 份 draft Spec：W0 5 名负责人 + W1 5 名专家；保持冻结，不新增文件 |
| `agent-registry.v1.json` | M1 | 40 人 Registry v1：10 draft / 30 pending / 0 runtime-ready；历史快照 |
| `m4/agent-spec.v2.schema.json` | M4 | M0 Agent Spec schema 的兼容副本，仅增加 `$schema` 属性；M0 原 schema 不变 |
| `m4/agent-registry.v2.schema.json` | M4 | Registry v2 schema |
| `m4/agents/*.spec.json` | M4 | 30 份新增 draft Spec；与 M1 的 10 份合计 40/40 |
| `m4/spec-manifest.json` | M4 | M4 Spec、Registry v2、路由 v3 的输入与输出哈希清单 |
| `agent-registry.v2.json` | M4 | 40 draft / 0 pending / 0 active / 0 runtime-ready |
| `model-routing.v3.json` | M4 | 40 角色主模型与 fallback；沿用 v2 动态路由规则 |
| `../M4-SPEC-VALIDATION.json` | M4 | 707 项 M4 Spec 独立校验结果 |
| `model-routing.v1.json` | M1 | 40 角色静态模型路由；tier 只追加兜底，不自动降档 |
| `concurrency-policy.v1.json` | M2 | 认证并发 6 / soft 6 / hard 8；按档位与阶段封顶，hard 不是调度目标 |
| `sandbox-policy.v1.json` | M2 | 命令/参数/环境变量白名单、超时、审计；明确不宣称 OS 隔离 |
| `handoff.schema.json` | M2 | 结构化交接：结论 / 证据 / 变更 / 风险 / 下一步 |
| `memory-entry.schema.json` | M2 | 只读记忆：来源、置信度、合成标记、脱敏、作用域 |
| `context-index.v0.json` | M2 | 412 个文件的路径/标题/摘要/词项索引，含来源 |
| `examples/*.json` | M0 | 任务卡、任务图、状态的可运行示例 |
| `../M1-EXECUTION-REPORT.md` | M1 | M1 交付、G1 裁决、试点结果与 M2 入口 |
| `../M1-VALIDATION.json` | M1 | 1146 项 M1 校验结果 |
| `../pilots/report.json` | M1 | 5 个流水线试点，85/85 检查，4/4 负向检查 |
| `../M2-EXECUTION-REPORT.md` | M2 | M2 交付、G2 裁决、3 个试点与边界 |
| `../M2-VALIDATION.json` | M2 | 307 项 M2 独立校验结果 |
| `../pilots/report-m2.json` | M2 | 3 个 M2 运行时试点，78/78 检查，10/10 负向检查 |
| `model-routing.v2.json` | M3 | 40 角色动态路由：健康阈值、fallback 链、关键角色低档审批 |
| `concurrency-policy.v2.json` | M3 | 认证 8 / soft 8 / hard 12（仅配置）；任务卡与任务图 hard 仍封顶 8 |
| `sandbox-policy.v2.json` | M3 | 策略级白名单与审计；明确不是 OS 级文件/网络隔离 |
| `quality-gate-policy.v1.json` | M3 | plan / build / test / security / deliver 五类门禁与失败动作 |
| `auto-repair-policy.v1.json` | M3 | 10 类运行时故障、修复策略、升级人工条件 |
| `dedupe-policy.v1.json` | M3 | 加权相似度、merge 0.85 / split 0.65、证据保留 |
| `roi-policy.v1.json` | M3 | ROI 必填字段、keep/review/reject 判定、最少 20 条 |
| `evaluator-policy.v1.json` | M3 | 五维权重、75 分及格、无样本角色保持 null |
| `efficiency-profile.v1.json` | M3 | 全量读取基线、阶段预算、强制关键文件、40% 阈值 |
| `context-index.v1.json` | M3 | 上下文索引 v1；排除状态、试点与生成的校验/执行报告 |
| `../M3-EXECUTION-REPORT.md` | M3 | M3 交付、G3 裁决、3 个试点 + 修复实验 + 边界 |
| `../M3-VALIDATION.json` | M3 | M3 独立校验结果 |
| `../pilots/report-m3.json` | M3 | M3 试点报告：门禁、自愈、路由、去重、效率、ROI、压力画像 |

## M0 完成口径

- schema 可被 JSON 解析，字段与 `team.json` 对齐。
- 5 份 W0 试点 Spec 的 `id/group/reports_to` 与 `team.json` 一致。
- 权限矩阵覆盖 40/40，高危权限不允许直接出现在 `allow`。
- Registry 覆盖 40/40，`spec_status` 与文件存在性一致。
- 任务图示例无环，节点 owner 都是现有角色。
- 状态示例可恢复到 `next_nodes`。
- 基线只写事实与缺口；没有原始数据的指标标 `unmeasured`。

## M1 完成口径

- 10 份 draft Spec 与权限矩阵、Registry、静态路由一致。
- Registry v1 覆盖 40/40，0 漂移；`runtime_ready=0` 是事实。
- 任务卡能生成任务图；档位人数、并发上限、权限重叠、高危直放、环依赖都能被拒绝。
- Orchestrator 支持 `plan / validate / status / start / complete / fail / resume`。
- 阶段完成写检查点；running 孤儿节点可被 `resume --force` 标记 blocked。
- JSONL 事件流可统计 plan/start/complete/resume、失败与时长。
- 5 个流水线试点全部通过；证据文件明确标注 `synthetic: true`。
- 仓库 Qoder 适配包有只读规格镜像；不改变 1+4 原生团队事实。

## M2 完成口径

- 任务卡/状态/任务图的 `token_budget`、`handoff`、`soft/hard` 增量向后兼容，旧卡仍可解析。
- Scheduler 能按依赖派发，`soft=6 / hard=8` 在本地实际观测到 6，第 7 个节点被拒绝。
- 权限矩阵进入运行时：allow / deny / requires_approval 都写审计；高危不直放。
- Sandbox v1 拦截禁用命令、路径逃逸、`node -e`、宿主环境变量泄露和超时。
- Worktree 是目录级隔离 + 基线哈希 + diff + 合并冲突门；不是 git worktree。
- Memory v1 为 20 条只读合成记忆，检索 20/20，密钥样式内容会被拒绝或脱敏。
- Checkpoint v1 能记录 handoff 与产物哈希；模拟强杀后可生成恢复计划并继续。
- 上下文索引 v0 覆盖 412 个文件，查询带来源，试点任务不整仓塞入。
- Token 预算按 70/85/100 报警，耗尽时阻止新节点；真实 token 计量未接。
- 3 个 M2 试点：23 节点、23 检查点、23 handoff、0 失败事件。
- 独立校验 307 项 0 失败；M0 500、M1 1146、仓库 1010 项均无回归。

## M3 完成口径

- 动态路由：40 角色均有 primary + fallback；健康失败达到 2 次才降级；关键角色低档 fallback 需审批；全部不可用则 blocked。
- 五类门禁：plan / build / test / security / deliver 可独立执行并写证据；security 与 deliver 不自动放行，security 永不自动修复。
- 自动修复：10 类故障全部注入、检测并修复；策略覆盖 10/10；修复不授予新权限、不绕过审批。
- 并发：本地认证值 8 / soft 8 / hard 12；任务卡与任务图仍封顶 8；第 9 个节点被拒绝；hard 12 未实际运行。
- 预算：70 / 85 / 100 三档可执行；85 时检索命中缩到 3；100 时阻止新节点。
- 去重：303/304 相似度 0.9571 合并，301/302 相似度 0.0907 保持独立；合并后预算取 max 不求和，权限取交集，证据全保留。
- 上下文效率：3 个试点任务的节省率均超过 40% 阈值，关键文件漏检 0；实际值随索引重建而变化，以报告为准。
- ROI：26 条节点级记录，全部 synthetic、全部 keep；estimated 来自 M2 阶段基线，actual 来自 M3 节点状态，actual < estimated 才允许 keep。
- Evaluator v1：3 个试点任务可复算并全部通过；40 角色中 16 个有样本、24 个保持 `null`；退化负控为 37.2 分 / D，证明评分不是恒为满分。
- 独立校验 1672 项 0 失败；M0 500、M1 1146、M2 307 与仓库 1018 项均无回归。

## M4 完成口径

- M1 的 10 份 Spec、Registry v1、路由 v2 与 Qoder 27 文件镜像保持历史快照；M4 新产物采用独立版本，不覆盖冻结区。
- Registry v2 覆盖 40/40：40 draft、0 pending、0 active、`runtime_ready=0`；路由 v3 与 40 份 Spec 一致。
- 权限矩阵与台账 40/40 对齐，allow/deny/requires_approval 互斥，高危权限 0 直放。
- M4 schema 40/40 通过；30 份生成 Spec 哈希与 manifest 一致；独立校验 707 项、0 失败。
- 40/40 draft Spec 不等于 40 个原生 Agent 或 40 个运行时可用角色；Qoder 仍是原生 1+4，专家在 Skill 内。
- 重新生成或校验 M4 时，会改变生成时间和校验文件哈希；需同步签字材料及交接 JSON 中的证据哈希。

## 生成、试点与校验

```bash
node tools/build-m0.mjs      # 权限矩阵、Registry v0、W0 5 份 Spec
node tools/build-m1.mjs      # W1 5 份 Spec、Registry v1、静态路由
node tools/build-m4-specs.mjs # 30 份 M4 Spec、Registry v2、路由 v3、manifest
node tools/validate-m4-specs.mjs
node tools/check-registry.mjs
node tools/run-pilot.mjs
node tools/run-m2-pilot.mjs
node tools/run-m3-pilot.mjs
node tools/validate-m0.mjs
node tools/validate-m1.mjs
node tools/validate-m2.mjs
node tools/validate-m3.mjs
node tools/sync-specs.mjs
node tools/validate.mjs
```

`build-m0.mjs` 会重写权限矩阵、Registry v0 和 W0 5 份 Spec；`build-m1.mjs` 会重写 W1 5 份 Spec、Registry v1 和路由。`run-pilot.mjs` 会重建 `state/pilots/` 与 `pilots/evidence/`；`run-m2-pilot.mjs` 会重建 `state/m2/`、`state/checkpoints/CF-2026-20x/` 与 `pilots/m2/evidence/`；`run-m3-pilot.mjs` 会重建 `state/m3/`、`state/checkpoints/CF-2026-30x|390/` 与 `pilots/m3/`。三者都不会删除任务卡、Spec 或 Registry。

## 边界

- M3 没有真实 LLM 多 Agent 执行；节点完成、产物、token、ROI、模型健康与压力画像都是本地合成证据。
- M3 没有 OS 级文件系统/网络隔离；沙箱是策略级白名单与审计。
- 仓库不是 git 仓库；工作区是目录隔离，不是 git worktree。
- 8 并发是本地调度器画像，不是 LLM/API 速率限制证据；hard 12 未实际运行，G3-R 未宣称通过。
- 自动修复基于 10 类注入故障，不代表生产事故全覆盖；security 与 deliver 仍由人工/门禁阻断。
- Token、成本、延迟、返工率、业务质量仍未接真实计量，基线保持冻结，不把新数字混进 v1.0.0。
- `runtime_ready=0`；Registry 健康仍是 `unknown`，没有心跳、任务绑定和并发许可。
- M4 已完成规格层 40/40；真实 LLM 接入、40/40 满编运行、沙箱加固与渗透、组织级记忆和 Dashboard 仍待完成。