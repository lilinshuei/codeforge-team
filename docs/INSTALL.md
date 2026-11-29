# 安装与卸载

CodeForge 3.0 既是 `SKILL.md` 技能包，也带一套本地运行时源码。安装 Skill 不需要额外 API Key；运行时工具需要 Node.js，建议 Node 22+。

## DeepSeek Harness

### 从 GitHub 安装（3.0 推荐）

```powershell
dsh plugin --profile web add github:lilinshuei/codeforge-team
```

桌面端把 `web` 换成 `desktop`；装完重启对应 profile，新会话生效。

### 从 npm 安装

```powershell
dsh plugin --profile web add codeforge-team
```

npm registry 目前提供 **1.0.2**，不是 3.0。要安装新的运行时规格和工具，请用 GitHub 命令。

在 DSH 桌面端的「添加插件」窗口里只填包名，不要粘贴整条命令。

### 手动复制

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

最终路径：`~/.dsh/skills/codeforge-team/SKILL.md`。项目级安装放到 `<项目根>/.dsh/skills/codeforge-team/`。

## Qoder

把整个仓库复制到用户级技能目录：

```bash
cp -r codeforge-team ~/.qoder-cn/skills/
```

Windows：复制到 `%USERPROFILE%\.qoder-cn\skills\codeforge-team`。也可以直接用仓库作为工作区，在根目录运行本地工具。

## WorkBuddy / Claude Code / Codex CLI

仓库包含适配器构建逻辑：

```bash
node tools/build.mjs
```

WorkBuddy 适配器还需要一个 WorkBuddy 源包：

```bash
export CODEFORGE_WORKBUDDY_SRC=/path/to/workbuddy-package
node tools/build.mjs
```

产物写入 `adapters/` 和 `dist/`。`tools/build.mjs` 是维护者构建路径，当前会读取历史 `dist/` 归档；本源码发布不附带预构建适配器归档。WorkBuddy 客户端导入冒烟仍待验证；不需要复现发布包时，直接使用 Skill 和运行时源码即可。

## 手动原生宿主

ZCode、OpenCode、Kimi Code、Kiro、Google Antigravity、Grok Build、MiniMax Code 都支持自定义 Agent 或子 Agent，但本仓库没有为它们提供一键适配器。按各宿主的格式导入 `agents/*.md` 或 `references/agents/*.md`，再加载 `AGENTS.md` / `SKILL.md` 即可。

完整矩阵见 [COMPATIBILITY.zh-CN.md](COMPATIBILITY.zh-CN.md)（[English](COMPATIBILITY.md)）。

## 纯提示词模式

把 `SKILL.md`、`references/protocol/ORCHESTRATION.md`、`references/team.json` 和所需角色文件一起提供给模型，要求它按「主管 → 组长 → 专家」顺序显式切换角色。该模式没有工具执行和真并行，但阶段、门禁和证据契约仍然有效。

## 本地运行时

在仓库根目录执行：

```bash
node tools/validate-source.mjs
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs context
node tools/qoder-runtime.mjs evidence-import
```

`state/` 是本地运行生成目录，不随仓库发布。运行时明确标记 `runtime_ready=0`：它是带合成证据的技术骨架，不是生产级编排器，也不提供 OS 级隔离。

## 验证 Skill

新开会话，输入：

> 用代码工坊专家团做个自检：报编制、档位、下一步。

预期报出 40 人组织、四位组长、三档判档逻辑，并等待真实任务。

如果宿主没有反应，检查：

1. `SKILL.md` 是否位于技能目录的直接下一层。
2. frontmatter 是否包含 `name` 与 `description`。
3. 目录名与 `name` 是否都是 `codeforge-team`。
4. 是否修改过 `DSH_HOME` 或 Qoder 技能目录。
5. 重启宿主会话后再试。

## 升级与卸载

Git 安装：

```bash
cd ~/.dsh/skills/codeforge-team
git pull
```

复制安装：重新下载并覆盖目录，升级前保留旧目录便于回滚。

卸载 DSH 插件：

```powershell
dsh plugin --profile web remove codeforge-team
```

手动安装直接删除技能目录：

```powershell
Remove-Item -Recurse -Force "$HOME\.dsh\skills\codeforge-team"
```

## 最小权限建议

- 在独立分支或工作目录中运行，交付后再合并。
- 生产发布、删除数据、修改权限、产生费用的动作必须人工确认。
- 安全测试只对已授权目标执行。
- 不要把策略级沙箱当成 OS 隔离。
