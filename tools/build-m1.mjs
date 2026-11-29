import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SPECS = path.join(ROOT, 'specs');
const AGENTS = path.join(SPECS, 'agents');

fs.mkdirSync(AGENTS, { recursive: true });

const team = JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));
const matrix = JSON.parse(fs.readFileSync(path.join(SPECS, 'permission-matrix.json'), 'utf8'));
const matrixById = new Map(matrix.roles.map((row) => [row.role_id, row]));
const teamById = new Map(team.members.map((member) => [member.id, member]));

function parseCsv(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((v) => v.length > 0)) rows.push(row);
  const [header, ...body] = rows;
  return body.map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ''])));
}

const ledger = parseCsv(fs.readFileSync(path.join(ROOT, 'upgrade-distribution.csv'), 'utf8'));
const ledgerById = new Map(ledger.map((row) => [row.role_id, row]));

const MODEL_MAP = {
  推理: 'reasoning',
  编码: 'coding',
  高准确: 'high-accuracy',
  快速: 'fast',
  多模态: 'multimodal',
};

const W1_PILOT = {
  'requirement-analyst': {
    mission: '把一句话需求拆成可验收的任务卡：边界、角色、验收口径、风险与不做的部分一次说清。',
    identity: { role: 'requirement-analyst', level: 'senior' },
    model: {
      primary: 'reasoning',
      fallbacks: ['fast', 'high-accuracy'],
      routing_notes: '需求拆解与边界判断用推理；格式化文档可降级到快速。',
    },
    workspace: { isolated: false, mode: 'docs', write_scope: ['docs/requirements/', 'docs/acceptance/'] },
    memory: {
      read: ['task', 'project', 'group', 'patterns'],
      write: ['project', 'group'],
    },
    resource: { cpu_target: 1, memory_target_mb: 1024, max_minutes: 30 },
    quality: { required: ['plan'] },
    input_schema: 'codeforge.task-card/v2',
    output_schema: 'codeforge.product-package/v2',
    escalation: ['需求目标互相冲突', '关键干系人无法确认验收口径', '范围超出预算或档位'],
    evidence: ['需求说明', '验收清单', '边界与不做清单', '待确认问题'],
  },
  'product-manager': {
    mission: '在约束内定义产品方案与优先级，让每个功能都有用户价值、验收标准和不做的理由。',
    identity: { role: 'product-manager', level: 'senior' },
    model: {
      primary: 'reasoning',
      fallbacks: ['fast', 'high-accuracy'],
      routing_notes: '方案权衡与优先级用推理；PRD 整理可降级到快速。',
    },
    workspace: { isolated: false, mode: 'docs', write_scope: ['docs/prd/', 'docs/product/'] },
    memory: {
      read: ['task', 'project', 'group', 'patterns', 'failure-cases'],
      write: ['project', 'group'],
    },
    resource: { cpu_target: 1, memory_target_mb: 1024, max_minutes: 45 },
    quality: { required: ['plan', 'deliver'] },
    input_schema: 'codeforge.task-card/v2',
    output_schema: 'codeforge.product-package/v2',
    escalation: ['优先级冲突导致范围膨胀', '验收标准无法测量', '商业化目标与用户体验冲突'],
    evidence: ['PRD', '优先级与取舍记录', '验收标准', '里程碑'],
  },
  'solution-architect': {
    mission: '把产品方案落成可运行的系统骨架：边界、数据、接口、状态与失败恢复先定，再让实现并行。',
    identity: { role: 'solution-architect', level: 'principal' },
    model: {
      primary: 'reasoning',
      fallbacks: ['coding', 'high-accuracy'],
      routing_notes: '架构权衡与失败模式用推理；接口样例可交给编码模型。',
    },
    workspace: { isolated: true, mode: 'worktree', write_scope: ['docs/adr/', 'docs/architecture/'] },
    memory: {
      read: ['task', 'project', 'group', 'patterns', 'failure-cases'],
      write: ['project', 'group'],
    },
    resource: { cpu_target: 2, memory_target_mb: 4096, max_minutes: 60 },
    quality: { required: ['plan', 'build'] },
    input_schema: 'codeforge.product-package/v2',
    output_schema: 'codeforge.engineering-package/v2',
    escalation: ['关键技术假设无法验证', '架构方案超出预算', '数据或合规约束阻断方案'],
    evidence: ['架构决策记录', '模块与接口清单', '状态与失败恢复方案', '技术风险清单'],
  },
  'devops-engineer': {
    mission: '把代码变成可重复构建、可隔离运行、可回滚发布的环境与流水线，先守住部署安全。',
    identity: { role: 'devops-engineer', level: 'senior' },
    model: {
      primary: 'coding',
      fallbacks: ['reasoning', 'high-accuracy'],
      routing_notes: '流水线与环境实现用编码；安全与回滚权衡升级到推理。',
    },
    workspace: {
      isolated: true,
      mode: 'sandbox',
      write_scope: ['infra/', 'deploy/', 'scripts/', '.github/'],
    },
    memory: {
      read: ['task', 'project', 'group', 'patterns', 'failure-cases'],
      write: ['project', 'group'],
    },
    resource: { cpu_target: 2, memory_target_mb: 4096, max_minutes: 60 },
    quality: { required: ['build', 'test', 'security'] },
    input_schema: 'codeforge.engineering-package/v2',
    output_schema: 'codeforge.engineering-package/v2',
    escalation: ['需要生产权限或密钥', '流水线连续失败', '回滚方案不可验证'],
    evidence: ['构建日志', '环境清单', '流水线配置', '回滚演练记录'],
  },
  'test-automation-engineer': {
    mission: '用可重复的自动化测试描述系统行为，给出可追溯的通过/失败证据，而不是口头保证。',
    identity: { role: 'test-automation-engineer', level: 'senior' },
    model: {
      primary: 'high-accuracy',
      fallbacks: ['coding', 'reasoning'],
      routing_notes: '测试判定要求高准确；测试代码生成可交给编码模型；根因分析升级推理。',
    },
    workspace: { isolated: true, mode: 'sandbox', write_scope: ['tests/', 'test-results/'] },
    memory: {
      read: ['task', 'project', 'group', 'patterns', 'failure-cases'],
      write: ['project', 'group'],
    },
    resource: { cpu_target: 2, memory_target_mb: 4096, max_minutes: 60 },
    quality: { required: ['test', 'security'] },
    input_schema: 'codeforge.engineering-package/v2',
    output_schema: 'codeforge.quality-package/v2',
    escalation: ['关键路径无法自动化', '测试环境不可用', '失败无法复现', '回归范围失控'],
    evidence: ['测试计划', '自动化用例清单', '测试报告', '失败复现记录'],
  },
};

for (const [roleId, pilot] of Object.entries(W1_PILOT)) {
  const member = teamById.get(roleId);
  const row = matrixById.get(roleId);
  if (!member || !row) throw new Error(`missing team/matrix data for ${roleId}`);
  const spec = {
    $schema: '../agent-spec.schema.json',
    schema: 'codeforge.agent-spec/v2',
    version: '2.0.0-draft.1',
    status: 'draft',
    id: member.id,
    name: member.name,
    profession: member.profession,
    group: member.group,
    reports_to: member.reports_to,
    mission: pilot.mission,
    identity: pilot.identity,
    model: pilot.model,
    tools: {
      allow: row.allow,
      deny: row.deny,
      requires_approval: row.requires_approval,
    },
    workspace: pilot.workspace,
    memory: pilot.memory,
    resource: pilot.resource,
    quality: pilot.quality,
    input_schema: pilot.input_schema,
    output_schema: pilot.output_schema,
    escalation: pilot.escalation,
    evidence: pilot.evidence,
    owner: '李临水',
    created_at: '2026-11-23',
    updated_at: '2026-11-23',
  };
  fs.writeFileSync(
    path.join(AGENTS, `${roleId}.spec.json`),
    `${JSON.stringify(spec, null, 2)}\n`,
    'utf8',
  );
}

const specById = new Map();
for (const member of team.members) {
  const file = path.join(AGENTS, `${member.id}.spec.json`);
  if (fs.existsSync(file)) {
    specById.set(member.id, JSON.parse(fs.readFileSync(file, 'utf8')));
  }
}

function modelFor(member) {
  const spec = specById.get(member.id);
  if (spec) return spec.model.primary;
  const row = ledgerById.get(member.id);
  return MODEL_MAP[row?.model_class] ?? 'reasoning';
}

function workspaceFor(member) {
  const spec = specById.get(member.id);
  if (spec) return spec.workspace.mode;
  const isolation = ledgerById.get(member.id)?.isolation ?? '';
  if (isolation.includes('沙箱')) return 'sandbox';
  if (isolation.includes('工作树') && isolation.includes('只读')) return 'worktree-readonly';
  if (isolation.includes('工作树')) return 'worktree';
  if (isolation.includes('只读')) return 'readonly';
  if (isolation.includes('无代码')) return 'none';
  return 'readonly';
}

const agents = team.members.map((member) => {
  const spec = specById.get(member.id);
  const row = ledgerById.get(member.id);
  return {
    id: member.id,
    name_zh: member.name.zh,
    name_en: member.name.en,
    profession_zh: member.profession.zh,
    group: member.group,
    reports_to: member.reports_to,
    role: member.role,
    spec_path: spec ? `specs/agents/${member.id}.spec.json` : null,
    spec_status: spec ? 'draft' : 'pending',
    runtime_ready: false,
    health: 'unknown',
    current_task: null,
    concurrency_allowed: true,
    max_concurrent: 1,
    model_primary: modelFor(member),
    permission_profile: matrixById.get(member.id)?.profile ?? member.profile,
    workspace_mode: workspaceFor(member),
    memory_scope: row?.memory_scope ?? '',
    last_heartbeat: null,
    next_action: spec ? 'M1 pilot eligibility review' : 'author spec in a later wave',
  };
});

const byGroup = {};
for (const agent of agents) {
  byGroup[agent.group] = (byGroup[agent.group] ?? 0) + 1;
}

const registry = {
  schema: 'codeforge.agent-registry/v1',
  registry_version: '1.0.0',
  generated_at: new Date().toISOString(),
  source_team_json: 'team.json',
  agents,
  summary: {
    total: agents.length,
    spec_draft: agents.filter((a) => a.spec_status === 'draft').length,
    spec_active: agents.filter((a) => a.spec_status === 'active').length,
    spec_pending: agents.filter((a) => a.spec_status === 'pending').length,
    runtime_ready: agents.filter((a) => a.runtime_ready).length,
    by_group: byGroup,
  },
  notes:
    'M1 Registry v1：10 份 draft Spec（W0 5 + W1 5），30 份 pending；runtime_ready=false 仍是事实。心跳、任务绑定与真实并发需 M2。',
};

fs.writeFileSync(
  path.join(SPECS, 'agent-registry.v1.json'),
  `${JSON.stringify(registry, null, 2)}\n`,
  'utf8',
);

const MODEL_FALLBACKS = {
  reasoning: ['fast', 'high-accuracy'],
  coding: ['reasoning', 'high-accuracy'],
  'high-accuracy': ['reasoning', 'coding'],
  fast: ['reasoning'],
  multimodal: ['reasoning', 'fast'],
};

const NO_DOWNGRADE_ROLES = [
  'codeforge-team-lead',
  'quality-security-lead',
  'solution-architect',
  'code-reviewer',
  'security-code-auditor',
  'vulnerability-pentester',
  'release-gatekeeper',
  'qa-engineer',
  'test-automation-engineer',
  'performance-engineer',
  'accessibility-reviewer',
  'database-engineer',
];

const roleRoutes = {};
for (const member of team.members) {
  const spec = specById.get(member.id);
  const primary = modelFor(member);
  const ledgerRow = ledgerById.get(member.id);
  roleRoutes[member.id] = {
    primary,
    fallbacks: spec?.model.fallbacks ?? MODEL_FALLBACKS[primary] ?? ['fast'],
    model_class_zh: ledgerRow?.model_class ?? primary,
    spec_status: spec ? 'draft' : 'pending',
    source: spec ? 'agent-spec' : 'upgrade-distribution',
  };
}

const routing = {
  schema: 'codeforge.model-routing/v1',
  version: '1.0.0',
  generated_at: new Date().toISOString(),
  source_ledger: 'upgrade-distribution.csv',
  classes: {
    reasoning: '复杂拆解、权衡、风险判断与架构决策',
    coding: '实现、重构、脚本与流水线',
    'high-accuracy': '审查、测试判定、门禁与安全结论',
    fast: '格式化、摘要、常规编排与文档整理',
    multimodal: '视觉、演示、界面与图像相关评审',
  },
  tier_rules: {
    lite: {
      extra_fallbacks: ['fast'],
      max_retries: 1,
      description: '精简档只补快速兜底，不改变角色主模型。',
    },
    standard: {
      extra_fallbacks: [],
      max_retries: 2,
      description: '标准档按角色主模型执行。',
    },
    full: {
      extra_fallbacks: ['reasoning'],
      max_retries: 3,
      description: '全量档增加推理兜底，但仍不做动态降档。',
    },
  },
  no_downgrade_roles: NO_DOWNGRADE_ROLES,
  default_route: { primary: 'reasoning', fallbacks: ['fast'] },
  role_routes: roleRoutes,
  notes:
    'M1 静态路由：角色 -> 模型类只读映射，tier 只追加兜底，不自动降档。动态打分、成本优化与故障切换在 M3。',
};

fs.writeFileSync(
  path.join(SPECS, 'model-routing.v1.json'),
  `${JSON.stringify(routing, null, 2)}\n`,
  'utf8',
);

console.log(
  JSON.stringify(
    {
      specs: specById.size,
      w1Specs: Object.keys(W1_PILOT).length,
      registry: registry.summary,
      routes: Object.keys(roleRoutes).length,
    },
    null,
    2,
  ),
);