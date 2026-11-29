import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const failures = [];
let checks = 0;

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

function sha256(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
}

function check(name, ok, detail) {
  checks += 1;
  if (!ok) failures.push({ name, detail });
}

function sameSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported schema ref: ${ref}`);
  return ref.slice(2).split('/').reduce((value, key) => value?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], root);
}

function matchesType(value, type) {
  if (type === 'null') return value === null;
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'integer') return Number.isInteger(value);
  return true;
}

function validateSchema(value, schema, root, location, errors) {
  if (!schema || typeof schema !== 'object') return;
  if (schema.$ref) {
    validateSchema(value, resolveRef(root, schema.$ref), root, location, errors);
    return;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push(`${location}: expected ${types.join('|')}`);
      return;
    }
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    errors.push(`${location}: const mismatch`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${location}: enum mismatch`);
  }
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) errors.push(`${location}: too short`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${location}: pattern mismatch`);
    if (schema.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) errors.push(`${location}: invalid date`);
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${location}: invalid date-time`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) errors.push(`${location}: below minimum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errors.push(`${location}: too few items`);
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      errors.push(`${location}: duplicate items`);
    }
    if (schema.items) {
      value.forEach((item, index) => validateSchema(item, schema.items, root, `${location}[${index}]`, errors));
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${location}: missing ${key}`);
    }
    const properties = schema.properties ?? {};
    for (const [key, item] of Object.entries(value)) {
      if (properties[key]) validateSchema(item, properties[key], root, `${location}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${location}: unexpected ${key}`);
    }
  }
}

function validateWithSchema(name, value, schema) {
  const errors = [];
  validateSchema(value, schema, schema, '$', errors);
  check(name, errors.length === 0, errors.join(' | '));
  return errors;
}

const team = readJson('team.json');
const matrix = readJson('specs/permission-matrix.json');
const manifest = readJson('specs/m4/spec-manifest.json');
const registryV1 = readJson('specs/agent-registry.v1.json');
const registryV2 = readJson('specs/agent-registry.v2.json');
const routingV2 = readJson('specs/model-routing.v2.json');
const routingV3 = readJson('specs/model-routing.v3.json');
const specSchema = readJson('specs/m4/agent-spec.v2.schema.json');
const registrySchema = readJson('specs/m4/agent-registry.v2.schema.json');
const handoff = readJson('handoff/HANDOFF.json');
const mirror = readJson('adapters/qoder/skills/codeforge-team/references/specs/index.json');
const matrixById = new Map(matrix.roles.map((row) => [row.role_id, row]));
const registryV1ById = new Map(registryV1.agents.map((agent) => [agent.id, agent]));
const mirrorByPath = new Map(mirror.files.map((file) => [file.path, file]));

check('team has 40 roles', team.members.length === 40, String(team.members.length));
check('manifest counts', manifest.counts.team_roles === 40 && manifest.counts.m1_specs_reused === 10 && manifest.counts.m4_specs_generated === 30 && manifest.counts.total_specs === 40 && manifest.counts.runtime_ready === 0);
check('manifest generated specs 30', manifest.generated_specs.length === 30, String(manifest.generated_specs.length));
check('registry v2 has 40 entries', registryV2.agents.length === 40, String(registryV2.agents.length));
check('registry v2 unique ids', new Set(registryV2.agents.map((agent) => agent.id)).size === 40);
check('registry v1 remains 10/30 snapshot', registryV1.summary.spec_draft === 10 && registryV1.summary.spec_pending === 30 && registryV1.summary.runtime_ready === 0);
check('qoder mirror remains M1 27/10', mirror.stage === 'M1' && mirror.counts.files === 27 && mirror.counts.agent_specs === 10, JSON.stringify(mirror.counts));

validateWithSchema('registry v2 schema', registryV2, registrySchema);

for (const source of manifest.source_files) {
  check(`source hash ${source.path}`, fs.existsSync(path.join(ROOT, source.path)) && sha256(source.path) === source.sha256);
}

for (const [milestone, expected] of [['M1', 1146], ['M2', 307], ['M3', 1672]]) {
  const file = `${milestone}-VALIDATION.json`;
  const evidence = readJson(file);
  check(`${milestone} evidence remains green`, evidence.ok === true && evidence.failed === 0 && evidence.checks === expected, JSON.stringify({ checks: evidence.checks, failed: evidence.failed }));
  const recorded = handoff.evidence[milestone];
  check(`${milestone} handoff hash matches`, recorded?.sha256 === sha256(file), sha256(file));
}

const m1SpecFiles = fs.readdirSync(path.join(ROOT, 'specs', 'agents')).filter((file) => file.endsWith('.spec.json'));
const m4SpecFiles = fs.readdirSync(path.join(ROOT, 'specs', 'm4', 'agents')).filter((file) => file.endsWith('.spec.json'));
check('M1 spec directory remains 10', m1SpecFiles.length === 10, String(m1SpecFiles.length));
check('M4 spec directory has 30', m4SpecFiles.length === 30, String(m4SpecFiles.length));

const seen = new Set();
for (const member of team.members) {
  const entry = registryV2.agents.find((agent) => agent.id === member.id);
  const row = matrixById.get(member.id);
  if (!entry || !row) {
    check(`${member.id} registry/matrix row`, false);
    continue;
  }
  seen.add(member.id);
  check(`${member.id} team identity`, entry.name_zh === member.name.zh && entry.name_en === member.name.en && entry.group === member.group && entry.reports_to === member.reports_to && entry.role === member.role);
  check(`${member.id} spec draft`, entry.spec_status === 'draft' && typeof entry.spec_path === 'string');
  check(`${member.id} runtime not ready`, entry.runtime_ready === false && entry.health === 'unknown' && entry.max_concurrent === 1 && entry.current_task === null);
  check(`${member.id} permission profile`, entry.permission_profile === row.profile);
  if (!entry.spec_path || !fs.existsSync(path.join(ROOT, entry.spec_path))) {
    check(`${member.id} spec file exists`, false, entry.spec_path ?? 'null');
    continue;
  }
  const spec = readJson(entry.spec_path);
  validateWithSchema(`${member.id} agent spec schema`, spec, specSchema);
  check(`${member.id} spec identity`, spec.id === member.id && spec.name.zh === member.name.zh && spec.name.en === member.name.en && spec.profession.zh === member.profession.zh && spec.group === member.group && spec.reports_to === member.reports_to);
  check(`${member.id} spec status draft`, spec.status === 'draft');
  check(`${member.id} tools match matrix`, sameSet(spec.tools.allow, row.allow) && sameSet(spec.tools.deny, row.deny) && sameSet(spec.tools.requires_approval, row.requires_approval));
  const allow = new Set(spec.tools.allow);
  const deny = new Set(spec.tools.deny);
  const approval = new Set(spec.tools.requires_approval);
  check(`${member.id} tool sets disjoint`, [...allow].every((tool) => !deny.has(tool) && !approval.has(tool)) && [...approval].every((tool) => !deny.has(tool)));
  check(`${member.id} no high-risk direct allow`, matrix.high_risk.every((tool) => !allow.has(tool)), matrix.high_risk.filter((tool) => allow.has(tool)).join(','));
  check(`${member.id} workspace registry match`, entry.workspace_mode === spec.workspace.mode);
  if (entry.spec_path.startsWith('specs/m4/')) {
    check(`${member.id} isolated flag`, spec.workspace.isolated === ['worktree', 'worktree-readonly', 'sandbox'].includes(spec.workspace.mode));
  } else {
    check(`${member.id} M1 spec path preserved`, entry.spec_path === registryV1ById.get(member.id)?.spec_path);
    const mirrored = mirrorByPath.get(`agents/${member.id}.spec.json`);
    check(`${member.id} M1 spec matches frozen mirror`, mirrored?.sha256 === sha256(entry.spec_path));
  }
  check(`${member.id} model registry match`, entry.model_primary === spec.model.primary);
  const route = routingV3.role_routes[member.id];
  check(`${member.id} route matches spec`, route?.primary === spec.model.primary && sameSet(route?.fallbacks, spec.model.fallbacks) && route?.spec_status === 'draft' && route?.source === 'agent-spec');
  check(`${member.id} fallback excludes primary`, !spec.model.fallbacks.includes(spec.model.primary));
}

check('all team roles seen once', seen.size === 40, String(seen.size));
check('registry summary 40/40/0/0', registryV2.summary.total === 40 && registryV2.summary.spec_draft === 40 && registryV2.summary.spec_pending === 0 && registryV2.summary.spec_active === 0 && registryV2.summary.runtime_ready === 0);
check('routing v3 has 40 routes', Object.keys(routingV3.role_routes).length === 40, String(Object.keys(routingV3.role_routes).length));
check('routing v3 all draft', Object.values(routingV3.role_routes).every((route) => route.spec_status === 'draft' && route.source === 'agent-spec'));
check('routing v3 schema/version', routingV3.schema === 'codeforge.model-routing/v3' && routingV3.version === '2.1.0' && routingV3.milestone === 'M4');

for (const generated of manifest.generated_specs) {
  check(`generated hash ${generated.role_id}`, fs.existsSync(path.join(ROOT, generated.path)) && sha256(generated.path) === generated.sha256);
}

const result = {
  ok: failures.length === 0,
  schema: 'codeforge.m4-spec-validation/v1',
  generated_at: new Date().toISOString(),
  milestone: 'M4',
  work_package: 'WP-M4-02',
  checks,
  failed: failures.length,
  failures,
  counts: {
    team_roles: team.members.length,
    m1_specs: m1SpecFiles.length,
    m4_specs: m4SpecFiles.length,
    total_specs: seen.size,
    registry_draft: registryV2.summary.spec_draft,
    registry_pending: registryV2.summary.spec_pending,
    runtime_ready: registryV2.summary.runtime_ready,
    qoder_mirror_files: mirror.counts.files,
    qoder_mirror_agent_specs: mirror.counts.agent_specs,
  },
  evidence: {
    manifest: { path: 'specs/m4/spec-manifest.json', sha256: sha256('specs/m4/spec-manifest.json') },
    registry_v2: { path: 'specs/agent-registry.v2.json', sha256: sha256('specs/agent-registry.v2.json') },
    routing_v3: { path: 'specs/model-routing.v3.json', sha256: sha256('specs/model-routing.v3.json') },
    registry_v1: { path: 'specs/agent-registry.v1.json', sha256: sha256('specs/agent-registry.v1.json') },
    routing_v2: { path: 'specs/model-routing.v2.json', sha256: sha256('specs/model-routing.v2.json') },
  },
};

const validationPath = path.join(ROOT, 'M4-SPEC-VALIDATION.json');
if (fs.existsSync(validationPath)) {
  try {
    const previous = JSON.parse(fs.readFileSync(validationPath, 'utf8'));
    const withoutGeneratedAt = (value) => {
      const copy = { ...value };
      delete copy.generated_at;
      return copy;
    };
    if (previous.ok === true && JSON.stringify(withoutGeneratedAt(previous)) === JSON.stringify(withoutGeneratedAt(result))) {
      result.generated_at = previous.generated_at;
    }
  } catch {
    // A damaged report must not supply the timestamp for a new result.
  }
}

fs.writeFileSync(validationPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ok: result.ok, checks, failed: failures.length, counts: result.counts }, null, 2));
if (!result.ok) process.exitCode = 1;
