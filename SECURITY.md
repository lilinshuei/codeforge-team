# 安全策略

## 这个仓库里有什么

仓库包含四部分：

- **Skill 与协议**：`SKILL.md`、`references/`、`agents/`、`protocol/`、`team.json`，定义角色、指挥链、任务卡和证据契约。
- **规格与策略**：`specs/` 与 `references/m4/`，包含 M1/M4 schema、权限、并发、上下文和发布证据规则。
- **本地运行时工具**：`tools/` 下的 Node.js 脚本，用于校验、调度、上下文组装、证据记录和治理实验。它们只在操作者明确运行时执行；`runtime_ready=0`，不是生产编排器，也不提供 OS 级隔离。
- **可选 DSH 适配层**：`lib/index.js` 与 `cordis.patch.yml`。适配层零依赖、无安装钩子、无联网请求、无遥测，只读取包内 `SKILL.md` 并注册给宿主。

不运行 `tools/` 时，项目仍然只是一套提示词与协议。真正的权限来自宿主（DeepSeek Harness、Qoder、Claude Code、Codex 等）授予 Agent 的能力；请按最小权限原则配置宿主，不要把策略沙箱当作隔离边界。

## 报告问题

如果你发现提示词中存在可能导致危险行为的指令（例如绕过审批、静默执行、越权访问），请通过 GitHub 的 [Private vulnerability reporting](https://github.com/lilinshuei/codeforge-team/security/advisories/new) 私下报告，不要开公开 issue。

请附上：文件路径、相关片段、触发条件、可能影响。

## 使用边界

- 安全测试、渗透验证只可用于你拥有或已获得书面授权的目标。
- 高危操作（删除数据、发布生产、修改权限、产生费用）应由人类确认。
- 「带证据交付」是流程约束，不是安全沙箱；不要把它当作隔离机制。
