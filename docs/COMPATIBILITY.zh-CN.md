# 宿主兼容性

CodeForge 3.0 由一套可移植的 Markdown 协议和一组本地运行时工具组成，可以分四种模式运行：

- **自带适配器**：仓库内包含转换或安装路径。
- **手动原生**：宿主支持自定义 Agent / 子 Agent，但需要自行导入 Markdown 定义。
- **指令兼容**：宿主能读取 `SKILL.md` / `AGENTS.md`，但不保证有原生子 Agent。
- **纯提示词**：聊天模型可以按顺序扮演整个团队，没有工具执行，也没有真并行。

## 支持矩阵

| 宿主 | 级别 | 原生子 Agent | 使用方式 | 说明 |
|---|---|---|---|---|
| **DeepSeek Harness** | 自带适配器 | 支持 | `dsh plugin --profile web add github:lilinshuei/codeforge-team`，或复制到 `~/.dsh/skills/codeforge-team` | 含 DSH 插件适配层、Skill 和 `team.yaml` 定义 |
| **Qoder** | 自带适配器 | 支持 | 把仓库复制到 `~/.qoder-cn/skills/codeforge-team`，或直接用仓库作为工作区 | Skill + Agent 工具；本地运行时命令在仓库根目录执行 |
| **WorkBuddy** | 自带适配器 | 支持 | 设置 `CODEFORGE_WORKBUDDY_SRC` 后运行 `node tools/build.mjs` | 原生专家团包；客户端导入冒烟仍待验证 |
| **Claude Code** | 自带适配器 | 支持 | 构建或复制 `.claude/agents/*.md` 和 `CLAUDE.md` | 使用 Task 子代理 |
| **Codex CLI** | 自带适配器 | 支持 | 构建或复制 `.codex/agents/*.toml` 和 `AGENTS.md` | 原生子 Agent |
| **ZCode** | 手动原生 | 支持 | 导入 Markdown Agent 文件，或加载 `AGENTS.md` | 本仓库暂无一键适配器 |
| **OpenCode** | 手动原生 | 支持 | `AGENTS.md` + `.opencode/agents/*.md` | 本仓库暂无一键适配器 |
| **Kimi Code** | 手动原生 | 支持 | `AGENTS.md` + 自定义 Markdown Agent | 本仓库暂无一键适配器 |
| **Kiro** | 手动原生 | 支持 | `AGENTS.md` / steering + 自定义 Agent | 本仓库暂无一键适配器 |
| **Google Antigravity** | 手动原生 | 支持 | `AGENTS.md` / `GEMINI.md` + `.agents/agents/*.md` | 本仓库暂无一键适配器 |
| **Grok Build** | 手动原生 | 支持 | `AGENTS.md` / `CLAUDE.md` + 子 Agent | 已由第三方资料核对；本仓库暂无一键适配器 |
| **MiniMax Code** | 手动原生 | 支持 | 加载 Skill / Agent Team 定义 | MiniMax Coding Plan 是模型套餐，不是宿主；应通过 MiniMax Code 或兼容客户端使用 |
| **Gemini CLI** | 指令兼容 | 不保证 | 使用 `GEMINI.md`，或直接提供 `SKILL.md` | 当前版本不暴露子 Agent 时退化为角色扮演 |
| **Grok 聊天 / 豆包 / 普通聊天模型** | 纯提示词 | 不支持 | 粘贴 `SKILL.md`、协议和所需角色文件 | 没有工具执行，也没有真并行 |
| **任意能读 Markdown 的模型** | 纯提示词 | 不支持 | 单模型角色扮演 | 阶段、门禁和证据要求仍然有效 |

## “支持”到底指什么

- **自带适配器**表示仓库里有安装或转换路径，不代表每个宿主版本都已做过端到端实测。
- **手动原生**表示宿主本身有自定义 Agent 或子 Agent，但 CodeForge 还没有为它提供经过测试的一键适配器。
- **指令兼容 / 纯提示词**仍保留组织关系、任务卡、阶段门禁和证据契约，但角色由模型按顺序扮演。
- 任何模式都不保证 40 个并发 Agent；并发上限始终由宿主、账号和模型限制决定。

## 运行时状态

本地运行时工具是**技术骨架**，不是生产级编排器：

- `runtime_ready=0`。
- 试点证据是合成数据或本地生成结果，不是真实 LLM 多 Agent 业务交付。
- 沙箱是策略白名单层，不是 OS 级隔离。
- 宿主没有提供 usage 时保持 `unavailable` / `null`，CodeForge 不把估算值冒充真实数据。

## 构建适配器

```bash
node tools/build.mjs
```

WorkBuddy 适配器额外需要一个 WorkBuddy 源包：

```bash
export CODEFORGE_WORKBUDDY_SRC=/path/to/workbuddy-package
node tools/build.mjs
```

`tools/build.mjs` 是维护者构建路径，当前会读取历史 `dist/` 归档。本源码发布不附带预构建适配器归档；Skill 和运行时源码不需要这些归档即可使用，不需要复现发布 zip 时直接用源码即可。

## 官方资料

- [Codex 子 Agent](https://developers.openai.com/codex/agent-configuration/subagents)
- [Claude Code 子代理](https://docs.anthropic.com/zh-CN/docs/claude-code/sub-agents)
- [OpenCode Agents](https://opencode.ai/docs/zh-cn/agents/)
- [Kimi Code](https://github.com/MoonshotAI/kimi-code)
- [Kiro Steering](https://kiro.dev/docs/steering/) 与 [自定义 Agent](https://kiro.dev/docs/cli/setup/)
- [Google Antigravity 子 Agent](https://antigravity.google/docs/subagents/) 与 [规则](https://antigravity.google/docs/rules/)
- [MiniMax Code](https://agent.minimax.io/docs/code/welcome)
