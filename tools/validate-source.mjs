import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const failures = [];
const checks = [];

function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
}

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
}

function filesUnder(relative) {
  const root = path.join(ROOT, relative);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path.relative(ROOT, full)));
    else out.push(path.relative(ROOT, full).replaceAll('\\', '/'));
  }
  return out;
}

const team = readJson('team.json');
const mirror = readJson('references/team.json');
check('team.json mirrors match', JSON.stringify(team) === JSON.stringify(mirror));
check('team schema', team.schema === 'codeforge.agent-team/v1', team.schema);
check('team version 3.0.0', team.version === '3.0.0', String(team.version));
check('40 roles', team.members.length === 40, String(team.members.length));
check('four groups', team.groups.length === 4, String(team.groups.length));
check('35 specialists', team.groups.reduce((sum, group) => sum + group.members.length, 0) === 35);

const ids = new Set(team.members.map((member) => member.id));
check('unique role ids', ids.size === team.members.length, `${ids.size}/${team.members.length}`);
check('reports_to resolves', team.members.every((member) => member.reports_to === null || ids.has(member.reports_to)));

for (const member of team.members) {
  const runtimeAgent = path.join(ROOT, 'agents', `${member.id}.md`);
  const skillAgent = path.join(ROOT, 'references', 'agents', `${member.id}.md`);
  check(`runtime agent ${member.id}`, fs.existsSync(runtimeAgent));
  check(`skill agent ${member.id}`, fs.existsSync(skillAgent));
  if (fs.existsSync(runtimeAgent) && fs.existsSync(skillAgent)) {
    check(`agent mirror ${member.id}`, fs.readFileSync(runtimeAgent).equals(fs.readFileSync(skillAgent)));
  }
}

for (const relative of ['ONBOARDING.md', ...filesUnder('protocol')]) {
  const runtimeFile = path.join(ROOT, relative);
  const mirrorFile = path.join(ROOT, 'references', relative);
  check(`mirror ${relative}`, fs.existsSync(mirrorFile) && fs.readFileSync(runtimeFile).equals(fs.readFileSync(mirrorFile)));
}

const skill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');
const frontmatter = skill.startsWith('---') ? skill.split('---', 2)[1] : '';
for (const key of ['name:', 'version:', 'author:', 'description:']) {
  check(`SKILL frontmatter ${key}`, frontmatter.includes(key));
}
check('SKILL name', frontmatter.includes('name: codeforge-team'));
check('SKILL version', frontmatter.includes('version: 3.0.0'));

const pkg = readJson('package.json');
check('package version', pkg.version === '3.0.0', pkg.version);
check('package name', pkg.name === 'codeforge-team', pkg.name);

for (const required of ['agents', 'protocol', 'specs', 'tools', 'references/specs', 'references/m4', 'docs/COMPATIBILITY.md', 'docs/COMPATIBILITY.zh-CN.md']) {
  check(`required ${required}`, fs.existsSync(path.join(ROOT, required)));
}

for (const relative of [...filesUnder('specs'), ...filesUnder('references')]) {
  if (!relative.endsWith('.json')) continue;
  try {
    JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
    check(`JSON ${relative}`, true);
  } catch (error) {
    check(`JSON ${relative}`, false, error.message);
  }
}

check('team.json has no email', !/"email"\s*:/.test(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8')));

const scanned = [
  'SKILL.md', 'SECURITY.md', 'CHANGELOG.md', 'ONBOARDING.md', 'team.json', 'package.json',
  'README.md', 'README.zh-CN.md',
  ...filesUnder('agents'), ...filesUnder('protocol'), ...filesUnder('specs'), ...filesUnder('tools'),
  ...filesUnder('references'), ...filesUnder('docs'), ...filesUnder('examples'), ...filesUnder('assets'),
];
const forbidden = /C:\\Users|\/Users\/[A-Za-z0-9._-]|[E-F]:[\\/]|@qq\.com|@gmail\.com|@outlook\.com|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g;
const allowedSuffixes = new Set(['.md', '.json', '.yml', '.yaml', '.svg', '.txt', '.mjs', '.js', '.csv']);
for (const relative of scanned) {
  if (!allowedSuffixes.has(path.extname(relative).toLowerCase())) continue;
  const full = path.join(ROOT, relative);
  const text = fs.readFileSync(full, 'utf8');
  for (const match of text.matchAll(forbidden)) {
    check(`privacy ${relative}`, false, match[0].slice(0, 24));
  }
  const limit = path.basename(relative).includes('context-index') ? 2_000_000 : 400_000;
  check(`size ${relative}`, Buffer.byteLength(text) <= limit, `${Buffer.byteLength(text)} bytes`);
}

console.log(JSON.stringify({ checks: checks.length, failed: failures.length, failures }, null, 2));
if (failures.length) process.exitCode = 1;
