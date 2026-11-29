import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { syncSpecs } from './sync-specs.mjs';
import { buildContextIndex } from './context-index.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WORKBUDDY_SRC = process.env.CODEFORGE_WORKBUDDY_SRC || '';
const ADAPTERS = path.join(ROOT, 'adapters');
const DIST = path.join(ROOT, 'dist');
const PACKAGE_VERSION = '3.0.0';
function requireWorkBuddySource() {
  if (!WORKBUDDY_SRC) throw new Error('Set CODEFORGE_WORKBUDDY_SRC to a WorkBuddy package directory before building the WorkBuddy adapter.');
  return WORKBUDDY_SRC;
}

export function collectRuntimeToolClosure(entrypoints) {
  const toolsDir = path.join(ROOT, 'tools');
  const pending = [...entrypoints];
  const files = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (files.has(file)) continue;
    const absolute = path.join(toolsDir, file);
    if (!fs.existsSync(absolute)) throw new Error(`missing runtime tool: ${file}`);
    files.add(file);
    const source = fs.readFileSync(absolute, 'utf8');
    for (const match of source.matchAll(/(?:from\s*|import\s*)['"](\.\/[^'"]+)['"]/g)) {
      pending.push(path.basename(match[1]));
    }
  }
  return [...files].sort();
}

export const QODER_RUNTIME_TOOLS = collectRuntimeToolClosure([
  'qoder-runtime.mjs',
  'runtime-host.mjs',
  'context-engine.mjs',
  'context-cost-ledger.mjs',
  'decision-gateway.mjs',
  'security-router.mjs',
  'scheduler.mjs',
  'workspace-leases.mjs',
  'merge-queue.mjs',
  'role-lifecycle.mjs',
  'dynamic-cells.mjs',
  'wsl-isolation.mjs',
]);
const TEAM = JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));

const GROUP_NAME = Object.fromEntries(TEAM.groups.map((g) => [g.id, g.zh]));
const BY_ID = Object.fromEntries(TEAM.members.map((m) => [m.id, m]));

const CLAUDE_TOOLS = {
  lead: ['Read', 'Grep', 'Glob', 'Bash', 'Task', 'TodoWrite'],
  'plan-lead': ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Write', 'Task', 'TodoWrite'],
  'build-lead': ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'Task', 'TodoWrite'],
  'review-lead': ['Read', 'Grep', 'Glob', 'Bash', 'Task', 'TodoWrite'],
  'deliver-lead': ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Task', 'TodoWrite'],
  plan: ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Write'],
  research: ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch', 'Write'],
  design: ['Read', 'Grep', 'Glob', 'WebSearch', 'Write'],
  analyze: ['Read', 'Grep', 'Glob', 'Bash', 'Write'],
  process: ['Read', 'Grep', 'Glob', 'Write', 'TodoWrite'],
  architect: ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'WebSearch'],
  build: ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'],
  review: ['Read', 'Grep', 'Glob', 'Bash'],
  verify: ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit'],
  gate: ['Read', 'Grep', 'Glob', 'Bash'],
  doc: ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'WebSearch'],
  deliver: ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', 'WebSearch', 'WebFetch'],
};

const READ_ONLY = new Set(['review', 'gate']);
const HIGH_REASONING = new Set(['lead', 'plan-lead', 'build-lead', 'review-lead', 'architect', 'review', 'gate', 'verify']);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function write(file, content) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, content, 'utf8');
}

function copyDir(src, dst) {
  ensureDir(dst);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function parseAgentFile(id) {
  const raw = fs.readFileSync(path.join(requireWorkBuddySource(), 'agents', `${id}.md`), 'utf8');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) throw new Error(`Agent file has no frontmatter: ${id}`);
  return { frontmatter: match[1], body: match[2].trim() + '\n' };
}

function quote(value) {
  return JSON.stringify(String(value));
}

function canonicalFrontmatter(m) {
  const lines = [
    '---',
    `name: ${m.id}`,
    `description: ${quote(m.description)}`,
    `role: ${m.role}`,
    `group: ${m.group}`,
    `reports_to: ${m.reports_to ?? 'null'}`,
    `profile: ${m.profile}`,
    'displayName:',
    `  en: ${quote(m.name.en)}`,
    `  zh: ${quote(m.name.zh)}`,
    'profession:',
    `  en: ${quote(m.profession.en)}`,
    `  zh: ${quote(m.profession.zh)}`,
    '---',
    '',
  ];
  return lines.join('\n');
}

function orgHeader(m) {
  if (m.id === TEAM.lead) {
    return [
      `# ${m.name.zh} · ${m.profession.zh}`,
      '',
      '你是「代码工坊专家团」的主理人，也是项目开发部门主管。你直接对用户负责，只做三件事：定方向、派任务、验结果。',
      '你只派给四位组长，不越级指挥专家；只收组级交付包；跨组依赖由你中转。',
      '你不写代码、不写 PRD、不写测试用例、不做视觉稿。',
      '',
    ].join('\n');
  }
  if (m.profile.endsWith('-lead')) {
    return [
      `# ${m.name.zh} · ${m.profession.zh}`,
      '',
      `你属于「${GROUP_NAME[m.group]}」，向项目开发部门主管（codeforge-team-lead）汇报。`,
      '你把主管给的目标拆成组员任务，只收组员的交付包，不越级向主管汇报单个组员的进度。',
      '',
    ].join('\n');
  }
  return [
    `# ${m.name.zh} · ${m.profession.zh}`,
    '',
    `你属于「${GROUP_NAME[m.group]}」，向组长 ${m.reports_to} 汇报。只做本职范围内的专业产出，不替其他角色做决定。`,
    '',
  ].join('\n');
}

function contractBlock() {
  return [
    '## 通用交付契约（所有平台一致）',
    '',
    '- 接活先确认任务卡：objective / inputs / constraints / deliverable / evidence / acceptance / risks / deadline；缺项先退回补齐。',
    '- 交付必须带证据：命令、日志、测试结果、接口返回、截图或文件路径；禁止用“已完成”代替证据。',
    '- 不越级、不跨组私改契约；有依赖或冲突，升级给直属组长。',
    '- 默认精简档；用户说“全量启用 / 40 人全开”时 40 人全部进计划、按波次交付，不要求 40 人同时跑。',
    '',
  ].join('\n');
}

function roleBody(m) {
  return `${orgHeader(m)}${agentBody(m)}\n\n${contractBlock()}`;
}

function agentBody(m) {
  return parseAgentFile(m.id).body
    .trim()
    .replace(/^#\s+[^\n]*\n+/, '')
    .trim() + '\n';
}

function buildCanonicalAgents() {
  const dir = path.join(ROOT, 'agents');
  for (const m of TEAM.members) {
    const file = path.join(dir, `${m.id}.md`);
    const expected = `${canonicalFrontmatter(m)}${roleBody(m)}`;
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== expected) {
      throw new Error(`canonical agent drift or missing file: agents/${m.id}.md; frozen prompts are verified, never rewritten`);
    }
  }
}

function rosterTable() {
  const rows = ['| 角色 | 姓名 | 岗位 | 组 | 汇报对象 |', '|---|---|---|---|---|'];
  for (const m of TEAM.members) {
    rows.push(`| \`${m.id}\` | ${m.name.zh} | ${m.profession.zh} | ${m.role === 'lead' ? '主理人' : GROUP_NAME[m.group]} | ${m.reports_to ?? '用户'} |`);
  }
  return rows.join('\n');
}

function buildClaude() {
  const base = path.join(ADAPTERS, 'claude');
  for (const m of TEAM.members) {
    const tools = (CLAUDE_TOOLS[m.profile] || CLAUDE_TOOLS.build).join(', ');
    const description = `${m.profession.zh}｜${m.description}`;
    const file = [
      '---',
      `name: ${m.id}`,
      `description: ${quote(description)}`,
      `tools: ${tools}`,
      'model: inherit',
      '---',
      '',
      roleBody(m),
      '',
      '## 平台说明（Claude Code）',
      '',
      '你是 Claude Code 的子代理。需要其他角色配合时，用 Task 工具派给对应的 subagent_type；没有派活权限时，把建议的下一棒写进交付包，由主会话转交。',
      '',
    ].join('\n');
    write(path.join(base, '.claude', 'agents', `${m.id}.md`), file);
  }

  write(path.join(base, 'CLAUDE.md'), `# 代码工坊专家团（CodeForge）

当用户要求“从需求到上线交付一个软件/网站/原型”、代码审查与漏洞排查、网站搭建、动效/可视化、产品规划，或明确说“用专家团/代码工坊”时，按本文件调度。

## 指挥链

- 主会话 = 项目开发部门主管（\`codeforge-team-lead\`）。
- 四位组长：\`product-planning-lead\`、\`engineering-lead\`、\`quality-security-lead\`、\`experience-delivery-lead\`。
- 组长之下是 35 位专家，名单见下方名册。
- 主会话只派给组长；组长用 Task 派给组员；跨组依赖经主会话中转。

## 调度规则

1. 先自动判档并广播一行编队，再产出任务卡（目标/输入/约束/交付物/证据/验收/风险/截止）。
2. 判档按 \`protocol/INTAKE.md\` 六维评分：0~5 精简（主管 + 1 组 + 2~4 专家）、6~11 标准（+2~3 组 + 6~10 专家）、12~18 全量（40 人分波次）。边界向上取档。
3. 用户说“全量启用 / 40 人全开 / 全团开工”立即全量；“强制全量”任务再小也全开；“标准档 / 精简档”以用户为准。
4. 每个子代理的 \`description\` 已写明职责，按任务选择，不要按名字猜。
5. 交付必须带证据；没有证据的“完成”一律打回。
6. 阶段顺序：受理分级 → 立项方案 → 架构实现 → 质量门禁 → 体验交付 → 终验复盘。

## 名册

${rosterTable()}

完整协议见项目内 \`protocol/ORCHESTRATION.md\`（随适配包提供）；未放置时按本文件的规则执行。
`);

  write(path.join(base, 'README.md'), `# Claude Code 适配包

## 安装

项目级：

\`\`\`bash
cp -r .claude /path/to/project/
cp CLAUDE.md /path/to/project/
\`\`\`

用户级（所有项目可用）：

\`\`\`bash
mkdir -p ~/.claude/agents
cp .claude/agents/*.md ~/.claude/agents/
\`\`\`

## 使用

在项目里说：“用代码工坊专家团做 X”。主会话按 CLAUDE.md 派给组长；组长通过 Task 继续派组员（Claude Code v2.1.172+ 支持子代理再派子代理）。

## 注意

- 40 个子代理会占用上下文与额度，默认只开相关角色。
- \`tools\` 已按岗位收敛：审查类只读，实现类可写，主理人不写代码。
- 如果团队没有触发，检查 CLAUDE.md 是否在项目根、子代理是否在 \`.claude/agents/\`。
`);
}

function buildCodex() {
  const base = path.join(ADAPTERS, 'codex');
  for (const m of TEAM.members) {
    const sandbox = READ_ONLY.has(m.profile) ? 'read-only' : 'workspace-write';
    const effort = HIGH_REASONING.has(m.profile) ? 'high' : 'medium';
    let instructions = roleBody(m);
    if (instructions.includes("'''")) instructions = instructions.replaceAll("'''", "\\'\\'\\'");
    const toml = [
      `name = ${quote(m.id)}`,
      `description = ${quote(`${m.profession.zh}｜${m.description}`)}`,
      `sandbox_mode = ${quote(sandbox)}`,
      `model_reasoning_effort = ${quote(effort)}`,
      "developer_instructions = '''",
      instructions.trimEnd(),
      "'''",
      '',
    ].join('\n');
    write(path.join(base, '.codex', 'agents', `${m.id}.toml`), toml);
  }

  write(path.join(base, 'AGENTS.md'), `# 代码工坊专家团（Codex）

当用户要求完整软件交付、代码审查/漏洞排查、网站搭建、动效可视化、产品规划，或说“用专家团/代码工坊”时，按本文件调度。

## 角色

- 主管：\`codeforge-team-lead\`
- 组长：\`product-planning-lead\`、\`engineering-lead\`、\`quality-security-lead\`、\`experience-delivery-lead\`
- 专家：35 人，见名册；每个角色定义在 \`~/.codex/agents/<id>.toml\`。

## 调度

1. 主会话先自动判档并广播编队，再把需求变成任务卡。
2. 用 \`codeforge-team-lead\` 或直接按组派给组长；组长再派组员。
3. 判档按 \`protocol/INTAKE.md\` 六维评分：0~5 精简、6~11 标准、12~18 全量；边界向上取档。用户点名档位或说“强制全量”时以用户为准，全量按波次执行，并发受 \`max_threads\` 限制。
4. 交付必须带证据；阶段顺序：受理 → 方案 → 实现 → 门禁 → 交付 → 终验。
5. 跨组依赖经主管中转，不私下改契约。

## 配置

把 \`config.snippet.toml\` 的 \`[agents]\` 合并进 \`~/.codex/config.toml\`：

\`\`\`toml
[agents]
max_threads = 6
max_depth = 2
\`\`\`

\`max_depth = 2\` 才能跑“主管 → 组长 → 组员”三层。

## 名册

${rosterTable()}
`);

  write(path.join(base, 'config.snippet.toml'), `[agents]
max_threads = 6
max_depth = 2
`);

  write(path.join(base, 'README.md'), `# Codex CLI 适配包

## 安装

\`\`\`bash
mkdir -p ~/.codex/agents
cp .codex/agents/*.toml ~/.codex/agents/
cp AGENTS.md /path/to/project/AGENTS.md
\`\`\`

把 \`config.snippet.toml\` 合并进 \`~/.codex/config.toml\`，然后新开任务。

## 使用

说：“用代码工坊专家团做 X”，或直接点名角色：“用 \`reviewer\` 只读检查当前分支”。

## 注意

- 角色 TOML 必填 \`name\`、\`description\`、\`developer_instructions\`；本包已全部生成。
- 审查/门禁角色是 \`read-only\`，实现角色是 \`workspace-write\`。
- 模型未写死，继承父线程；如需固定，在对应 TOML 里加 \`model = "..."\`。
`);
}

function qoderRuntimeSection() {
  return `## M4 本地运行时与 3.0 上下文引擎

在适配包根目录使用薄入口：

\`\`\`bash
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs context
node tools/qoder-runtime.mjs evidence-import
\`\`\`

- 真实 Qoder 宿主执行走 \`evidence-import\`，由操作者导出 request/response 后交给 \`runtime-host.mjs\` 校验留证。
- \`command\` 只表示本地 workspace 脚本命令，不是宿主执行，也不得自报 host usage。
- 宿主 usage 缺失时保持 \`unavailable\` / \`null\`，不估算 token、成本或模型 latency；命令沙箱不提供 OS 隔离。
- 3.0 上下文引擎使用 \`context-engine.mjs\` 组装 Context Pack，使用 \`context-cost-ledger.mjs\` 记录本地估算；必读文件缺失、哈希不符、敏感文件未授权或预算不足时 fail-closed。
- 4.0 编排候选包含 \`decision-gateway.mjs\`、\`security-router.mjs\`、\`scheduler.mjs\` 去重钩子、\`workspace-leases.mjs\`、\`merge-queue.mjs\`、\`role-lifecycle.mjs\` 和 \`dynamic-cells.mjs\`；只规划/审计，不自动启动 40 个进程。
- 可选 \`wsl-isolation.mjs probe\` 在 WSL2 中验证 mount/PID/network namespace 与资源限制；它不替代生产主机认证。
- M4 独立规格见 \`references/m4/\`，不覆盖 M1 的 \`references/specs/\`。
- Qoder 原生仍是 1 位主管 + 4 位成员，35 位专家在 Skill 内；不是 40 个原生 Agent，\`runtime_ready=0\`。
`;
}

function skillBody(options = {}) {
  const body = `# 代码工坊专家团（CodeForge）

40 人软件交付团队：1 位项目开发部门主管、4 位组长、35 位专家。覆盖产品规划、工程实现、质量安全、体验交付，从需求到上线交付可运行软件。

## 何时使用

- 用户要求从零交付软件/网站/小程序/原型；
- 代码审查、漏洞排查、安全加固、性能优化；
- 网站搭建、UI 实现、动效、数据可视化；
- 产品规划、需求分析、PRD、商业化方案；
- 用户明确说“用专家团 / 代码工坊 / CodeForge”。

## 首次使用（30 秒）

不用说档位，直接把任务丢过来。主理人先自动判档，再广播一行编队，然后开工：

\`\`\`text
【编队】标准档 · 11 人 · 3 波 · 判档 8/18（多模块 + 集成验证）
【波次】plan: 产品组 4 人 → build: 工程组 5 人 → gate: 质量组 2 人
【升级】要立刻全量说“全量启用”
\`\`\`

第一次用可以说：“用代码工坊专家团做个自检：报编制、档位、下一步。”
完整引导见 \`references/ONBOARDING.md\`，评分细则见 \`references/protocol/INTAKE.md\`。

## 自动判档（不必先选档）

六维各 0~3 分，满分 18：范围、并行工作流、交付物、风险、不确定性、验证成本。

- **0~5 精简档**：主理人 1 + 组长 1 + 专家 2~4。
- **6~11 标准档**：主理人 1 + 组长 2~3 + 专家 6~10。
- **12~18 全量档**：40 人全部进计划，分波次推进。

覆盖优先级：用户点名档位 > 强制全量 > 显式范围 > 评分；边界分数向上取一档。
执行中发现 ≥3 个组有交付物、有效任务卡 ≥9 张、新增生产或安全要求时，自动升一档并广播，不等待确认；降档只在波次边界释放无任务角色。

## 加载顺序

1. 先读 \`references/team.json\` 确认组织、角色、汇报关系。
2. 再读 \`references/protocol/ORCHESTRATION.md\`（指挥链、六阶段、任务卡、交付包）。
3. 按任务只加载相关角色的 \`references/agents/<id>.md\`，不要一次读完 40 份。

## 调度（优先原生子代理）

1. 先判档并广播编队（见上），把 \`scale\` 写进首张任务卡。
2. 主会话扮演项目开发部门主管，把需求变成任务卡。
3. 用宿主提供的 Agent/Task/spawn 工具派给四位组长之一：
   - \`product-planning-lead\`
   - \`engineering-lead\`
   - \`quality-security-lead\`
   - \`experience-delivery-lead\`
4. 组长能继续派子代理就嵌套；不能嵌套时由主代理代转，但汇报链和交付包格式不变。
5. 用户点名档位时以用户为准；说“全量启用”则 40 人全部进入计划，按 plan→build→gate→deliver 分波次执行，并发上限仍服从宿主，不是 40 个线程同时跑。
6. 跨组依赖经主管中转；不允许组与组私下改契约。

## 交付契约

- 接活先确认任务卡：objective / inputs / constraints / deliverable / evidence / acceptance / risks / deadline。
- 交付必须带证据：命令、日志、测试结果、接口返回、截图或文件路径。
- 阶段顺序：受理分级 → 立项方案 → 架构实现 → 质量门禁 → 体验交付 → 终验复盘。
- 没有证据的“完成”一律打回；打回必须写明缺什么、补什么证据、从哪一步继续。

## 名册

${rosterTable()}

## 参考文件

- \`references/team.json\`：唯一事实源（组织、阶段、40 人元数据、自动判档策略）
- \`references/ONBOARDING.md\`：30 秒上手与常见误解
- \`references/protocol/ORCHESTRATION.md\`
- \`references/protocol/INTAKE.md\`：自动判档评分与升级规则
- \`references/protocol/HANDOFF.md\`
- \`references/protocol/RUNTIME-MODES.md\`
- \`references/agents/*.md\`：40 份角色提示词
`;
  return body + (options.m4 ? `\n${qoderRuntimeSection()}` : '');
}

function skillFrontmatter() {
  return `---
name: codeforge-team
description: "代码工坊专家团：40 人软件交付团队，覆盖产品规划、工程实现、质量安全与体验交付。当用户要求从需求到上线交付软件/网站/小程序/原型、代码审查、漏洞排查、安全加固、性能优化、网站搭建、UI 动效、数据可视化、产品规划/PRD，或明确说“用专家团/代码工坊/CodeForge”时使用。默认精简档；用户说“全量启用/40 人全开/全团开工/按组织级多线交付跑”时 40 人全部进入计划、按波次交付。按主管→组长→专家三级派活，交付必须带证据。"
---
`;
}

function buildQoder() {
  const base = path.join(ADAPTERS, 'qoder');
  const skill = path.join(base, 'skills', 'codeforge-team');
  write(path.join(skill, 'SKILL.md'), skillFrontmatter() + '\n' + skillBody({ m4: true }));
  write(path.join(skill, 'references', 'team.json'), JSON.stringify(TEAM, null, 2) + '\n');
  copyDir(path.join(ROOT, 'protocol'), path.join(skill, 'references', 'protocol'));
  copyDir(path.join(ROOT, 'agents'), path.join(skill, 'references', 'agents'));
  fs.copyFileSync(path.join(ROOT, 'ONBOARDING.md'), path.join(skill, 'references', 'ONBOARDING.md'));
  write(path.join(base, 'README.md'), `# Qoder 适配包

## 安装

Windows：

\`\`\`powershell
Copy-Item -Recurse skills\\codeforge-team "$env:USERPROFILE\\.qoder-cn\\skills\\"
\`\`\`

macOS/Linux：

\`\`\`bash
cp -r skills/codeforge-team ~/.qoder-cn/skills/
\`\`\`

## 使用

新会话里说：“用代码工坊专家团做 X”或“/codeforge-team”。Skill 会加载团队规范，主代理用 Agent 工具按组长派活。

## M4 运行时与 3.0 上下文引擎（3.0）

在解压后的包根目录运行：

\`\`\`bash
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs context
node tools/qoder-runtime.mjs evidence-import
\`\`\`

真实 Qoder 宿主执行使用 \`evidence-import\`：操作者导出 request/response，再由 \`node tools/runtime-host.mjs run --request request.json --response response.json --state-root state/qoder --evidence-root .\` 校验留证。\`command\` 只是本地 workspace 脚本命令，不是宿主执行。宿主 usage 缺失时为 \`unavailable\` / \`null\`，不得估算；沙箱不提供 OS 隔离。

Skill 内 \`references/specs/\` 保留 M1 27 文件口径，\`references/m4/\` 是独立 M4 镜像；两者均由同步器生成并带哈希清单。

## 注意

- Qoder 没有“专家团”原生对象，这里是 Skill + 子代理的行为等价形态。
- 原生团队仍为 1 位主管 + 4 位成员，35 位专家在 Skill 内，不是 40 个原生 Agent；\`runtime_ready=0\`。
- 子代理不能嵌套时，主代理代转组长→组员的派活，交付包格式不变。
- 默认只加载相关角色，不要一次读 40 份。
`);

  for (const item of ['README.md', 'ONBOARDING.md', 'team.json', 'agents', 'protocol', 'specs']) {
    const source = path.join(ROOT, item);
    const destination = path.join(base, item);
    if (fs.statSync(source).isDirectory()) copyDir(source, destination);
    else fs.copyFileSync(source, destination);
  }
  copyRuntimeTools(path.join(ROOT, 'tools'), path.join(base, 'tools'));
  syncSpecs();
  writePackagedContextIndex(base);
  writePackageManifest(base, {
    name: 'qoder-codeforge-team',
    package_version: PACKAGE_VERSION,
    runtime: 'qoder-runtime',
    includes: ['Skill', 'M1 specs mirror', 'M4 specs mirror', 'M4 runtime tools', '3.0 context tools'],
    excludes: ['state', 'tests', 'temporary files'],
  });
}

function buildDeepSeek() {
  const base = path.join(ADAPTERS, 'deepseek');
  const lines = [];
  for (const m of TEAM.members) {
    const model = m.profile === 'build' || m.profile === 'build-lead' ? 'deepseek-coder'
      : HIGH_REASONING.has(m.profile) ? 'deepseek-reasoner' : 'deepseek-chat';
    const instructions = `${orgHeader(m)}${agentBody(m)}\n\n${contractBlock()}`;
    const indented = instructions.trimEnd().split('\n').map((l) => (l ? `    ${l}` : '')).join('\n');
    lines.push(`- role: ${quote(m.id)}`);
    lines.push(`  model: ${quote(model)}`);
    lines.push('  instructions: |');
    lines.push(indented);
  }
  write(path.join(base, 'team.yaml'), lines.join('\n') + '\n');

  write(path.join(base, 'AGENTS.md'), `# 代码工坊专家团（DeepSeek Harness）

当用户要求完整软件交付、代码审查/漏洞排查、网站搭建、动效可视化、产品规划，或说“用专家团/代码工坊”时，按本文件调度。

## 两种用法

1. **原生团队/子 Agent**：用 DSH 的多 Agent 能力按组长派活；有 \`dsh-agent-teams\` 等插件时优先用插件。
2. **团队编排插件**：\`dsh run-team --file team.yaml\`（需要对应编排插件）。\`team.yaml\` 里 40 个角色的 \`model\` 是示例值，按你本机 DSH 的模型配置改。

## 指挥链

- 主管：\`codeforge-team-lead\`
- 组长：\`product-planning-lead\`、\`engineering-lead\`、\`quality-security-lead\`、\`experience-delivery-lead\`
- 专家：35 人，见名册。

## 规则

1. 先自动判档并广播编队，再出任务卡、派活。
2. 判档按 \`protocol/INTAKE.md\` 六维评分：0~5 精简、6~11 标准、12~18 全量；边界向上取档。用户点名或说“强制全量”时以用户为准。
3. 交付必须带证据；阶段顺序：受理 → 方案 → 实现 → 门禁 → 交付 → 终验。
4. 跨组依赖经主管中转。

## 名册

${rosterTable()}
`);

  const skill = path.join(base, 'skills', 'codeforge-team');
  write(path.join(skill, 'SKILL.md'), skillFrontmatter() + '\n' + skillBody());
  write(path.join(skill, 'references', 'team.json'), JSON.stringify(TEAM, null, 2) + '\n');
  copyDir(path.join(ROOT, 'protocol'), path.join(skill, 'references', 'protocol'));
  copyDir(path.join(ROOT, 'agents'), path.join(skill, 'references', 'agents'));
  fs.copyFileSync(path.join(ROOT, 'ONBOARDING.md'), path.join(skill, 'references', 'ONBOARDING.md'));

  write(path.join(base, 'README.md'), `# DeepSeek Harness 适配包

## 安装

项目根：

\`\`\`bash
cp AGENTS.md /path/to/project/
cp team.yaml /path/to/project/
cp -r skills /path/to/project/
\`\`\`

或把 \`skills/codeforge-team\` 放进 DSH 的技能目录（按你的 DSH 版本）。

## 用法

- 有团队编排插件：\`dsh run-team --file team.yaml\`
- 有原生多 Agent：按 \`AGENTS.md\` 的指挥链派活
- 只有 Skill：加载 \`skills/codeforge-team/SKILL.md\`

## 注意

- \`team.yaml\` 的 \`model\` 是示例（deepseek-chat/coder/reasoner），按本机配置改。
- DSH 社区插件生态变化快，编排插件字段若与 \`team.yaml\` 不一致，以插件 README 为准；团队内核仍然有效。
`);
}

function buildGeneric() {
  const base = path.join(ADAPTERS, 'generic');
  write(path.join(base, 'AGENTS.md'), `# 代码工坊专家团（通用 AGENTS.md）

适用于任何能读 Markdown 的编码 Agent（Copilot CLI、Cursor、Gemini CLI、其他兼容 AGENTS.md 的宿主）。

## 触发

用户要求完整软件交付、代码审查/漏洞排查、网站搭建、动效可视化、产品规划，或说“用专家团/代码工坊”。

## 启用档位

默认自动判档，不需要用户先选。按 \`protocol/INTAKE.md\` 的六维评分（0~18）映射：

- 0~5 精简档：主管 + 1 组 + 2~4 专家。
- 6~11 标准档：主管 + 2~3 组 + 6~10 专家。
- 12~18 全量档：40 人全部进计划，分波次执行；不是 40 个并发。

开工前广播一行编队，不阻塞。用户说“全量启用 / 40 人全开 / 全团开工”立即全量；“强制全量”任务再小也全开；“标准档 / 精简档”按用户为准。执行中发现 ≥3 组并行、任务卡 ≥9 或新增生产安全要求时自动升一档。

## 运行方式

- 宿主有子 Agent：按 \`protocol/RUNTIME-MODES.md\` 的模式 A/B 跑。
- 没有子 Agent：用模式 C，显式切换角色帽：

\`\`\`
【当前角色：项目开发部门主管 / codeforge-team-lead】
【当前角色：工程实现组长 / engineering-lead】
【当前角色：后端工程师 / backend-engineer】
\`\`\`

每次切换角色只做该角色职责内的事；没有真并行就按依赖串行，禁止假装并行完成。

## 指挥链与阶段

见 \`protocol/ORCHESTRATION.md\`；角色提示词见 \`agents/<id>.md\`；名册见 \`team.json\`。

## 名册

${rosterTable()}
`);
  copyDir(path.join(ROOT, 'agents'), path.join(base, 'agents'));
  copyDir(path.join(ROOT, 'protocol'), path.join(base, 'protocol'));
  fs.copyFileSync(path.join(ROOT, 'team.json'), path.join(base, 'team.json'));
  fs.copyFileSync(path.join(ROOT, 'ONBOARDING.md'), path.join(base, 'ONBOARDING.md'));
  write(path.join(base, 'README.md'), `# 通用适配包

把整个目录放到项目里即可。入口是 \`AGENTS.md\`；\`team.json\` 是事实源，\`agents/\` 是 40 份角色提示词，\`protocol/\` 是编排协议（含自动判档 \`INTAKE.md\`），\`ONBOARDING.md\` 是 30 秒上手。

适用于任何读 AGENTS.md 的宿主；没有子 Agent 时自动退化为角色切换模式。
`);
}

function buildWorkBuddy() {
  const source = requireWorkBuddySource();
  const base = path.join(ADAPTERS, 'workbuddy');
  ensureDir(base);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name === 'tools') continue;
    const src = path.join(source, entry.name);
    const dst = path.join(base, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
  const pluginFile = path.join(base, '.codebuddy-plugin', 'plugin.json');
  const plugin = JSON.parse(fs.readFileSync(pluginFile, 'utf8'));
  plugin.version = PACKAGE_VERSION;
  write(pluginFile, `${JSON.stringify(plugin, null, 2)}\n`);
  const readmeFile = path.join(base, 'README.md');
  const readme = fs.readFileSync(readmeFile, 'utf8')
    .replaceAll('../codeforge-expert-team-v1.0.0.zip', `../workbuddy-codeforge-team-v${PACKAGE_VERSION}.zip`)
    .replace('- [x] 在客户端完成一次召唤冒烟测试（两轮：编制自述 + 真实委派工程实现组长）。', `- [ ] 在客户端完成一次召唤冒烟测试（两轮：编制自述 + 真实委派工程实现组长）；v${PACKAGE_VERSION} 待验证。`);
  write(readmeFile, readme);
}

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    crc32.table = table;
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else out.push({ rel, full });
  }
  return out.sort((left, right) => compareText(left.rel, right.rel));
}

export function zipDir(dir, zipPath, topName) {
  const files = walkFiles(dir);
  const d = new Date(Date.UTC(2026, 10, 10, 12, 0, 0));
  const dosTime = ((d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2)) & 0xFFFF;
  const dosDate = (((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()) & 0xFFFF;
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const data = fs.readFileSync(f.full);
    let comp = zlib.deflateRawSync(data, { level: 9 });
    if (comp.length >= data.length) comp = data;
    const method = comp === data ? 0 : 8;
    const name = Buffer.from(`${topName}/${f.rel}`, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30 + name.length);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    name.copy(lh, 30);
    parts.push(lh, comp);
    const ch = Buffer.alloc(46 + name.length);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    name.copy(ch, 46);
    central.push(ch);
    offset += lh.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  ensureDir(path.dirname(zipPath));
  fs.writeFileSync(zipPath, Buffer.concat([...parts, cd, eocd]));
  return { files: files.length, bytes: fs.statSync(zipPath).size };
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function writePackageManifest(dir, metadata = {}) {
  const files = walkFiles(dir)
    .filter((file) => file.rel !== 'PACKAGE-MANIFEST.json')
    .sort((left, right) => compareText(left.rel, right.rel))
    .map((file) => ({ path: file.rel.replaceAll('\\', '/'), bytes: fs.statSync(file.full).size, sha256: sha256File(file.full) }));
  const manifest = {
    schema: 'codeforge.package-manifest/v1',
    package_version: PACKAGE_VERSION,
    ...metadata,
    runtime_ready: 0,
    file_count: files.length,
    files,
  };
  write(path.join(dir, 'PACKAGE-MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function copyRuntimeTools(source, destination) {
  ensureDir(destination);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name.startsWith('test-') || entry.name.endsWith('.test.mjs')) continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) copyRuntimeTools(from, to);
    else fs.copyFileSync(from, to);
  }
}

function writePackagedContextIndex(directory) {
  const index = buildContextIndex({ root: directory, schema: 'codeforge.context-index/v3', version: '3.0.0', write: false });
  index.profile = 'package-runtime-v3';
  index.generated_at = '2026-11-27T00:00:00.000Z';
  index.files = index.files.filter((file) => fs.existsSync(path.join(directory, file.path)));
  index.file_count = index.files.length;
  index.total_bytes = index.files.reduce((sum, file) => sum + file.bytes, 0);
  write(path.join(directory, 'specs', 'm4', 'context-index.json'), `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

function stageUniversalV2(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
  ensureDir(directory);
  for (const item of ['README.md', 'ONBOARDING.md', 'team.json', 'agents', 'protocol', 'specs']) {
    const src = path.join(ROOT, item);
    const dst = path.join(directory, item);
    if (fs.statSync(src).isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
  copyRuntimeTools(path.join(ROOT, 'tools'), path.join(directory, 'tools'));
  copyDir(path.join(ROOT, 'pilots', 'm4'), path.join(directory, 'pilots', 'm4'));
  copyDir(path.join(ROOT, 'adapters', 'qoder'), path.join(directory, 'adapters', 'qoder'));
  writePackagedContextIndex(directory);
  writePackageManifest(directory, {
    name: 'codeforge-team-universal',
    includes: ['specs', 'pilots/m4', 'runtime tools', 'Qoder 3.0 adapter'],
    excludes: ['state', 'tests', 'temporary files', 'historical dist'],
  });
}

function zipEntryCount(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.length < 22 || buffer.readUInt32LE(buffer.length - 22) !== 0x06054b50) throw new Error(`invalid zip: ${file}`);
  return buffer.readUInt16LE(buffer.length - 22 + 10);
}

function preserveV1(zipPath, name, topName, adapterDir) {
  if (fs.existsSync(zipPath)) {
    return { name, version: '1.0.0', preserved: true, files: zipEntryCount(zipPath), bytes: fs.statSync(zipPath).size };
  }
  if (name === 'qoder' || name === 'universal') {
    throw new Error(`historical ${name} v1.0.0 zip is missing; refusing to relabel a 2.0 package as v1`);
  }
  return { name, version: '1.0.0', preserved: false, ...zipDir(adapterDir, zipPath, topName) };
}

function preserveV2(zipPath, name) {
  if (!fs.existsSync(zipPath)) throw new Error(`historical ${name} v2.0.0 zip is missing; refusing to relabel a 3.0 package as v2`);
  return { name, version: '2.0.0', preserved: true, files: zipEntryCount(zipPath), bytes: fs.statSync(zipPath).size };
}

function writeAdapterManifests() {
  const metadata = {
    workbuddy: {
      name: 'workbuddy-codeforge-team',
      runtime: 'workbuddy-native-team',
      includes: ['native team plugin', '40 agents', '41 avatars'],
      excludes: ['state', 'tests', 'temporary files'],
    },
    claude: {
      name: 'claude-codeforge-team',
      runtime: 'claude-code-subagents',
      includes: ['40 subagents', 'CLAUDE.md', 'protocol'],
      excludes: ['state', 'tests', 'temporary files'],
    },
    codex: {
      name: 'codex-codeforge-team',
      runtime: 'codex-cli-subagents',
      includes: ['40 role TOML files', 'AGENTS.md', 'config snippet', 'protocol'],
      excludes: ['state', 'tests', 'temporary files'],
    },
    deepseek: {
      name: 'deepseek-codeforge-team',
      runtime: 'deepseek-harness',
      includes: ['team.yaml', 'Skill', '40 role references', 'protocol'],
      excludes: ['state', 'tests', 'temporary files'],
    },
    generic: {
      name: 'generic-codeforge-team',
      runtime: 'agents-md',
      includes: ['AGENTS.md', '40 role prompts', 'protocol'],
      excludes: ['state', 'tests', 'temporary files'],
    },
  };
  for (const [name, details] of Object.entries(metadata)) {
    writePackageManifest(path.join(ADAPTERS, name), details);
  }
}

function main() {
  fs.rmSync(ADAPTERS, { recursive: true, force: true });
  ensureDir(ADAPTERS);
  ensureDir(DIST);
  for (const file of fs.readdirSync(DIST)) {
    if (file.endsWith('.zip.tmp')) fs.rmSync(path.join(DIST, file), { force: true });
  }

  buildCanonicalAgents();
  buildWorkBuddy();
  buildClaude();
  buildCodex();
  buildQoder();
  buildDeepSeek();
  buildGeneric();
  writeAdapterManifests();

  const history = [
    preserveV1(path.join(DIST, 'workbuddy-codeforge-team-v1.0.0.zip'), 'workbuddy', 'codeforge-expert-team', path.join(ADAPTERS, 'workbuddy')),
    preserveV1(path.join(DIST, 'claude-codeforge-team-v1.0.0.zip'), 'claude', 'codeforge-claude', path.join(ADAPTERS, 'claude')),
    preserveV1(path.join(DIST, 'codex-codeforge-team-v1.0.0.zip'), 'codex', 'codeforge-codex', path.join(ADAPTERS, 'codex')),
    preserveV1(path.join(DIST, 'qoder-codeforge-team-v1.0.0.zip'), 'qoder', 'codeforge-qoder', path.join(ADAPTERS, 'qoder')),
    preserveV1(path.join(DIST, 'deepseek-codeforge-team-v1.0.0.zip'), 'deepseek', 'codeforge-deepseek', path.join(ADAPTERS, 'deepseek')),
    preserveV1(path.join(DIST, 'generic-codeforge-team-v1.0.0.zip'), 'generic', 'codeforge-generic', path.join(ADAPTERS, 'generic')),
    preserveV1(path.join(DIST, 'codeforge-team-universal-v1.0.0.zip'), 'universal', 'codeforge-team-universal', null),
    preserveV2(path.join(DIST, 'workbuddy-codeforge-team-v2.0.0.zip'), 'workbuddy'),
    preserveV2(path.join(DIST, 'claude-codeforge-team-v2.0.0.zip'), 'claude'),
    preserveV2(path.join(DIST, 'codex-codeforge-team-v2.0.0.zip'), 'codex'),
    preserveV2(path.join(DIST, 'qoder-codeforge-team-v2.0.0.zip'), 'qoder'),
    preserveV2(path.join(DIST, 'deepseek-codeforge-team-v2.0.0.zip'), 'deepseek'),
    preserveV2(path.join(DIST, 'generic-codeforge-team-v2.0.0.zip'), 'generic'),
    preserveV2(path.join(DIST, 'codeforge-team-universal-v2.0.0.zip'), 'universal'),
  ];

  const packageSpecs = [
    { name: 'workbuddy', file: `workbuddy-codeforge-team-v${PACKAGE_VERSION}.zip`, top: 'codeforge-expert-team', dir: path.join(ADAPTERS, 'workbuddy') },
    { name: 'claude', file: `claude-codeforge-team-v${PACKAGE_VERSION}.zip`, top: 'codeforge-claude', dir: path.join(ADAPTERS, 'claude') },
    { name: 'codex', file: `codex-codeforge-team-v${PACKAGE_VERSION}.zip`, top: 'codeforge-codex', dir: path.join(ADAPTERS, 'codex') },
    { name: 'qoder', file: `qoder-codeforge-team-v${PACKAGE_VERSION}.zip`, top: 'codeforge-qoder', dir: path.join(ADAPTERS, 'qoder') },
    { name: 'deepseek', file: `deepseek-codeforge-team-v${PACKAGE_VERSION}.zip`, top: 'codeforge-deepseek', dir: path.join(ADAPTERS, 'deepseek') },
    { name: 'generic', file: `generic-codeforge-team-v${PACKAGE_VERSION}.zip`, top: 'codeforge-generic', dir: path.join(ADAPTERS, 'generic') },
  ];
  const staged = [];
  const universalDir = path.join(ROOT, '_package-v3');
  try {
    for (const item of packageSpecs) {
      const temporary = path.join(DIST, `.${item.file}.tmp`);
      const result = zipDir(item.dir, temporary, item.top);
      staged.push({ ...item, temporary, result });
    }
    stageUniversalV2(universalDir);
    const universalFile = `codeforge-team-universal-v${PACKAGE_VERSION}.zip`;
    const temporary = path.join(DIST, `.${universalFile}.tmp`);
    const result = zipDir(universalDir, temporary, 'codeforge-team-universal');
    staged.push({ name: 'universal', file: universalFile, temporary, result });
  } catch (error) {
    for (const item of staged) fs.rmSync(item.temporary, { force: true });
    throw error;
  } finally {
    fs.rmSync(universalDir, { recursive: true, force: true });
  }

  const adapters = staged.map((item) => {
    const destination = path.join(DIST, item.file);
    fs.rmSync(destination, { force: true });
    fs.renameSync(item.temporary, destination);
    return { name: item.name, version: PACKAGE_VERSION, file: item.file, ...item.result };
  });

  console.log(JSON.stringify({ package_version: PACKAGE_VERSION, runtime_ready: 0, history, adapters }, null, 2));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) main();
