# Qoder 适配说明（M0）

- 日期：2026-11-23
- 适用：Qoder Desktop 原生智能体团队 + Skill `codeforge-team`
- 事实：Qoder 原生团队上限是 **1 位负责人 + 1–4 位成员**；当前团队是沈砺 + 顾砚、程启、卫衡、颜作，35 位专家仍在 Skill 中。

## 1. 一句话结论

Qoder 侧是 **Runtime-lite**：能执行任务卡、角色 Spec、波次、门禁和证据规则；不能假装自己有 Orchestrator、Scheduler、Worktree、Sandbox、自动 Checkpoint 或 40 并发。

## 2. 能做什么

| 能力 | Qoder 落地方式 | M0 状态 |
|---|---|---|
| Agent Spec | 5 份试点 Spec 放在 `specs/agents/`，M1 同步进 Skill references | 已起草 |
| 任务卡 v2 | 每次开工先填 `specs/task-card-v2.schema.json` 对应字段 | 已冻结 schema |
| 任务图 | 用 `specs/examples/task-graph.example.json` 做手工编排模板 | 已给示例 |
| 状态 | 用 `specs/state.schema.json` 手工写状态文件，阶段结束打检查点 | 已冻结 schema |
| 权限矩阵 | 按 `specs/permission-matrix.csv` 约束工具使用；高危必须问人 | 已生成 40 行 |
| 五波分布 | 按 W0–W4 逐波升级，不一次全开 | 已有台账 |
| 门禁 | PLAN / BUILD / TEST / SECURITY / DELIVER 五道检查 | 已有 G0–G5 |
| 证据链 | 交付包必须带命令输出、日志、报告、截图或链接 | 已写入协议 |

## 3. 不能做什么

| 不能做 | 原因 | 替代做法 |
|---|---|---|
| 40 个原生 Agent 同时在线 | Qoder 团队上限 1+4 | 5 个指挥节点 + 35 个 Skill 角色包 |
| 自动调度器 | 无 Ready/Wait/Blocked 队列 | 沈砺按任务图手工派活 |
| 自动工作树 | 无 worktree 管理器 | 用分支/目录约定 + 人工合并 |
| 自动沙箱 | 无进程/网络隔离层 | 最小权限 + 高危人工审批 |
| 自动 Checkpoint | 无持久化运行时 | 阶段结束写状态文件 |
| 自动模型 fallback | 模型选择由宿主控制 | 按角色 Spec 手动/规则选模型 |
| 自动 Agent 评分 | 无统一指标采集 | 先用任务卡和证据表人工统计 |

## 4. 在 Qoder 里的执行流程

1. **受理**：把用户需求填成任务卡 v2；六维评分定档，写明 in/out、验收、权限、证据。
2. **编队**：沈砺只派给四位组长；组长调用 Skill 中的专家，或明确标注“角色扮演：某专家”。
3. **开工广播**：一行说明档位、参与角色、并发上限、门禁；不阻塞等待确认。
4. **执行**：每个阶段结束更新状态文件；跨组依赖经沈砺中转。
5. **门禁**：按 PLAN → BUILD → TEST → SECURITY → DELIVER 逐道检查；高危未清零不放行。
6. **交付**：交付包带变更清单、测试/安全报告、上线与回滚说明、遗留风险。
7. **复盘**：把失败案例写入项目记忆；M0 阶段先写 Markdown，M2 再接存储。

## 5. 5 个原生节点与 35 个专家的关系

| 层级 | 谁 | 怎么用 |
|---|---|---|
| 负责人 | 沈砺 | 受理、定档、派组长、收交付、批高风险 |
| 组长 | 顾砚、程启、卫衡、颜作 | 拆任务、调专家、组级验收 |
| 专家 | 35 位 | 在 Skill 中按角色包执行；输出必须带角色标识与证据 |

规则：

- 不把 35 位专家说成“原生团队成员”。
- 不把“角色扮演”说成“独立 Agent 已启动”。
- 组长可以并行处理多个专家组，但 Qoder 侧并发仍受宿主和模型配额限制。
- 需要真正隔离/调度/恢复时，明确说明当前是 Runtime-lite，转入通用 Runtime 或其他宿主。

## 6. M1 要补的适配动作

1. 把 `specs/` 同步到 `adapters/qoder/skills/codeforge-team/references/specs/`。
2. 在 `SKILL.md` 增加“开工先读任务卡 + 角色 Spec”的硬规则。
3. 在团队协作指令中加入五波分布、G0–G5 门禁和并发上限。
4. 用 W0/W1 的 10 个角色跑 5 个试点任务，记录原生/角色扮演/证据情况。
5. 把试点结果回填 `specs/metrics-baseline.csv`，不估算缺失值。