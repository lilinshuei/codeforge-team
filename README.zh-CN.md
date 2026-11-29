<div align="center">

<img src="assets/banner.svg" alt="CodeForge Team — 40-agent software delivery team" width="100%">

# 代码工坊专家团 · CodeForge 3.0

**一句话需求，交给一支 40 人的软件交付团队。**

从需求到上线，分四组推进：产品规划、工程实现、质量安全、体验交付。3.0 新增 M0–M4 规格、上下文引擎、本地运行时工具和 4.0 编排候选。

[![License](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![Version](https://img.shields.io/badge/version-3.0.0-6f42c1?style=flat-square)](CHANGELOG.md)
[![npm](https://img.shields.io/npm/v/codeforge-team?style=flat-square)](https://www.npmjs.com/package/codeforge-team)
[![Agents](https://img.shields.io/badge/agents-40-6f42c1?style=flat-square)](references/team.json)
[![Skill](https://img.shields.io/badge/format-SKILL.md-0969da?style=flat-square)](SKILL.md)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-1f6feb?style=flat-square)](https://github.com/topics/dsh-plugin)
[![No Dependencies](https://img.shields.io/badge/dependencies-0-lightgrey?style=flat-square)](#仓库结构)
[![Runtime status](https://img.shields.io/badge/runtime_ready-0-lightgrey?style=flat-square)](#运行时状态与边界)

[30 秒上手](#30-秒上手) · [3.0 更新](#30-更新了什么) · [团队名册](#团队名册) · [工作方式](#工作方式) · [兼容性](docs/COMPATIBILITY.zh-CN.md) · [English](README.md) · [简体中文](README.zh-CN.md)

</div>

> **你觉得自己玩 Agent 就可以不要考虑 PC 性能消耗的话，就来试试这个 Agent 团吧！记得叫他们火力全开！**
>
> **If you think playing with Agents means you never have to worry about your PC's performance, try this Agent team — and tell them to go full throttle!**

---

## 为什么需要一支团队

单个 Agent 的老毛病是「什么都自己干」：自己写需求、自己写代码、自己说没问题。上下文一长，它会忘记约束；要交付时，它又会把「跑过一次」当成「验证过」。

CodeForge 换了一个思路：**不换模型，换组织。**

- 需求只进主理人，主理人只派给四位组长，组长再拆给组员——不许越级，不许组与组私下改契约。
- 每个阶段有明确的出门条件，质量门禁不过就不许进交付。
- 交付必须带证据：命令、日志、测试结果、接口返回、截图或文件路径。没有证据的「完成」会被打回。

它不是另一个模型，也不是一套工具。它是一份可移植的**组织协议**。

## 30 秒上手

### 1. 安装

**方式 A：从 GitHub 安装（3.0 推荐）**

```powershell
dsh plugin --profile web add github:lilinshuei/codeforge-team
```

桌面端把 `web` 换成 `desktop`；装完重启 DSH。这条命令安装 `main` 上当前的 3.0 源码。

**方式 B：从 npm registry 安装**

```powershell
dsh plugin --profile web add codeforge-team
```

registry 目前提供的是 **1.0.2**。3.0 还没有发布到 npm，想要新的运行时规格和工具，请用上面的 GitHub 命令。DSH 桌面端的「添加插件」窗口里只填包名，不要粘贴整条命令。

**方式 C：手动复制 Skill**

DeepSeek Harness 会扫描 `skills/<name>/SKILL.md`，不递归。把整个目录放进技能根目录即可。

```bash
git clone https://github.com/lilinshuei/codeforge-team.git
mkdir -p ~/.dsh/skills
cp -r codeforge-team ~/.dsh/skills/
```

Windows PowerShell：

```powershell
git clone https://github.com/lilinshuei/codeforge-team.git
New-Item -ItemType Directory -Force "$HOME\.dsh\skills" | Out-Null
Copy-Item -Recurse -Force .\codeforge-team "$HOME\.dsh\skills\"
```

最终路径应为 `~/.dsh/skills/codeforge-team/SKILL.md`。只想在单个项目里用，就放到 `<项目根>/.dsh/skills/codeforge-team/`。Qoder 用户可以把同一个目录复制到 `~/.qoder-cn/skills/codeforge-team`。

### 2. 自检

新开一个会话，说：

> 用代码工坊专家团做个自检：报编制、档位、下一步。

它应该报出 40 人组织、四个组长、判档逻辑，然后等一个真实任务。

### 3. 开工

```text
用代码工坊专家团，把登录页的报错修一下。                    # 会判成精简档
用代码工坊专家团，给现有后台加一个订单导出，走完整流程。      # 会判成标准档
用代码工坊专家团，全量启用，从 0 做一个会员小程序，四组都要有产出。  # 全量档
```

不需要先选档位。主理人会先判档，广播一行编队，然后直接开工：

```text
【编队】标准档 · 11 人 · 3 波 · 判档 8/18（多模块 + 集成验证）
【波次】plan: 产品组 4 人 → build: 工程组 5 人 → gate: 质量组 2 人
【升级】发现 ≥3 组并行或生产风险会自动升档；要立刻全量说“全量启用”
```

## 3.0 更新了什么

3.0 保留 40 人组织协议，在外面补上技术骨架：

- **M0–M3 运行时源码** — Registry 版本、Task Graph、Orchestrator、Scheduler、权限门禁、沙箱策略、只读记忆、Checkpoint、Token 预算、质量门禁、自动修复实验、Evaluator、去重和 ROI 台账。
- **M4 规格** — 宿主请求/响应契约、Context Pack、组织记忆、发布证据、Registry Runtime 和工具 schema。M1 与 M4 规格分别放在 `references/specs/` 和 `references/m4/`，独立版本化。
- **3.0 上下文引擎** — Context Pack 带来源 SHA-256、敏感度、TTL、可见性和必读文件；必读缺失、哈希过期、未授权或超预算时整体失败。
- **4.0 编排候选** — 决策账本、安全路由、工作区租约、合并队列、角色生命周期和动态工作单元；只做规划与审计，不自动启动 40 个进程。
- **公开源码脱敏** — 不含发布者邮箱、本机绝对路径、运行时 state 或发布归档；Skill 镜像与运行时根目录保持同步。

运行时明确标记 `runtime_ready=0`：它是带合成证据的本地技术骨架，不是生产级多 Agent 编排器。详见[运行时状态与边界](#运行时状态与边界)。

## 团队名册

主理人 1 人，四个组共 35 位专家。

<details>
<summary><b>展开全部 40 个角色</b></summary>

| 角色 ID | 姓名 | 岗位 | 组 |
|---|---|---|---|
| `codeforge-team-lead` | 沈砺 | 项目开发部门主管 | 主理人 |
| `product-planning-lead` | 顾砚 | 产品规划组长 | 产品规划组 |
| `engineering-lead` | 程启 | 工程实现组长 | 工程实现组 |
| `quality-security-lead` | 卫衡 | 质量安全组长 | 质量安全组 |
| `experience-delivery-lead` | 颜作 | 体验交付组长 | 体验交付组 |
| `requirement-analyst` | 闻需 | 需求分析师 | 产品规划组 |
| `product-manager` | 明策 | 产品经理 | 产品规划组 |
| `ux-researcher` | 察言 | 用户研究员 | 产品规划组 |
| `interaction-designer` | 织径 | 交互设计师 | 产品规划组 |
| `visual-designer` | 绘真 | 视觉设计师 | 产品规划组 |
| `market-researcher` | 观澜 | 市场与竞品研究员 | 产品规划组 |
| `product-analyst` | 数衡 | 产品数据分析师 | 产品规划组 |
| `monetization-strategist` | 谋商 | 商业化策划 | 产品规划组 |
| `agile-coach` | 齐程 | 敏捷交付教练 | 产品规划组 |
| `solution-architect` | 承重 | 系统架构师 | 工程实现组 |
| `frontend-engineer` | 纪页 | 前端工程师 | 工程实现组 |
| `backend-engineer` | 镇岳 | 后端工程师 | 工程实现组 |
| `fullstack-prototyper` | 速成 | 全栈原型工程师 | 工程实现组 |
| `database-engineer` | 存真 | 数据库工程师 | 工程实现组 |
| `api-integrator` | 连城 | API 与集成工程师 | 工程实现组 |
| `crossplatform-engineer` | 通端 | 跨端与小程序工程师 | 工程实现组 |
| `website-builder` | 立站 | 网站搭建工程师 | 工程实现组 |
| `devops-engineer` | 布阵 | DevOps 与部署工程师 | 工程实现组 |
| `code-reviewer` | 审微 | 代码审查员 | 质量安全组 |
| `refactoring-engineer` | 砺旧 | 重构与代码修改工程师 | 质量安全组 |
| `qa-engineer` | 验真 | 测试工程师 | 质量安全组 |
| `test-automation-engineer` | 机验 | 自动化测试工程师 | 质量安全组 |
| `security-code-auditor` | 守码 | 安全代码审计师 | 质量安全组 |
| `vulnerability-pentester` | 破阵 | 漏洞排查与渗透测试师 | 质量安全组 |
| `performance-engineer` | 迅流 | 性能优化工程师 | 质量安全组 |
| `accessibility-reviewer` | 通达 | 可访问性与兼容性审查员 | 质量安全组 |
| `release-gatekeeper` | 守关 | 发布质量守门员 | 质量安全组 |
| `ui-implementation-engineer` | 落墨 | UI 视觉实现工程师 | 体验交付组 |
| `creative-motion-engineer` | 流光 | 动效与编码视觉工程师 | 体验交付组 |
| `data-viz-engineer` | 图观 | 数据可视化工程师 | 体验交付组 |
| `technical-writer` | 笔正 | 技术文档工程师 | 体验交付组 |
| `delivery-manager` | 定盘 | 交付与上线经理 | 体验交付组 |
| `seo-growth-engineer` | 扬帆 | SEO 与增长工程师 | 体验交付组 |
| `presentation-designer` | 呈见 | 演示与汇报设计师 | 体验交付组 |
| `customer-success-engineer` | 护行 | 客户成功与支持工程师 | 体验交付组 |

角色姓名是虚构的，只作为稳定的引用标签；每个角色的完整提示词在 [`references/agents/`](references/agents/)。

</details>

## 工作方式

### 六阶段，每阶段有门禁

| 阶段 | 负责人 | 产物 | 出门条件 |
|---|---|---|---|
| 受理分级 | 主理人 | 任务卡 | 目标可观察、范围有边界、风险已分级 |
| 立项方案 | 产品规划组长 | PRD、方案、里程碑、验收清单 | 每条需求都有验收口径 |
| 架构实现 | 工程实现组长 | 架构决策、可运行代码、迁移与部署说明 | 真实入口可启动，关键路径跑通 |
| 质量门禁 | 质量安全组长 | 审查、测试、安全、性能报告与放行结论 | 高危清零或有书面豁免，测试有证据 |
| 体验交付 | 体验交付组长 | UI、动效、文档、上线与演示物料 | 用户可操作，文档能照着做 |
| 终验复盘 | 主理人 | 交付包、证据链、遗留风险 | 验收清单逐项有结论 |

任何阶段都可以打回上一阶段，但必须写清「打回原因 + 需要补什么证据」。

### 三档编队，按任务自动判

六维评分，满分 18：范围、并行工作流、交付物、风险、不确定性、验证成本。

| 总分 | 档位 | 编队 |
|---|---|---|
| 0~5 | 精简档 | 主理人 1 + 组长 1 + 专家 2~4 |
| 6~11 | 标准档 | 主理人 1 + 组长 2~3 + 专家 6~10 |
| 12~18 | 全量档 | 40 人全部进计划，分波次推进 |

判档不是一次性决定：执行中发现 ≥3 个组有真实交付物、任务卡 ≥9 张、或出现生产与安全要求，会自动升一档并广播。用户点名档位时，以用户为准。

**全量档 ≠ 40 个并发线程。** 它是 40 人全部进计划、全部有任务卡，按 `plan → build → gate → deliver` 分波，并发上限仍服从宿主。

### 任务卡与交付包

派活必须填全：目标、输入、约束、交付物、证据、验收、风险、截止。缺一项，接活方退回补齐，不许靠猜开工。

收活必须带：产物路径、证据清单、逐条验收结果、遗留风险、下一棒建议。

## 设计原则

1. **分层汇报，不越级。** 主管只派组长，组长只派组员；跨组依赖经主管中转。
2. **证据优先。** 「跑过一次」不算验证；命令、日志、测试、截图才算。
3. **按需扩编。** 小修不拉 40 人；但升级不需要用户再确认。
4. **契约稳定。** 任务卡与交付包格式跨宿主、跨波次保持一致。
5. **协议可移植。** 组织协议与平台适配器分离，换宿主不改流程。

## 仓库结构

```text
codeforge-team/
├── SKILL.md                    # 技能入口：何时用、怎么判档、怎么调度
├── team.json                   # 运行时唯一事实源
├── ONBOARDING.md               # 30 秒上手与常见误解
├── agents/                     # 40 份运行时角色提示词
├── protocol/                   # 运行时协议
├── specs/                      # M1/M4 schema、策略与上下文索引
├── tools/                      # 本地运行时、校验、上下文与治理工具
├── references/                 # 自包含的 Skill 镜像
│   ├── team.json
│   ├── agents/
│   ├── protocol/
│   ├── specs/
│   └── m4/
├── lib/index.js                # DSH 插件适配层（零依赖）
├── cordis.patch.yml            # DSH 挂载声明
├── docs/
│   ├── INSTALL.md
│   ├── ARCHITECTURE.md
│   ├── COMPATIBILITY.md
│   └── COMPATIBILITY.zh-CN.md
├── examples/demo.md
└── .github/workflows/validate.yml
```

运行时根目录和 `references/` 镜像各自保留一份 `team.json`、`agents/`、`protocol/` 和 `ONBOARDING.md`，内容必须一致；CI 会检查两边是否漂移。

## 兼容性

CodeForge 3.0 分四种模式运行：自带适配器、手动原生子 Agent、指令兼容、纯提示词角色扮演。

| 级别 | 宿主 | 能得到什么 |
|---|---|---|
| **自带适配器** | DeepSeek Harness、Qoder、WorkBuddy、Claude Code、Codex CLI | 可直接安装，或仓库内包含适配器源码 |
| **手动原生** | ZCode、OpenCode、Kimi Code、Kiro、Google Antigravity、Grok Build、MiniMax Code | 宿主支持自定义 Agent / 子 Agent，需手动导入 Markdown 定义 |
| **指令兼容** | Gemini CLI | 能遵循协议；原生子 Agent 取决于客户端版本 |
| **纯提示词** | Grok 聊天、豆包、任意能读 Markdown 的模型 | 串行角色扮演，没有工具执行和真并行 |

MiniMax Coding Plan 是模型套餐，不是宿主，应通过 MiniMax Code 或兼容客户端使用。Grok Build 和 Grok 聊天机器人也是不同产品，前者才是编程 Agent 宿主。

本源码发布不附带预构建适配器归档。WorkBuddy、Claude Code、Codex 的适配器源码已包含，但 `tools/build.mjs` 是维护者路径，会读取历史 `dist/` 归档；Skill 和运行时源码不需要它们即可使用。

完整矩阵、配置说明和官方资料见 [docs/COMPATIBILITY.zh-CN.md](docs/COMPATIBILITY.zh-CN.md)（[English](docs/COMPATIBILITY.md)）。

## 运行时工具

在仓库根目录执行：

```bash
node tools/validate-source.mjs
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs context
node tools/qoder-runtime.mjs evidence-import
```

`state/` 由本地运行生成，不随仓库发布。`evidence-import` 接收操作者导出的 request/response 证据，不会把本地命令冒充成宿主执行。

## 运行时状态与边界

- `runtime_ready=0`。
- 试点证据是合成数据或本地生成结果，不是真实 LLM 多 Agent 业务交付。
- 沙箱是策略白名单层，不是 OS 级隔离。
- 动态路由使用本地健康数据，不是经过验证的供应商 API 健康状态。
- 宿主没有提供 usage 时保持 `unavailable` / `null`。
- 任何模式都不保证 40 个并发 Agent；并发由宿主和账号限制。
- WorkBuddy 适配器需要 `CODEFORGE_WORKBUDDY_SRC`；客户端导入冒烟仍待验证。

## 常见问题

**会一次拉起 40 个 Agent 吗？**
不会。默认按任务判档。想全量，明确说「全量启用」或「40 人全开」。

**它会直接改我的代码吗？**
会写文件，但只能在任务卡的 `constraints` 内。建议在独立分支上跑，小步提交，交付后由你 review。流程约束不是沙箱。

**需要额外的 API Key 吗？**
不需要。它使用宿主已经配置好的模型与工具。

**为什么打上 `dsh-plugin` 标签？**
为了在 DeepSeek Harness 生态里被检索到。严格说它是 Skill，不是插件；如果你的市场只收录 `apply(ctx)` 插件，请以 Skill 方式安装。

**3.0 发布到 npm 了吗？**
还没有。registry 目前是 1.0.2。安装 3.0 请用 `dsh plugin --profile web add github:lilinshuei/codeforge-team`，或直接克隆仓库。

**运行时已经可以生产使用了吗？**
还没有。`runtime_ready=0`。工具是带合成证据和策略级沙箱的本地技术骨架，不提供 OS 隔离，也没有接入经过验证的 LLM 计费。

**能改成 20 人、或加自己的角色吗？**
可以。改 `references/team.json`，新增 `references/agents/<id>.md`，保持 `id`、`reports_to`、`group` 一致即可。CI 会检查一致性。

**费用怎么控制？**
用精简档；把「全量」留给真正需要多组并行的任务。全量档的并发也受宿主限制。

## 参与贡献

欢迎提角色改进、协议修正和真实使用反馈。请先读 [CONTRIBUTING.md](docs/CONTRIBUTING.md)。

如果这个团队帮你交付了东西，欢迎点一个 Star。

## 许可

[MIT](LICENSE) © 2026 lilinshuei

本项目与 DeepSeek 官方无隶属关系。DeepSeek Harness 是其各自权利人的商标或项目名。
