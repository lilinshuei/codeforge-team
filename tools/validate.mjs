import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const failures = [];
const checks = [];

function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const team = readJson(path.join(ROOT, 'team.json'));

check('team.json schema', team.schema === 'codeforge.agent-team/v1', team.schema);
check('团队人数 40', team.members.length === 40, String(team.members.length));
check('主理人唯一', team.members.filter((m) => m.role === 'lead').length === 1, String(team.members.filter((m) => m.role === 'lead').length));
check('四个组', team.groups.length === 4, String(team.groups.length));
check('组员合计 35', team.groups.reduce((n, g) => n + g.members.length, 0) === 35, String(team.groups.reduce((n, g) => n + g.members.length, 0)));

const ids = new Set(team.members.map((m) => m.id));
check('ID 唯一', ids.size === team.members.length, `${ids.size}/${team.members.length}`);
check('汇报对象都存在', team.members.every((m) => m.reports_to === null || ids.has(m.reports_to)));
check('组员汇报给本组组长', team.members.filter((m) => m.role !== 'lead' && !team.groups.some((g) => g.lead === m.id)).every((m) => {
  const g = team.groups.find((x) => x.id === m.group);
  return g && m.reports_to === g.lead;
}));
check('组长向主理人汇报', team.groups.every((g) => {
  const lead = team.members.find((m) => m.id === g.lead);
  return lead && lead.reports_to === team.lead && lead.group === g.id;
}));

for (const f of fs.readdirSync(path.join(ROOT, 'agents'))) {
  if (!f.endsWith('.md')) continue;
  const id = f.replace(/\.md$/, '');
  const raw = fs.readFileSync(path.join(ROOT, 'agents', f), 'utf8');
  check(`角色 ${id} frontmatter`, /^---\r?\n[\s\S]*?\r?\n---\r?\n/.test(raw) && raw.includes(`name: ${id}`));
}

// WorkBuddy
const wb = path.join(ROOT, 'adapters', 'workbuddy');
const wbPlugin = readJson(path.join(wb, '.codebuddy-plugin', 'plugin.json'));
const wbSettings = readJson(path.join(wb, 'settings.json'));
const wbLead = fs.readFileSync(path.join(wb, 'agents', `${wbPlugin.agentName}.md`), 'utf8').match(/^name:\s*(.+)$/m)?.[1]?.trim();
check('WorkBuddy settings.agent', wbSettings.agent === wbPlugin.agentName, wbSettings.agent);
check('WorkBuddy 三处一致', wbSettings.agent === wbPlugin.agentName && wbPlugin.agentName === wbLead, `${wbSettings.agent}/${wbPlugin.agentName}/${wbLead}`);
check('WorkBuddy 40 成员', wbPlugin.members.length === 40, String(wbPlugin.members.length));
check('WorkBuddy 六字段', wbPlugin.members.every((m) => m.id && m.name && m.profession && m.description && m.avatar && m.role));
check('WorkBuddy 41 头像', fs.readdirSync(path.join(wb, 'avatars')).length === 41, String(fs.readdirSync(path.join(wb, 'avatars')).length));

// Claude
const claudeAgents = fs.readdirSync(path.join(ROOT, 'adapters', 'claude', '.claude', 'agents'));
check('Claude 40 子代理', claudeAgents.length === 40, String(claudeAgents.length));
for (const f of claudeAgents) {
  const raw = fs.readFileSync(path.join(ROOT, 'adapters', 'claude', '.claude', 'agents', f), 'utf8');
  const id = f.replace(/\.md$/, '');
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  check(`Claude ${id} name`, Boolean(fm && fm[1].includes(`name: ${id}`)));
  check(`Claude ${id} tools`, Boolean(fm && /^tools:\s*\S+/m.test(fm[1])));
}

// Codex
const codexAgents = fs.readdirSync(path.join(ROOT, 'adapters', 'codex', '.codex', 'agents'));
check('Codex 40 角色', codexAgents.length === 40, String(codexAgents.length));
for (const f of codexAgents) {
  const raw = fs.readFileSync(path.join(ROOT, 'adapters', 'codex', '.codex', 'agents', f), 'utf8');
  const id = f.replace(/\.toml$/, '');
  const required = [`name = "${id}"`, 'description = ', 'developer_instructions = ', 'sandbox_mode = ', 'model_reasoning_effort = '];
  check(`Codex ${id} 必填键`, required.every((k) => raw.includes(k)));
  check(`Codex ${id} 三引号闭合`, (raw.match(/'''/g) || []).length === 2, String((raw.match(/'''/g) || []).length));
}

// 自动判档与新手引导
const intake = fs.readFileSync(path.join(ROOT, 'protocol', 'INTAKE.md'), 'utf8');
check('INTAKE 六维评分', ['范围', '并行工作流', '交付物', '风险', '不确定性', '验证成本'].every((k) => intake.includes(k)));
check('INTAKE 三档阈值', intake.includes('0~5') && intake.includes('6~11') && intake.includes('12~18'));
check('ONBOARDING 存在', fs.existsSync(path.join(ROOT, 'ONBOARDING.md')));
check('team.json 自动判档策略', team.policies.scaling?.mode === 'auto-intake' && team.policies.scaling.tiers.length === 3);

// Qoder / DeepSeek skills
for (const p of ['qoder', 'deepseek']) {
  const skill = path.join(ROOT, 'adapters', p, 'skills', 'codeforge-team');
  const md = fs.readFileSync(path.join(skill, 'SKILL.md'), 'utf8');
  check(`${p} SKILL frontmatter`, /^---\r?\nname: codeforge-team\r?\n/.test(md));
  check(`${p} references 40 角色`, fs.readdirSync(path.join(skill, 'references', 'agents')).length === 40);
  check(`${p} references team.json`, fs.existsSync(path.join(skill, 'references', 'team.json')));
  check(`${p} 自动判档`, md.includes('自动判档') && md.includes('INTAKE.md'));
  check(`${p} ONBOARDING`, fs.existsSync(path.join(skill, 'references', 'ONBOARDING.md')));
  check(`${p} INTAKE 协议`, fs.existsSync(path.join(skill, 'references', 'protocol', 'INTAKE.md')));
}

// DeepSeek team.yaml
const yaml = fs.readFileSync(path.join(ROOT, 'adapters', 'deepseek', 'team.yaml'), 'utf8');
check('DSH team.yaml 40 角色', (yaml.match(/^- role:/gm) || []).length === 40, String((yaml.match(/^- role:/gm) || []).length));
check('DSH team.yaml model/instructions', (yaml.match(/^  model:/gm) || []).length === 40 && (yaml.match(/^  instructions: \|/gm) || []).length === 40);

// Generic
check('Generic 40 角色', fs.readdirSync(path.join(ROOT, 'adapters', 'generic', 'agents')).length === 40);
check('Generic ONBOARDING', fs.existsSync(path.join(ROOT, 'adapters', 'generic', 'ONBOARDING.md')));
check('Generic INTAKE', fs.existsSync(path.join(ROOT, 'adapters', 'generic', 'protocol', 'INTAKE.md')));

// zips
function verifyZip(file) {
  const buf = fs.readFileSync(file);
  const eocd = buf.length - 22;
  check(`${path.basename(file)} EOCD`, buf.readUInt32LE(eocd) === 0x06054b50);
  const count = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  let ok = 0;
  for (let i = 0; i < count; i++) {
    check(`${path.basename(file)} central ${i}`, buf.readUInt32LE(ptr) === 0x02014b50);
    const method = buf.readUInt16LE(ptr + 10);
    const csize = buf.readUInt32LE(ptr + 20);
    const usize = buf.readUInt32LE(ptr + 24);
    const nl = buf.readUInt16LE(ptr + 28);
    const el = buf.readUInt16LE(ptr + 30);
    const cl = buf.readUInt16LE(ptr + 32);
    const lo = buf.readUInt32LE(ptr + 42);
    const lnl = buf.readUInt16LE(lo + 26);
    const lel = buf.readUInt16LE(lo + 28);
    const start = lo + 30 + lnl + lel;
    const raw = buf.subarray(start, start + csize);
    try {
      const out = method === 8 ? zlib.inflateRawSync(raw) : raw;
      if (out.length === usize) ok++;
      else failures.push(`${path.basename(file)} entry ${i} size mismatch`);
    } catch (e) {
      failures.push(`${path.basename(file)} entry ${i} inflate failed: ${e.message}`);
    }
    ptr += 46 + nl + el + cl;
  }
  check(`${path.basename(file)} 解压 ${count}/${count}`, ok === count, `${ok}/${count}`);
}

const dist = path.join(ROOT, 'dist');
for (const f of fs.readdirSync(dist)) {
  if (f.endsWith('.zip')) verifyZip(path.join(dist, f));
}

const summary = {
  checks: checks.length,
  failed: failures.length,
  failures,
  zips: fs.readdirSync(dist).filter((f) => f.endsWith('.zip')).map((f) => ({ file: f, bytes: fs.statSync(path.join(dist, f)).size })),
};
console.log(JSON.stringify(summary, null, 2));
if (failures.length) process.exitCode = 1;
