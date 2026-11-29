import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REGISTRY_FILE = path.join(ROOT, 'specs', 'agent-registry.v1.json');
const team = JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));
const registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
const matrix = JSON.parse(fs.readFileSync(path.join(ROOT, 'specs', 'permission-matrix.json'), 'utf8'));
const routing = JSON.parse(fs.readFileSync(path.join(ROOT, 'specs', 'model-routing.v1.json'), 'utf8'));
const matrixById = new Map(matrix.roles.map((row) => [row.role_id, row]));

const drift = [];
const warnings = [];

if (registry.schema !== 'codeforge.agent-registry/v1') drift.push('registry schema mismatch');
if (registry.agents.length !== 40) drift.push(`registry has ${registry.agents.length} agents, expected 40`);
if (new Set(registry.agents.map((agent) => agent.id)).size !== registry.agents.length) {
  drift.push('duplicate agent ids in registry');
}

const teamById = new Map(team.members.map((member) => [member.id, member]));
const registryById = new Map(registry.agents.map((agent) => [agent.id, agent]));
for (const member of team.members) {
  const agent = registryById.get(member.id);
  if (!agent) {
    drift.push(`missing registry entry: ${member.id}`);
    continue;
  }
  if (agent.name_zh !== member.name.zh) drift.push(`${member.id}: name_zh drift`);
  if (agent.name_en !== member.name.en) drift.push(`${member.id}: name_en drift`);
  if (agent.group !== member.group) drift.push(`${member.id}: group drift`);
  if (agent.reports_to !== member.reports_to) drift.push(`${member.id}: reports_to drift`);
  if (agent.role !== member.role) drift.push(`${member.id}: role drift`);
  const row = matrixById.get(member.id);
  if (!row) drift.push(`${member.id}: missing permission row`);
  else if (agent.permission_profile !== row.profile) drift.push(`${member.id}: permission_profile drift`);
  const route = routing.role_routes[member.id];
  if (!route) drift.push(`${member.id}: missing model route`);
  else if (agent.model_primary !== route.primary) drift.push(`${member.id}: model_primary drift`);
  const specFile = path.join(ROOT, 'specs', 'agents', `${member.id}.spec.json`);
  if (agent.spec_status === 'draft') {
    if (!fs.existsSync(specFile)) drift.push(`${member.id}: draft but spec file missing`);
  } else if (agent.spec_status === 'pending') {
    if (fs.existsSync(specFile)) drift.push(`${member.id}: pending but spec file exists`);
  }
  if (agent.runtime_ready !== false) drift.push(`${member.id}: runtime_ready must be false in M1`);
  if (agent.max_concurrent !== 1) drift.push(`${member.id}: max_concurrent must be 1 in M1`);
  if (agent.health !== 'unknown') drift.push(`${member.id}: health must be unknown before M2`);
}

for (const agent of registry.agents) {
  if (!teamById.has(agent.id)) drift.push(`extra registry entry: ${agent.id}`);
  if (agent.spec_path && !fs.existsSync(path.join(ROOT, agent.spec_path))) {
    drift.push(`${agent.id}: spec_path missing on disk`);
  }
}

const actual = {
  total: registry.agents.length,
  draft: registry.agents.filter((agent) => agent.spec_status === 'draft').length,
  active: registry.agents.filter((agent) => agent.spec_status === 'active').length,
  pending: registry.agents.filter((agent) => agent.spec_status === 'pending').length,
  runtime_ready: registry.agents.filter((agent) => agent.runtime_ready).length,
};
if (registry.summary.total !== actual.total) drift.push('summary.total drift');
if (registry.summary.spec_draft !== actual.draft) drift.push('summary.spec_draft drift');
if (registry.summary.spec_active !== actual.active) drift.push('summary.spec_active drift');
if (registry.summary.spec_pending !== actual.pending) drift.push('summary.spec_pending drift');
if (registry.summary.runtime_ready !== actual.runtime_ready) drift.push('summary.runtime_ready drift');
if (actual.draft !== 10) warnings.push(`M1 expected 10 draft specs, found ${actual.draft}`);
if (actual.pending !== 30) warnings.push(`M1 expected 30 pending specs, found ${actual.pending}`);

const result = {
  ok: drift.length === 0,
  registry: 'specs/agent-registry.v1.json',
  checked: registry.agents.length,
  actual,
  drift,
  warnings,
};
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;