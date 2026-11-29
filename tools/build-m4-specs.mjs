import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SPECS = path.join(ROOT, 'specs');
const M4 = path.join(SPECS, 'm4');
const M4_AGENTS = path.join(M4, 'agents');
const DATE = '2026-11-24';
const VERSION = '2.1.0-draft.1';

const MODEL_MAP = {
  推理: 'reasoning',
  编码: 'coding',
  高准确: 'high-accuracy',
  快速: 'fast',
  多模态: 'multimodal',
};

const FALLBACKS = {
  reasoning: ['fast', 'high-accuracy'],
  coding: ['reasoning', 'high-accuracy'],
  'high-accuracy': ['coding', 'reasoning'],
  fast: ['reasoning', 'multimodal'],
  multimodal: ['reasoning', 'fast'],
};

const PRINCIPAL_ROLES = new Set([
  'database-engineer',
  'security-code-auditor',
  'vulnerability-pentester',
  'performance-engineer',
  'accessibility-reviewer',
]);

const WRITE_SCOPE = {
  'frontend-engineer': ['src/frontend/', 'tests/frontend/'],
  'backend-engineer': ['src/backend/', 'tests/backend/'],
  'fullstack-prototyper': ['prototype/', 'docs/prototype/'],
  'database-engineer': ['db/', 'migrations/', 'docs/data/'],
  'api-integrator': ['src/integrations/', 'docs/api/'],
  'crossplatform-engineer': ['src/crossplatform/', 'docs/platforms/'],
  'website-builder': ['site/', 'tests/site/'],
  'code-reviewer': ['docs/review/'],
  'security-code-auditor': ['docs/security/'],
  'release-gatekeeper': ['docs/release-gate/'],
  'ux-researcher': ['docs/research/'],
  'interaction-designer': ['docs/interaction/'],
  'visual-designer': ['docs/design/'],
  'market-researcher': ['docs/market/'],
  'product-analyst': ['docs/analytics/'],
  'monetization-strategist': ['docs/monetization/'],
  'agile-coach': ['docs/delivery-plan/'],
  'refactoring-engineer': ['src/', 'tests/'],
  'qa-engineer': ['tests/', 'test-results/'],
  'performance-engineer': ['tests/performance/', 'docs/performance/'],
  'vulnerability-pentester': ['security-tests/', 'docs/pentest/'],
  'accessibility-reviewer': ['tests/accessibility/', 'docs/accessibility/'],
  'ui-implementation-engineer': ['src/ui/', 'tests/ui/'],
  'creative-motion-engineer': ['src/motion/', 'tests/motion/'],
  'data-viz-engineer': ['src/charts/', 'tests/charts/'],
  'technical-writer': ['docs/'],
  'delivery-manager': ['docs/release/'],
  'seo-growth-engineer': ['docs/seo/', 'site/seo/'],
  'presentation-designer': ['docs/presentation/'],
  'customer-success-engineer': ['docs/support/'],
};

const GATES = {
  'frontend-engineer': ['build', 'test'],
  'backend-engineer': ['build', 'test', 'security'],
  'fullstack-prototyper': ['build', 'test'],
  'database-engineer': ['build', 'test', 'security'],
  'api-integrator': ['build', 'test', 'security'],
  'crossplatform-engineer': ['build', 'test'],
  'website-builder': ['build', 'test'],
  'code-reviewer': ['test', 'security'],
  'security-code-auditor': ['test', 'security'],
  'release-gatekeeper': ['test', 'security', 'deliver'],
  'ux-researcher': ['plan'],
  'interaction-designer': ['plan'],
  'visual-designer': ['plan', 'deliver'],
  'market-researcher': ['plan'],
  'product-analyst': ['plan', 'test'],
  'monetization-strategist': ['plan'],
  'agile-coach': ['plan', 'deliver'],
  'refactoring-engineer': ['build', 'test'],
  'qa-engineer': ['test', 'security'],
  'performance-engineer': ['test', 'security'],
  'vulnerability-pentester': ['test', 'security'],
  'accessibility-reviewer': ['test', 'deliver'],
  'ui-implementation-engineer': ['build', 'test', 'deliver'],
  'creative-motion-engineer': ['build', 'test', 'deliver'],
  'data-viz-engineer': ['build', 'test', 'deliver'],
  'technical-writer': ['deliver'],
  'delivery-manager': ['deliver'],
  'seo-growth-engineer': ['build', 'deliver'],
  'presentation-designer': ['deliver'],
  'customer-success-engineer': ['deliver'],
};

const ESCALATION = {
  'frontend-engineer': ['接口契约与页面状态不一致', '无障碍或性能预算无法满足', '关键异步状态或错误处理缺失'],
  'backend-engineer': ['服务契约或数据模型冲突', '数据库迁移无法安全回滚', '安全要求超出授权范围'],
  'fullstack-prototyper': ['原型关键假设无法验证', '范围膨胀超出原型目标', '外部集成阻塞核心流程'],
  'database-engineer': ['迁移或回滚未经验证', '存在数据完整性风险', '查询性能无法达到预算'],
  'api-integrator': ['供应商契约或限流未知', '鉴权或密钥处理不明确', '变更可能破坏兼容性'],
  'crossplatform-engineer': ['目标平台能力存在缺口', '构建矩阵出现阻断失败', '平台政策或合规要求冲突'],
  'website-builder': ['SEO、无障碍或性能预算不达标', '域名或部署配置阻塞', '内容或素材授权不明确'],
  'code-reviewer': ['发现高风险缺陷', '变更上下文不足', '作者与审查结论无法收敛'],
  'security-code-auditor': ['发现高危或敏感信息泄露', '需要授权范围外动作', '证据不足以支持安全结论'],
  'release-gatekeeper': ['门禁证据缺失', '高危问题未关闭', '豁免未签字或超出权限'],
  'ux-researcher': ['隐私授权或同意缺失', '样本偏差影响结论', '研究发现互相冲突'],
  'interaction-designer': ['关键流程无法完成', '无障碍要求冲突', '页面或错误状态未定义'],
  'visual-designer': ['品牌与可访问性冲突', '素材授权不明确', '多模态评审证据缺失'],
  'market-researcher': ['关键来源不可靠', '涉及隐私或合规风险', '结论与证据冲突'],
  'product-analyst': ['指标定义存在歧义', '数据质量不足', '分析涉及隐私或敏感数据'],
  'monetization-strategist': ['定价或策略违反平台规则', '单位经济假设无证据', '方案可能损害用户利益'],
  'agile-coach': ['依赖成环或关键路径失控', '容量被过度承诺', '范围变更未经批准'],
  'refactoring-engineer': ['行为可能发生变化', '测试覆盖不足', '回滚点不可执行'],
  'qa-engineer': ['缺陷无法稳定复现', '测试环境不可用', '验收标准存在歧义'],
  'performance-engineer': ['压测可能影响生产', '瓶颈根因无法确认', 'SLO 或资源预算被突破'],
  'vulnerability-pentester': ['书面授权或范围缺失', '发现高危漏洞', '验证动作可能损坏数据'],
  'accessibility-reviewer': ['存在阻断级无障碍问题', '设备矩阵无法覆盖', '标准要求互相冲突'],
  'ui-implementation-engineer': ['设计令牌或视觉还原不一致', '出现视觉回归', '关键无障碍检查失败'],
  'creative-motion-engineer': ['动效性能预算超标', '缺少减少动态效果支持', '目标浏览器兼容性失败'],
  'data-viz-engineer': ['数据源或口径不一致', '图表编码可能误导', '可访问性检查失败'],
  'technical-writer': ['文档与代码或报告冲突', '内容包含敏感信息', '操作步骤无法复现'],
  'delivery-manager': ['发布门禁未通过', '回滚预案未演练', '需要生产权限或密钥'],
  'seo-growth-engineer': ['优化动作违反平台政策', '存在索引或品牌风险', '效果测量数据缺失'],
  'presentation-designer': ['数据或来源与讲稿不一致', '内容涉及敏感信息', '叙事与受众目标冲突'],
  'customer-success-engineer': ['用户影响范围较大', '承诺超出交付能力', '出现隐私或安全投诉'],
};

const GROUP_PACKAGE = {
  'product-planning': {
    input: 'codeforge.task-card/v2',
    output: 'codeforge.product-package/v2',
    evidence: ['任务卡', '方案文档', '验收口径', '来源或证据清单', '遗留问题'],
  },
  engineering: {
    input: 'codeforge.product-package/v2',
    output: 'codeforge.engineering-package/v2',
    evidence: ['实现变更', '构建或测试日志', '接口或运行证据', '已知限制', '回滚说明'],
  },
  'quality-security': {
    input: 'codeforge.engineering-package/v2',
    output: 'codeforge.quality-package/v2',
    evidence: ['检查或测试记录', '发现清单', '风险分级', '复测结果', '门禁结论'],
  },
  'experience-delivery': {
    input: 'codeforge.engineering-package/v2',
    output: 'codeforge.delivery-package/v2',
    evidence: ['交付物', '预览或运行证据', '验收记录', '发布或使用说明', '遗留风险'],
  },
};

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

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
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((value) => value.length > 0)) rows.push(row);
  const [header, ...body] = rows;
  return body.map((cells) => Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ''])));
}

function extractSection(markdown, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = markdown.match(new RegExp(`##\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=\\n##\\s+|$)`));
  return match ? match[1].trim() : '';
}

function extractMission(markdown, member) {
  const section = extractSection(markdown, '角色');
  const paragraph = section.split(/\n\s*\n/).find((line) => line.trim().length >= 20);
  if (paragraph) return paragraph.replace(/\s+/g, ' ').trim();
  return `围绕${member.profession.zh}职责交付可验证的专业产出，遵守任务卡、权限矩阵与组长验收口径。`;
}

function extractEscalation(markdown, group, roleId) {
  if (ESCALATION[roleId]) return ESCALATION[roleId];
  const section = extractSection(markdown, '质量红线');
  const lines = section
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter(Boolean);
  if (lines.length > 0) return lines.slice(0, 4);
  const defaults = {
    'product-planning': ['关键事实或来源不足', '验收口径无法测量', '范围或优先级发生冲突'],
    engineering: ['接口或数据契约不明确', '关键实现无法验证', '变更超出授权范围'],
    'quality-security': ['发现高风险问题', '证据不足以支持结论', '需要授权范围外动作'],
    'experience-delivery': ['交付物无法验收', '发布或回滚条件不满足', '用户影响超出预期'],
  };
  return defaults[group];
}

function extractEvidence(markdown, group) {
  const section = extractSection(markdown, '交付模板');
  const labels = section
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter((line) => /^【.+】$/.test(line) === false && line.includes('：'))
    .map((line) => line.split('：')[0].trim())
    .filter(Boolean);
  if (labels.length > 0) return labels.slice(0, 7);
  return GROUP_PACKAGE[group].evidence;
}

function workspaceFor(roleId, isolation) {
  let mode = 'docs';
  if (isolation.includes('沙箱') || isolation.includes('隔离')) mode = 'sandbox';
  else if (isolation.includes('工作树') && isolation.includes('只读')) mode = 'worktree-readonly';
  else if (isolation.includes('工作树')) mode = 'worktree';
  else if (isolation.includes('只读') && !WRITE_SCOPE[roleId]) mode = 'readonly';
  else if (isolation.includes('无代码')) mode = 'docs';
  return {
    isolated: mode === 'worktree' || mode === 'worktree-readonly' || mode === 'sandbox',
    mode,
    write_scope: WRITE_SCOPE[roleId] ?? ['docs/'],
  };
}

function resourceFor(workspace, model) {
  if (workspace.mode === 'sandbox' || workspace.mode === 'worktree') {
    return { cpu_target: 2, memory_target_mb: 4096, max_minutes: 60 };
  }
  if (model === 'multimodal') {
    return { cpu_target: 1, memory_target_mb: 2048, max_minutes: 45 };
  }
  return { cpu_target: 1, memory_target_mb: 1024, max_minutes: 45 };
}

function memoryFor(group) {
  if (group === 'quality-security') {
    return {
      read: ['task', 'project', 'group', 'patterns', 'failure-cases'],
      write: ['project', 'group', 'failure-cases'],
    };
  }
  if (group === 'engineering') {
    return {
      read: ['task', 'project', 'group', 'patterns', 'failure-cases'],
      write: ['project', 'group'],
    };
  }
  return {
    read: ['task', 'project', 'group', 'patterns'],
    write: ['project', 'group'],
  };
}

function unique(values) {
  return [...new Set(values)];
}

const team = readJson(path.join(ROOT, 'team.json'));
const matrix = readJson(path.join(SPECS, 'permission-matrix.json'));
const registryV1 = readJson(path.join(SPECS, 'agent-registry.v1.json'));
const routingV2 = readJson(path.join(SPECS, 'model-routing.v2.json'));
const ledger = parseCsv(fs.readFileSync(path.join(ROOT, 'upgrade-distribution.csv'), 'utf8'));
const matrixById = new Map(matrix.roles.map((row) => [row.role_id, row]));
const registryById = new Map(registryV1.agents.map((agent) => [agent.id, agent]));
const ledgerById = new Map(ledger.map((row) => [row.role_id, row]));
const teamById = new Map(team.members.map((member) => [member.id, member]));

fs.mkdirSync(M4_AGENTS, { recursive: true });

const agentSpecSchema = readJson(path.join(SPECS, 'agent-spec.schema.json'));
agentSpecSchema.$id = 'https://codeforge.local/schemas/agent-spec.v2.m4.json';
agentSpecSchema.title = 'CodeForge Agent Specification v2 (M4 compatibility)';
agentSpecSchema.description = `${agentSpecSchema.description} M4 副本仅补充 $schema 属性，保持 M0 原 schema 与镜像冻结。`;
agentSpecSchema.properties = {
  $schema: { type: 'string' },
  ...agentSpecSchema.properties,
};
writeJson(path.join(M4, 'agent-spec.v2.schema.json'), agentSpecSchema);

const registrySchema = readJson(path.join(SPECS, 'agent-registry.schema.json'));
registrySchema.$id = 'https://codeforge.local/schemas/agent-registry.v2.json';
registrySchema.title = 'CodeForge Agent Registry v2';
registrySchema.description = 'M4 的 40/40 draft Spec 运行时投影；runtime_ready 仍为 0，不代表真实运行。';
registrySchema.properties.schema.const = 'codeforge.agent-registry/v2';
writeJson(path.join(M4, 'agent-registry.v2.schema.json'), registrySchema);

const generated = [];
const specById = new Map();
for (const member of team.members) {
  const oldEntry = registryById.get(member.id);
  if (!oldEntry) throw new Error(`missing M1 registry entry: ${member.id}`);
  if (oldEntry.spec_status === 'draft') {
    const spec = readJson(path.join(ROOT, oldEntry.spec_path));
    specById.set(member.id, spec);
    continue;
  }

  const roleId = member.id;
  const row = matrixById.get(roleId);
  const ledgerRow = ledgerById.get(roleId);
  if (!row || !ledgerRow) throw new Error(`missing matrix/ledger row: ${roleId}`);
  if (!WRITE_SCOPE[roleId]) throw new Error(`missing write scope: ${roleId}`);
  if (!GATES[roleId]) throw new Error(`missing gates: ${roleId}`);

  const promptFile = path.join(ROOT, 'agents', `${roleId}.md`);
  const markdown = fs.readFileSync(promptFile, 'utf8');
  const primary = MODEL_MAP[ledgerRow.model_class] ?? routingV2.role_routes[roleId]?.primary ?? 'reasoning';
  const workspace = workspaceFor(roleId, ledgerRow.isolation);
  const groupPackage = GROUP_PACKAGE[member.group];
  const spec = {
    $schema: '../agent-spec.v2.schema.json',
    schema: 'codeforge.agent-spec/v2',
    version: VERSION,
    status: 'draft',
    id: roleId,
    name: member.name,
    profession: member.profession,
    group: member.group,
    reports_to: member.reports_to,
    mission: extractMission(markdown, member),
    identity: {
      role: roleId,
      level: PRINCIPAL_ROLES.has(roleId) ? 'principal' : 'senior',
    },
    model: {
      primary,
      fallbacks: unique(FALLBACKS[primary] ?? ['fast']).filter((value) => value !== primary),
      routing_notes: `${ledgerRow.model_class}为主模型；fallback 必须记录原因，关键角色不得静默降档。`,
    },
    tools: {
      allow: row.allow,
      deny: row.deny,
      requires_approval: row.requires_approval,
    },
    workspace,
    memory: memoryFor(member.group),
    resource: resourceFor(workspace, primary),
    quality: { required: GATES[roleId] },
    input_schema: groupPackage.input,
    output_schema: groupPackage.output,
    escalation: extractEscalation(markdown, member.group, roleId),
    evidence: extractEvidence(markdown, member.group),
    owner: '李临水',
    created_at: DATE,
    updated_at: DATE,
  };
  const rel = `specs/m4/agents/${roleId}.spec.json`;
  writeJson(path.join(ROOT, rel), spec);
  specById.set(roleId, spec);
  generated.push({ role_id: roleId, path: rel, sha256: sha256(path.join(ROOT, rel)) });
}

if (specById.size !== 40) throw new Error(`expected 40 specs, found ${specById.size}`);
if (generated.length !== 30) throw new Error(`expected 30 generated specs, found ${generated.length}`);

const agents = team.members.map((member) => {
  const base = registryById.get(member.id);
  const spec = specById.get(member.id);
  const specPath = base.spec_status === 'draft' ? base.spec_path : `specs/m4/agents/${member.id}.spec.json`;
  return {
    ...base,
    spec_path: specPath,
    spec_status: 'draft',
    runtime_ready: false,
    health: 'unknown',
    current_task: null,
    concurrency_allowed: true,
    max_concurrent: 1,
    model_primary: spec.model.primary,
    workspace_mode: spec.workspace.mode,
    next_action: 'M4 runtime binding, real metering and sandbox evidence pending',
  };
});

const byGroup = {};
for (const agent of agents) byGroup[agent.group] = (byGroup[agent.group] ?? 0) + 1;

const registryV2 = {
  schema: 'codeforge.agent-registry/v2',
  registry_version: '2.0.0',
  generated_at: new Date().toISOString(),
  source_team_json: 'team.json',
  agents,
  summary: {
    total: agents.length,
    spec_draft: agents.filter((agent) => agent.spec_status === 'draft').length,
    spec_active: agents.filter((agent) => agent.spec_status === 'active').length,
    spec_pending: agents.filter((agent) => agent.spec_status === 'pending').length,
    runtime_ready: agents.filter((agent) => agent.runtime_ready).length,
    by_group: byGroup,
  },
  notes: 'M4 Registry v2：40/40 draft Spec；M1 Registry v1 保持 10/30 历史快照。runtime_ready=false，health=unknown，不代表真实运行。',
};
writeJson(path.join(SPECS, 'agent-registry.v2.json'), registryV2);

const roleRoutes = {};
for (const member of team.members) {
  const spec = specById.get(member.id);
  const ledgerRow = ledgerById.get(member.id);
  roleRoutes[member.id] = {
    primary: spec.model.primary,
    fallbacks: spec.model.fallbacks,
    model_class_zh: ledgerRow.model_class,
    spec_status: 'draft',
    source: 'agent-spec',
  };
}

const routingV3 = {
  ...routingV2,
  schema: 'codeforge.model-routing/v3',
  version: '2.1.0',
  milestone: 'M4',
  generated_at: new Date().toISOString(),
  source: 'specs/m4/ + specs/agents/ + upgrade-distribution.csv',
  role_routes: roleRoutes,
  notes: 'M4 路由 v3：40/40 角色均由 Agent Spec 提供主模型与 fallback；动态规则沿用 v2，runtime_ready 仍为 0。',
};
writeJson(path.join(SPECS, 'model-routing.v3.json'), routingV3);

const sourceFiles = [
  'team.json',
  'upgrade-distribution.csv',
  'specs/agent-spec.schema.json',
  'specs/permission-matrix.json',
  'specs/agent-registry.v1.json',
  'specs/model-routing.v2.json',
  ...team.members.map((member) => `agents/${member.id}.md`),
];
const manifest = {
  schema: 'codeforge.m4-spec-manifest/v1',
  generated_at: new Date().toISOString(),
  milestone: 'M4',
  work_package: 'WP-M4-02',
  counts: {
    team_roles: 40,
    m1_specs_reused: 10,
    m4_specs_generated: generated.length,
    total_specs: specById.size,
    runtime_ready: 0,
  },
  outputs: {
    specs: 'specs/m4/agents/',
    agent_spec_schema: 'specs/m4/agent-spec.v2.schema.json',
    registry: 'specs/agent-registry.v2.json',
    registry_schema: 'specs/m4/agent-registry.v2.schema.json',
    routing: 'specs/model-routing.v3.json',
  },
  source_files: sourceFiles.map((file) => ({ path: file, sha256: sha256(path.join(ROOT, file)) })),
  generated_specs: generated,
  boundaries: [
    'M1 specs/agents/ remains 10 files and is not rewritten.',
    'M1 Registry v1 and routing v2 remain historical snapshots.',
    'Qoder 27-file M1 mirror and adapters/dist are not modified by this builder.',
    '40/40 draft Spec does not imply 40 active agents or runtime_ready=40.',
  ],
};
writeJson(path.join(M4, 'spec-manifest.json'), manifest);

console.log(JSON.stringify({
  ok: true,
  generated_specs: generated.length,
  total_specs: specById.size,
  registry: 'specs/agent-registry.v2.json',
  routing: 'specs/model-routing.v3.json',
  runtime_ready: 0,
}, null, 2));
