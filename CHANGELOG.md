# Changelog

所有值得记录的变更都会写在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [3.0.0] - 2026-11-29

### Added

- M0–M3 运行时源码：Registry、Task Graph、Orchestrator、Scheduler、权限门禁、沙箱策略、只读记忆、Checkpoint、Token 预算、质量门禁、自动修复实验、Evaluator、去重与 ROI 台账。
- M4 规格：宿主请求/响应契约、Context Pack、组织记忆、发布证据、Registry Runtime 与工具 schema。
- 3.0 上下文引擎：来源 SHA-256、敏感度、TTL、可见度、必读文件与预算门禁，失败时 fail-closed。
- 4.0 编排候选：决策账本、安全路由、工作区租约、合并队列、角色生命周期与动态工作单元。
- 宿主兼容性矩阵：DeepSeek Harness、Qoder、WorkBuddy、Claude Code、Codex CLI，以及 ZCode、OpenCode、Kimi Code、Kiro、Antigravity、Grok Build、MiniMax Code 等手动原生宿主。

### Changed

- 仓库扩展为「Skill 镜像 + 运行时根目录」双结构，CI 检查 `team.json`、`agents/`、`protocol/`、`ONBOARDING.md` 两边一致。
- README 改为英文优先，中文完整保留在 `README.zh-CN.md`；新增双语兼容性文档。
- 3.0 的推荐安装方式改为 GitHub；npm registry 在 3.0 发布前仍提供 1.0.2。

### Security

- 移除发布者邮箱、本机绝对路径、运行时 `state/` 与临时发布产物。
- 将沙箱自测中的合成 secret 改名 canary，避免被密钥扫描误报；127.0.0.1 仅保留为沙箱负控测试目标。
- 上下文索引从脱敏后的源码重新生成，不包含本机路径或发布者联系方式。

### Limitations

- `runtime_ready=0`：运行时是带合成证据的本地技术骨架，不是生产级多 Agent 编排器。
- 不提供 OS 级隔离，不保证 40 个并发 Agent，也不把本地命令冒充成宿主执行。
- WorkBuddy 适配器需要 `CODEFORGE_WORKBUDDY_SRC`；客户端导入冒烟仍待验证。
- 3.0 尚未发布到 npm；使用 GitHub 安装或克隆源码。

## [1.0.2] - 2026-11-10

### Fixed

- 移除误入发布产物的发布者主机加固记录（含防火墙、内网端口与安全设置说明）。
- `SECURITY.md` 不再指向主机环境文档，安全策略只描述本包自身的行为边界。

## [1.0.1] - 2026-11-10

### Added

- DSH 插件适配层：`dsh plugin --profile web add github:lilinshuei/codeforge-team` 一条命令安装，自动注册 `codeforge-team` 技能。
- `package.json` 与 `cordis.patch.yml`，作为标准 DSH 插件包结构。
- README 顶部中英双语置顶语。

### Changed

- 安装文档以已经验证过的 GitHub 一行安装为准。

## [1.0.0] - 2026-11-10

首个公开版本。

### Added

- 40 人组织模型：1 位项目开发部门主管、4 位组长、35 位专家。
- 四级汇报链与「主理人只派组长、组长只派组员」的硬规则。
- 六阶段交付流程：受理分级 → 立项方案 → 架构实现 → 质量门禁 → 体验交付 → 终验复盘。
- 自动判档：六维 0~18 分，映射精简 / 标准 / 全量三档，支持执行中单向升级。
- 任务卡与交付包模板，要求交付必须带证据。
- 40 份角色提示词，覆盖产品规划、工程实现、质量安全、体验交付。
- 三种运行模式：原生多 Agent、Skill 驱动、单模型角色扮演。
- GitHub Actions 结构校验：角色文件完整性、JSON 可解析、隐私与密钥模式扫描。
