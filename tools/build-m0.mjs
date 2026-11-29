import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SPECS = path.join(ROOT, 'specs');
const AGENTS = path.join(SPECS, 'agents');

fs.mkdirSync(AGENTS, { recursive: true });

const team = JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));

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
const ledgerById = new Map(ledger.map((r) => [r.role_id, r]));

const TOOL_IDS = [
  'filesystem.read',
  'filesystem.write',
  'filesystem.delete',
  'filesystem.bulk_delete',
  'terminal',
  'git',
  'browser',
  'network',
  'docker',
  'database.read',
  'database.write',
  'database.admin',
  'database.migration',
  'ci',
  'deployment.staging',
  'deployment.production',
  'secret.read',
  'secret.write',
  'script.unknown',
  'system.settings_change',
  'task.dispatch',
  'agent.spawn',
  'quality.gate',
];

const HIGH_RISK = [
  'filesystem.bulk_delete',
  'database.admin',
  'database.migration',
  'deployment.production',
  'secret.read',
  'secret.write',
  'script.unknown',
  'system.settings_change',
];

const noCodeDeny = [
  'filesystem.delete',
  'terminal',
  'git',
  'docker',
  'database.read',
  'database.write',
  'database.admin',
  'database.migration',
  'ci',
  'deployment.staging',
  'deployment.production',
  'secret.read',
  'secret.write',
  'script.unknown',
  'system.settings_change',
  'task.dispatch',
  'agent.spawn',
  'quality.gate',
  'filesystem.bulk_delete',
];

const PROFILES = {
  executive: {
    allow: ['filesystem.read', 'filesystem.write', 'terminal', 'git', 'browser', 'network', 'task.dispatch', 'agent.spawn'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.read',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'quality.gate',
    ],
    requires_approval: [],
  },
  lead: {
    allow: ['filesystem.read', 'filesystem.write', 'terminal', 'git', 'browser', 'network', 'task.dispatch'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.read',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'quality.gate',
      'agent.spawn',
    ],
    requires_approval: [],
  },
  plan: {
    allow: ['filesystem.read', 'filesystem.write', 'browser', 'network'],
    deny: noCodeDeny,
    requires_approval: [],
  },
  research: {
    allow: ['filesystem.read', 'filesystem.write', 'browser', 'network'],
    deny: noCodeDeny,
    requires_approval: [],
  },
  design: {
    allow: ['filesystem.read', 'filesystem.write', 'browser', 'network'],
    deny: noCodeDeny,
    requires_approval: [],
  },
  process: {
    allow: ['filesystem.read', 'filesystem.write', 'browser', 'network'],
    deny: noCodeDeny,
    requires_approval: [],
  },
  analyze: {
    allow: ['filesystem.read', 'filesystem.write', 'terminal', 'browser', 'network', 'database.read'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'git',
      'docker',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
      'quality.gate',
    ],
    requires_approval: [],
  },
  architect: {
    allow: ['filesystem.read', 'filesystem.write', 'terminal', 'git', 'browser', 'network', 'database.read'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
      'quality.gate',
    ],
    requires_approval: [],
  },
  build: {
    allow: ['filesystem.read', 'filesystem.write', 'terminal', 'git', 'browser', 'network'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.read',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
      'quality.gate',
    ],
    requires_approval: [],
  },
  review: {
    allow: ['filesystem.read', 'terminal', 'git', 'browser', 'network', 'database.read'],
    deny: [
      'filesystem.write',
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
      'quality.gate',
    ],
    requires_approval: [],
  },
  verify: {
    allow: ['filesystem.read', 'filesystem.write', 'terminal', 'git', 'browser', 'network', 'database.read'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
      'quality.gate',
    ],
    requires_approval: [],
  },
  gate: {
    allow: ['filesystem.read', 'terminal', 'git', 'browser', 'network', 'quality.gate'],
    deny: [
      'filesystem.write',
      'filesystem.delete',
      'filesystem.bulk_delete',
      'docker',
      'database.read',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.staging',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
    ],
    requires_approval: [],
  },
  doc: {
    allow: ['filesystem.read', 'filesystem.write', 'browser', 'network'],
    deny: noCodeDeny,
    requires_approval: [],
  },
  deliver: {
    allow: ['filesystem.read', 'filesystem.write', 'browser', 'network', 'deployment.staging'],
    deny: [
      'filesystem.delete',
      'filesystem.bulk_delete',
      'terminal',
      'git',
      'docker',
      'database.read',
      'database.write',
      'database.admin',
      'database.migration',
      'ci',
      'deployment.production',
      'secret.read',
      'secret.write',
      'script.unknown',
      'system.settings_change',
      'task.dispatch',
      'agent.spawn',
      'quality.gate',
    ],
    requires_approval: ['deployment.production'],
  },
};

const OVERRIDES = {
  'product-planning-lead': {
    deny: ['terminal', 'git'],
  },
  'engineering-lead': {
    deny: ['filesystem.write'],
  },
  'quality-security-lead': {
    allow: ['quality.gate'],
    deny: ['filesystem.write'],
  },
  'experience-delivery-lead': {
    allow: ['deployment.staging'],
    deny: ['terminal', 'git'],
  },
  'devops-engineer': {
    allow: ['docker', 'ci', 'deployment.staging', 'database.read'],
    requires_approval: [
      'deployment.production',
      'database.migration',
      'script.unknown',
      'filesystem.bulk_delete',
    ],
  },
  'database-engineer': {
    allow: ['database.read', 'database.write'],
    requires_approval: ['database.admin', 'database.migration'],
  },
  'backend-engineer': {
    allow: ['database.read', 'database.write'],
  },
  'api-integrator': {
    requires_approval: ['secret.read'],
  },
  'security-code-auditor': {
    requires_approval: ['secret.read', 'script.unknown'],
  },
  'vulnerability-pentester': {
    allow: ['docker'],
    requires_approval: ['script.unknown'],
  },
  'test-automation-engineer': {
    allow: ['ci'],
  },
  'delivery-manager': {
    requires_approval: ['deployment.production'],
  },
  'website-builder': {
    allow: ['deployment.staging'],
    requires_approval: ['deployment.production'],
  },
  'data-viz-engineer': {
    allow: ['database.read'],
  },
};

function profileFor(member) {
  if (member.id === 'codeforge-team-lead') return 'executive';
  if (member.profile.endsWith('-lead')) return 'lead';
  return member.profile;
}

function resolveTools(member) {
  const base = PROFILES[profileFor(member)] ?? PROFILES.build;
  const override = OVERRIDES[member.id] ?? {};
  const allow = new Set(base.allow);
  const deny = new Set(base.deny);
  const approval = new Set(base.requires_approval);

  for (const tool of override.allow ?? []) {
    allow.add(tool);
    deny.delete(tool);
  }
  for (const tool of override.requires_approval ?? []) {
    approval.add(tool);
    deny.delete(tool);
    allow.delete(tool);
  }
  for (const tool of override.deny ?? []) {
    deny.add(tool);
    allow.delete(tool);
    approval.delete(tool);
  }

  for (const tool of [...allow]) {
    deny.delete(tool);
    approval.delete(tool);
  }
  for (const tool of [...approval]) {
    allow.delete(tool);
    deny.delete(tool);
  }
  for (const tool of [...deny]) {
    allow.delete(tool);
    approval.delete(tool);
  }

  return {
    allow: [...allow].sort(),
    deny: [...deny].sort(),
    requires_approval: [...approval].sort(),
  };
}

const MODEL_MAP = {
  推理: 'reasoning',
  编码: 'coding',
  高准确: 'high-accuracy',
  快速: 'fast',
  多模态: 'multimodal',
};

function modelFor(member) {
  const row = ledgerById.get(member.id);
  return MODEL_MAP[row?.model_class] ?? 'reasoning';
}

function workspaceFor(member, spec) {
  if (spec) return spec.workspace.mode;
  const isolation = ledgerById.get(member.id)?.isolation ?? '';
  if (isolation.includes('沙箱')) return 'sandbox';
  if (isolation.includes('工作树') && isolation.includes('只读')) return 'worktree-readonly';
  if (isolation.includes('工作树')) return 'worktree';
  if (isolation.includes('只读')) return 'readonly';
  if (isolation.includes('无代码')) return 'none';
  return 'readonly';
}

const PILOT = {
  'codeforge-team-lead': {
    mission: '把用户需求转成可验收的任务图，按组织协议派给四位组长，守住范围、预算、风险与最终交付。',
    identity: { role: 'department-director', level: 'principal' },
    model: {
      primary: 'reasoning',
      fallbacks: ['coding', 'fast'],
      routing_notes: '全量档与高风险决策用推理；日常编排可降级到快速。',
    },
    workspace: { isolated: false, mode: 'docs', write_scope: ['state/', 'specs/'] },
    memory: {
      read: ['task', 'project', 'organization', 'failure-cases'],
      write: ['project', 'organization'],
    },
    resource: { cpu_target: 1, memory_target_mb: 1024, max_minutes: 60 },
    quality: { required: ['plan', 'build', 'test', 'security', 'deliver'] },
    input_schema: 'codeforge.task-card/v2',
    output_schema: 'codeforge.delivery-package/v2',
    escalation: [
      '预算或范围超限',
      '跨组依赖阻塞超过 30 分钟',
      '高风险操作需要人类批准',
      '连续两轮修复失败',
    ],
    evidence: ['任务卡', '编队广播', '门禁结论', '交付包', '复盘记录'],
  },
  'product-planning-lead': {
    mission: '把模糊想法变成可验收的产品方案，统一需求、交互、视觉、数据与商业化口径，对产品侧交付负责。',
    identity: { role: 'product-planning-lead', level: 'expert' },
    model: {
      primary: 'reasoning',
      fallbacks: ['fast', 'high-accuracy'],
      routing_notes: '需求拆解与验收口径用推理；文档整理可降级到快速。',
    },
    workspace: { isolated: true, mode: 'docs', write_scope: ['docs/', 'specs/'] },
    memory: {
      read: ['task', 'group', 'project', 'patterns'],
      write: ['group', 'project'],
    },
    resource: { cpu_target: 1, memory_target_mb: 1024, max_minutes: 45 },
    quality: { required: ['plan', 'deliver'] },
    input_schema: 'codeforge.task-card/v2',
    output_schema: 'codeforge.product-package/v2',
    escalation: [
      '需求范围无法收敛',
      '验收口径冲突',
      '关键干系人缺席',
      '产品决策影响预算或合规',
    ],
    evidence: ['PRD/需求文档', '验收清单', '决策记录', '交接单'],
  },
  'engineering-lead': {
    mission: '把产品方案落成可运行、可维护、可回滚的系统，统一架构、代码、数据、接口、跨端与部署口径。',
    identity: { role: 'engineering-lead', level: 'expert' },
    model: {
      primary: 'coding',
      fallbacks: ['reasoning', 'high-accuracy'],
      routing_notes: '实现与重构用编码；架构权衡升级到推理；审查用高准确。',
    },
    workspace: { isolated: true, mode: 'worktree-readonly', write_scope: [] },
    memory: {
      read: ['task', 'group', 'project', 'patterns', 'failure-cases'],
      write: ['group', 'project'],
    },
    resource: { cpu_target: 2, memory_target_mb: 4096, max_minutes: 60 },
    quality: { required: ['build', 'test', 'security'] },
    input_schema: 'codeforge.product-package/v2',
    output_schema: 'codeforge.engineering-package/v2',
    escalation: [
      '架构方案存在不可接受风险',
      '构建或测试连续失败',
      '依赖或环境不可用',
      '需要生产权限',
    ],
    evidence: ['架构决策记录', '变更文件清单', '构建日志', '测试结果', '回滚说明'],
  },
  'quality-security-lead': {
    mission: '用证据决定能不能上线：统一审查、测试、安全、性能、可访问性与发布门禁，守住高危零放行。',
    identity: { role: 'quality-security-lead', level: 'expert' },
    model: {
      primary: 'reasoning',
      fallbacks: ['high-accuracy', 'fast'],
      routing_notes: '风险判断与门禁裁决用推理；批量检查可用高准确/快速。',
    },
    workspace: { isolated: true, mode: 'readonly', write_scope: [] },
    memory: {
      read: ['task', 'group', 'project', 'failure-cases', 'patterns'],
      write: ['group', 'organization'],
    },
    resource: { cpu_target: 2, memory_target_mb: 4096, max_minutes: 45 },
    quality: { required: ['test', 'security', 'deliver'] },
    input_schema: 'codeforge.engineering-package/v2',
    output_schema: 'codeforge.quality-package/v2',
    escalation: [
      '高危漏洞未修复',
      '关键测试缺失或失败',
      '门禁证据不足',
      '需要豁免或生产放行',
    ],
    evidence: ['审查记录', '测试报告', '安全报告', '性能/可访问性报告', '门禁结论'],
  },
  'experience-delivery-lead': {
    mission: '把可运行的系统变成可交付、可传播、可支持的成品，统一 UI、文档、上线、SEO、演示与客户成功。',
    identity: { role: 'experience-delivery-lead', level: 'expert' },
    model: {
      primary: 'fast',
      fallbacks: ['reasoning', 'multimodal'],
      routing_notes: '交付编排与文档用快速；视觉/演示评审用多模态；复杂取舍升级到推理。',
    },
    workspace: { isolated: true, mode: 'docs', write_scope: ['docs/', 'deliverables/'] },
    memory: {
      read: ['task', 'group', 'project', 'patterns'],
      write: ['group', 'project'],
    },
    resource: { cpu_target: 1, memory_target_mb: 2048, max_minutes: 45 },
    quality: { required: ['deliver'] },
    input_schema: 'codeforge.quality-package/v2',
    output_schema: 'codeforge.delivery-package/v2',
    escalation: [
      '上线清单缺失',
      '回滚预案不可执行',
      '客户反馈出现阻断性问题',
      '发布窗口冲突',
    ],
    evidence: ['上线清单', '回滚预案', '文档/演示物料', '客户反馈记录', '交付包'],
  },
};

const matrix = [];
const specsById = new Map();

for (const member of team.members) {
  const tools = resolveTools(member);
  const pilot = PILOT[member.id];
  let spec = null;
  if (pilot) {
    spec = {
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
      tools,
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
      path.join(AGENTS, `${member.id}.spec.json`),
      `${JSON.stringify(spec, null, 2)}\n`,
      'utf8',
    );
    specsById.set(member.id, spec);
  }

  matrix.push({
    role_id: member.id,
    name_zh: member.name.zh,
    name_en: member.name.en,
    group: member.group,
    profile: profileFor(member),
    declared_profile: member.profile,
    allow: tools.allow,
    deny: tools.deny,
    requires_approval: tools.requires_approval,
  });
}

const permissionMatrix = {
  schema: 'codeforge.permission-matrix/v1',
  generated_at: new Date().toISOString(),
  source_team_json: 'team.json',
  tools: TOOL_IDS,
  high_risk: HIGH_RISK,
  roles: matrix,
};

fs.writeFileSync(
  path.join(SPECS, 'permission-matrix.json'),
  `${JSON.stringify(permissionMatrix, null, 2)}\n`,
  'utf8',
);

const csvEscape = (value) => `"${String(value).replace(/"/g, '""')}"`;
const csvLines = [
  ['role_id', 'name_zh', 'group', 'profile', 'declared_profile', 'allow', 'deny', 'requires_approval'].map(csvEscape).join(','),
  ...matrix.map((row) =>
    [
      row.role_id,
      row.name_zh,
      row.group,
      row.profile,
      row.declared_profile,
      row.allow.join('|'),
      row.deny.join('|'),
      row.requires_approval.join('|'),
    ]
      .map(csvEscape)
      .join(','),
  ),
];
fs.writeFileSync(path.join(SPECS, 'permission-matrix.csv'), `\uFEFF${csvLines.join('\r\n')}\r\n`, 'utf8');

const agents = team.members.map((member) => {
  const spec = specsById.get(member.id);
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
    permission_profile: member.profile,
    workspace_mode: workspaceFor(member, spec),
    memory_scope: row?.memory_scope ?? '',
    last_heartbeat: null,
    next_action: spec ? 'M1 review + pilot task' : 'M1 author spec',
  };
});

const byGroup = {};
for (const agent of agents) {
  byGroup[agent.group] = (byGroup[agent.group] ?? 0) + 1;
}

const registry = {
  schema: 'codeforge.agent-registry/v1',
  registry_version: '0.1.0',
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
    'M0 仅建立 Registry schema 与 40 人投影；runtime_ready=false 是事实，M1 才接入健康心跳、任务绑定和并发许可。',
};

fs.writeFileSync(
  path.join(SPECS, 'agent-registry.v0.json'),
  `${JSON.stringify(registry, null, 2)}\n`,
  'utf8',
);

console.log(
  JSON.stringify(
    {
      agents: agents.length,
      specs: specsById.size,
      permissionRoles: matrix.length,
      summary: registry.summary,
    },
    null,
    2,
  ),
);