import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checks = [];
const failures = [];

function check(name, ok, detail = '') {
  checks.push({ name, ok });
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
}

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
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

const team = readJson('team.json');
const teamIds = new Set(team.members.map((m) => m.id));
const teamById = new Map(team.members.map((m) => [m.id, m]));

check('team.json 40 人', team.members.length === 40, String(team.members.length));
check('team.json 4 组', team.groups.length === 4, String(team.groups.length));

const toolIds = new Set([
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
]);

const forbiddenInAllow = [
  'deployment.production',
  'secret.read',
  'secret.write',
  'filesystem.bulk_delete',
  'database.admin',
  'database.migration',
  'script.unknown',
  'system.settings_change',
];

const gateIds = new Set(['plan', 'build', 'test', 'security', 'deliver']);

// Schemas
const schemaFiles = [
  'specs/agent-spec.schema.json',
  'specs/agent-registry.schema.json',
  'specs/task-card-v2.schema.json',
  'specs/task-graph.schema.json',
  'specs/state.schema.json',
];
for (const file of schemaFiles) {
  let schema = null;
  try {
    schema = readJson(file);
  } catch (error) {
    check(`${file} JSON`, false, error.message);
    continue;
  }
  check(`${file} $schema`, typeof schema.$schema === 'string');
  check(`${file} $id`, typeof schema.$id === 'string');
  check(`${file} required`, Array.isArray(schema.required) && schema.required.length > 0);
}

const agentSpecSchema = readJson('specs/agent-spec.schema.json');
for (const field of ['id', 'group', 'reports_to', 'model', 'tools', 'workspace', 'memory', 'resource', 'quality', 'evidence']) {
  check(`agent-spec required ${field}`, agentSpecSchema.required.includes(field));
}

// Pilot specs
const pilotIds = [
  'codeforge-team-lead',
  'product-planning-lead',
  'engineering-lead',
  'quality-security-lead',
  'experience-delivery-lead',
];
const pilotSpecs = new Map();
for (const id of pilotIds) {
  let spec = null;
  try {
    spec = readJson(`specs/agents/${id}.spec.json`);
    pilotSpecs.set(id, spec);
  } catch (error) {
    check(`pilot ${id} JSON`, false, error.message);
    continue;
  }
  const member = teamById.get(id);
  check(`pilot ${id} 存在`, Boolean(member));
  check(`pilot ${id} schema`, spec.schema === 'codeforge.agent-spec/v2', spec.schema);
  check(`pilot ${id} status draft`, spec.status === 'draft', spec.status);
  check(`pilot ${id} id 对齐`, spec.id === id, spec.id);
  check(`pilot ${id} group 对齐`, spec.group === member?.group, `${spec.group}/${member?.group}`);
  check(`pilot ${id} reports_to 对齐`, spec.reports_to === member?.reports_to);
  check(`pilot ${id} mission`, typeof spec.mission === 'string' && spec.mission.length >= 20);
  check(`pilot ${id} model`, ['reasoning', 'coding', 'high-accuracy', 'fast', 'multimodal'].includes(spec.model?.primary));
  check(`pilot ${id} workspace mode`, ['none', 'readonly', 'docs', 'worktree', 'worktree-readonly', 'sandbox'].includes(spec.workspace?.mode));
  check(`pilot ${id} resource`, spec.resource?.cpu_target > 0 && spec.resource?.memory_target_mb >= 128 && spec.resource?.max_minutes > 0);
  check(`pilot ${id} quality`, Array.isArray(spec.quality?.required) && spec.quality.required.every((g) => gateIds.has(g)));
  check(`pilot ${id} escalation`, Array.isArray(spec.escalation) && spec.escalation.length > 0);
  check(`pilot ${id} evidence`, Array.isArray(spec.evidence) && spec.evidence.length > 0);

  const allow = new Set(spec.tools?.allow ?? []);
  const deny = new Set(spec.tools?.deny ?? []);
  const approval = new Set(spec.tools?.requires_approval ?? []);
  check(`pilot ${id} 工具集合合法`, [...allow, ...deny, ...approval].every((t) => toolIds.has(t)));
  check(`pilot ${id} 工具无重叠`, [...allow].every((t) => !deny.has(t) && !approval.has(t)) && [...deny].every((t) => !approval.has(t)));
  check(`pilot ${id} 高危不直授`, forbiddenInAllow.every((t) => !allow.has(t)));
}

// Permission matrix
const matrix = readJson('specs/permission-matrix.json');
const matrixById = new Map(matrix.roles.map((r) => [r.role_id, r]));
check('权限矩阵 40 行', matrix.roles.length === 40, String(matrix.roles.length));
check('权限矩阵覆盖 40 人', team.members.every((m) => matrixById.has(m.id)));
check('权限矩阵无多余角色', matrix.roles.every((r) => teamIds.has(r.role_id)));
for (const row of matrix.roles) {
  const allow = new Set(row.allow);
  const deny = new Set(row.deny);
  const approval = new Set(row.requires_approval);
  check(`权限 ${row.role_id} 工具合法`, [...allow, ...deny, ...approval].every((t) => toolIds.has(t)));
  check(`权限 ${row.role_id} 无重叠`, [...allow].every((t) => !deny.has(t) && !approval.has(t)) && [...deny].every((t) => !approval.has(t)));
  check(`权限 ${row.role_id} 高危不直授`, forbiddenInAllow.every((t) => !allow.has(t)));
  check(`权限 ${row.role_id} 有读权限`, allow.has('filesystem.read'));
}
check('权限矩阵工具字典 23 个', matrix.tools.length === 23, String(matrix.tools.length));

// Pilot spec tools equal matrix
for (const [id, spec] of pilotSpecs) {
  const row = matrixById.get(id);
  const normalize = (arr) => JSON.stringify([...arr].sort());
  check(`pilot ${id} 工具与权限矩阵一致`, row && normalize(spec.tools.allow) === normalize(row.allow) && normalize(spec.tools.deny) === normalize(row.deny) && normalize(spec.tools.requires_approval) === normalize(row.requires_approval));
}

// Registry
const registry = readJson('specs/agent-registry.v0.json');
const registryById = new Map(registry.agents.map((a) => [a.id, a]));
check('Registry 40 人', registry.agents.length === 40, String(registry.agents.length));
check('Registry 覆盖 40 人', team.members.every((m) => registryById.has(m.id)));
check('Registry 无多余角色', registry.agents.every((a) => teamIds.has(a.id)));
check('Registry spec_draft=5', registry.summary.spec_draft === 5, String(registry.summary.spec_draft));
check('Registry spec_pending=35', registry.summary.spec_pending === 35, String(registry.summary.spec_pending));
check('Registry runtime_ready=0', registry.summary.runtime_ready === 0, String(registry.summary.runtime_ready));
check('Registry 组人数', registry.summary.by_group['product-planning'] === 10 && registry.summary.by_group['engineering'] === 10 && registry.summary.by_group['quality-security'] === 10 && registry.summary.by_group['experience-delivery'] === 9);
for (const id of pilotIds) {
  const entry = registryById.get(id);
  check(`Registry ${id} spec_path`, entry?.spec_path === `specs/agents/${id}.spec.json`, entry?.spec_path ?? '');
  check(`Registry ${id} spec 文件存在`, entry?.spec_path && fs.existsSync(path.join(ROOT, entry.spec_path)));
}
for (const entry of registry.agents) {
  check(`Registry ${entry.id} runtime_ready=false`, entry.runtime_ready === false);
  check(`Registry ${entry.id} status`, ['pending', 'draft', 'active', 'deprecated'].includes(entry.spec_status));
  check(`Registry ${entry.id} health`, entry.health === 'unknown', entry.health);
  check(`Registry ${entry.id} max_concurrent`, entry.max_concurrent >= 1);
}

// Task card
const card = readJson('specs/examples/task-card.example.json');
check('任务卡 schema', card.schema === 'codeforge.task-card/v2');
check('任务卡 ID', /^CF-\d{4}-\d{3}$/.test(card.task_id), card.task_id);
check('任务卡 tier', ['lite', 'standard', 'full'].includes(card.tier));
const dimSum = Object.values(card.dimensions).reduce((a, b) => a + b, 0);
check('任务卡六维合计', dimSum === card.tier_score, `${dimSum}/${card.tier_score}`);
check('任务卡 full 档阈值', card.tier !== 'full' || (card.tier_score >= 12 && card.tier_score <= 18), String(card.tier_score));
check('任务卡 lead 存在', teamIds.has(card.routing.lead), card.routing.lead);
check('任务卡 agents 存在', card.routing.agents.every((id) => teamIds.has(id)));
check('任务卡 groups 合法', card.routing.groups.every((g) => ['product-planning', 'engineering', 'quality-security', 'experience-delivery'].includes(g)));
check('任务卡 approval 存在', teamIds.has(card.approval.approver), card.approval.approver);
const cardAllowed = new Set(card.permissions.allowed);
const cardDenied = new Set(card.permissions.denied);
const cardApproval = new Set(card.permissions.requires_approval);
check(
  '任务卡权限三组无重叠',
  [...cardAllowed].every((t) => !cardDenied.has(t) && !cardApproval.has(t)) &&
    [...cardDenied].every((t) => !cardApproval.has(t)),
);
check('任务卡高危不直授', forbiddenInAllow.every((t) => !cardAllowed.has(t)));
check('任务卡门禁', card.gates.every((g) => gateIds.has(g)));

// Task graph
const graph = readJson('specs/examples/task-graph.example.json');
check('任务图 schema', graph.schema === 'codeforge.task-graph/v2');
check('任务图 task_id 对齐', graph.task_id === card.task_id);
check('任务图并发上限 <=8', graph.policy.max_concurrency >= 1 && graph.policy.max_concurrency <= 8, String(graph.policy.max_concurrency));
check('任务图节点非空', graph.nodes.length > 0);
const nodeIds = new Set(graph.nodes.map((n) => n.id));
check('任务图节点 ID 唯一', nodeIds.size === graph.nodes.length);
check('任务图 owner 存在', graph.nodes.every((n) => teamIds.has(n.owner_role)));
check('任务图 depends_on 存在', graph.nodes.every((n) => n.depends_on.every((d) => nodeIds.has(d))));
check('任务图 edges 存在', graph.edges.every((e) => nodeIds.has(e.from) && nodeIds.has(e.to)));
check('任务图 gates 合法', graph.nodes.every((n) => n.gates.every((g) => gateIds.has(g))));

const adjacency = new Map([...nodeIds].map((id) => [id, []]));
for (const edge of graph.edges) adjacency.get(edge.from).push(edge.to);
const visiting = new Set();
const visited = new Set();
let cycle = null;
function dfs(id) {
  if (visiting.has(id)) {
    cycle = id;
    return;
  }
  if (visited.has(id)) return;
  visiting.add(id);
  for (const next of adjacency.get(id) ?? []) dfs(next);
  visiting.delete(id);
  visited.add(id);
}
for (const id of nodeIds) dfs(id);
check('任务图无环', cycle === null, cycle ?? '');

// State
const state = readJson('specs/examples/state.example.json');
check('状态 schema', state.schema === 'codeforge.state/v2');
check('状态 task_id 对齐', state.task_id === card.task_id);
check('状态 graph_id 对齐', state.graph_id === graph.graph_id);
check('状态节点覆盖任务图', state.nodes.length === graph.nodes.length && state.nodes.every((n) => nodeIds.has(n.node_id)));
check('状态 next_nodes 合法', state.resume.next_nodes.every((id) => nodeIds.has(id)));
check('状态预算', state.budgets.used_minutes <= state.budgets.max_minutes && state.budgets.used_tokens <= state.budgets.max_tokens);
check('状态 sha256', state.artifacts.every((a) => /^[a-f0-9]{64}$/.test(a.sha256)));
check('状态检查点', state.checkpoints.length > 0 && state.checkpoints.every((c) => c.nodes_done.every((id) => nodeIds.has(id))));

// Baseline
const baseline = readJson('specs/baseline-v1.json');
check('基线已冻结', baseline.status === 'frozen', baseline.status);
check('基线 40 人', baseline.facts.team_members === 40, String(baseline.facts.team_members));
check('基线 5 份 Spec', baseline.facts.agent_specs_v2 === 5, String(baseline.facts.agent_specs_v2));
check('基线 35 份待办', baseline.facts.agent_specs_pending === 35, String(baseline.facts.agent_specs_pending));
check('基线 runtime_ready=0', baseline.facts.runtime_ready_agents === 0);
check('基线能力项 >=14', Object.keys(baseline.capabilities).length >= 14, String(Object.keys(baseline.capabilities).length));
check('基线未测项 >=10', baseline.unmeasured.length >= 10, String(baseline.unmeasured.length));

// Metrics CSV
const metrics = parseCsv(fs.readFileSync(path.join(ROOT, 'specs/metrics-baseline.csv'), 'utf8'));
check('指标行数 >=30', metrics.length >= 30, String(metrics.length));
check('指标 ID 唯一', new Set(metrics.map((m) => m.metric_id)).size === metrics.length);
check('指标列齐全', ['metric_id', 'metric', 'unit', 'formula', 'source', 'owner', 'baseline', 'status'].every((k) => k in (metrics[0] ?? {})));

// Ledger
const ledger = parseCsv(fs.readFileSync(path.join(ROOT, 'upgrade-distribution.csv'), 'utf8'));
check('台账 40 行', ledger.length === 40, String(ledger.length));
check('台账 role_id 唯一', new Set(ledger.map((r) => r.role_id)).size === 40);
const waveCount = ledger.reduce((acc, r) => ({ ...acc, [r.wave]: (acc[r.wave] ?? 0) + 1 }), {});
check('台账波次 5/5/10/10/10', JSON.stringify(waveCount) === JSON.stringify({ W0: 5, W1: 5, W2: 10, W3: 10, W4: 10 }), JSON.stringify(waveCount));
check('台账角色都存在', ledger.every((r) => teamIds.has(r.role_id)));

// Qoder adapter
const qoder = fs.readFileSync(path.join(ROOT, 'specs/qoder-adapter.md'), 'utf8');
check('Qoder 说明 1+4', qoder.includes('1 位负责人 + 1–4 位成员'));
check('Qoder 说明 Runtime-lite', qoder.includes('Runtime-lite'));
check('Qoder 不虚构 40 并发', qoder.includes('40 个原生 Agent 同时在线'));

const summary = {
  checks: checks.length,
  failed: failures.length,
  failures,
};
console.log(JSON.stringify(summary, null, 2));
if (failures.length) process.exitCode = 1;