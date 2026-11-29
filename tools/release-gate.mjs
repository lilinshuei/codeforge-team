import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadJsonSchema, validateJsonSchema } from './schema-validator.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_PATH = path.join(ROOT, 'specs', 'm4', 'release-gate-policy.v1.json');
const EVIDENCE_SCHEMA_PATH = path.join(ROOT, 'specs', 'm4', 'release-evidence.schema.json');
const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveEvidence(root, relative) {
  if (typeof relative !== 'string' || !relative.trim() || path.isAbsolute(relative)) {
    throw new Error('evidence path must be a non-empty workspace-relative path');
  }
  const base = fs.realpathSync(root);
  const candidate = path.resolve(base, relative);
  const rel = path.relative(base, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('evidence path escapes workspace');
  if (!fs.existsSync(candidate)) throw new Error('evidence file is missing');
  const real = fs.realpathSync(candidate);
  const realRel = path.relative(base, real);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) throw new Error('evidence symlink escapes workspace');
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error('evidence path is not a file');
  if (stat.size > MAX_EVIDENCE_BYTES) throw new Error('evidence file exceeds size limit');
  return real;
}

export function evaluateReleaseEvidence(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const evidence = options.evidence;
  const policy = options.policy ?? JSON.parse(fs.readFileSync(POLICY_PATH, 'utf8'));
  const evidenceSchema = options.evidenceSchema ?? loadJsonSchema(EVIDENCE_SCHEMA_PATH);
  const checks = [];
  const add = (id, ok, detail = '') => checks.push({ id, ok, detail });

  const schemaResult = validateJsonSchema(evidence, evidenceSchema);
  add('evidence.schema', schemaResult.ok, schemaResult.errors.slice(0, 8).join(' | '));
  add('evidence.task_id', typeof evidence?.task_id === 'string' && evidence.task_id.trim().length > 0, 'task_id is required');

  const verified = new Map();
  function verifyEvidence(id, item, expectedStatus = 'pass') {
    if (!isObject(item)) {
      add(id, false, 'evidence object is missing');
      return false;
    }
    if (item.status !== expectedStatus) {
      add(id, false, `expected status ${expectedStatus}`);
      return false;
    }
    if (typeof item.evidence !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '')) {
      add(id, false, 'evidence path and sha256 are required');
      return false;
    }
    try {
      const full = resolveEvidence(root, item.evidence);
      const actual = sha256(fs.readFileSync(full));
      if (actual !== item.sha256) {
        add(id, false, 'evidence sha256 mismatch');
        return false;
      }
      verified.set(item.evidence, actual);
      add(id, true, item.evidence);
      return true;
    } catch (error) {
      add(id, false, error.message);
      return false;
    }
  }

  const security = isObject(evidence?.security) ? evidence.security : {};
  const penetration = security.penetration;
  verifyEvidence('security.penetration', penetration);
  add('security.penetration.high_severity', Number.isInteger(penetration?.high_severity) && penetration.high_severity === policy.thresholds.penetration_high_severity, 'high severity must be 0');

  const dependency = security.dependency_audit;
  verifyEvidence('security.dependency_audit', dependency);
  add('security.dependency_audit.critical', Number.isInteger(dependency?.critical_vulnerabilities) && dependency.critical_vulnerabilities === policy.thresholds.dependency_critical_vulnerabilities, 'critical vulnerabilities must be 0');

  const permission = security.permission_audit;
  verifyEvidence('security.permission_audit', permission);
  add('security.permission_audit.high_risk_allow', Number.isInteger(permission?.high_risk_direct_allow) && permission.high_risk_direct_allow === policy.thresholds.permission_high_risk_direct_allow, 'high-risk direct allow must be 0');

  const secrets = security.secret_scan;
  verifyEvidence('security.secret_scan', secrets);
  add('security.secret_scan.findings', Number.isInteger(secrets?.findings) && secrets.findings === policy.thresholds.secret_findings, 'secret findings must be 0');

  const accessibility = isObject(evidence?.accessibility) ? evidence.accessibility : {};
  verifyEvidence('accessibility', accessibility);
  add('accessibility.standard', accessibility.standard === policy.thresholds.accessibility_standard, `expected ${policy.thresholds.accessibility_standard}`);
  const devices = Array.isArray(accessibility.devices) ? accessibility.devices : [];
  add('accessibility.devices.present', devices.length >= policy.thresholds.required_device_results, 'at least one device result is required');
  devices.forEach((device, index) => verifyEvidence(`accessibility.devices.${index}`, device));

  const tests = isObject(evidence?.tests) ? evidence.tests : {};
  verifyEvidence('tests', tests);

  const approvals = isObject(evidence?.approvals) ? evidence.approvals : {};
  for (const name of ['security', 'deliver']) {
    const approval = approvals[name];
    verifyEvidence(`approvals.${name}`, approval, 'approved');
    add(`approvals.${name}.approver`, typeof approval?.approver === 'string' && approval.approver.trim().length > 0, 'approver is required');
    add(`approvals.${name}.decided_at`, typeof approval?.decided_at === 'string' && !Number.isNaN(Date.parse(approval.decided_at)), 'valid decided_at is required');
  }

  return {
    schema: 'codeforge.release-gate-report/v1',
    generated_at: options.generatedAt ?? new Date().toISOString(),
    task_id: evidence?.task_id ?? null,
    policy: { path: 'specs/m4/release-gate-policy.v1.json', version: policy.version },
    ok: checks.every((check) => check.ok),
    checks,
    verified_evidence: [...verified.entries()].map(([path, sha256]) => ({ path, sha256 })),
    not_claimed: [
      'This gate does not perform penetration testing, dependency scanning, screen-reader testing or real-device testing itself.',
      'A passing gate is not G4-R business acceptance and does not certify production concurrency or OS isolation.'
    ]
  };
}

export function parseArgs(argv) {
  const options = { root: ROOT, evidence: null, output: null, generatedAt: new Date().toISOString() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--evidence') options.evidence = argv[++index];
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || (!options.evidence && !options.help)) throw new Error('--evidence is required');
  if (!options.output && !options.help) throw new Error('--output is required');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

export function runReleaseGate(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  let evidence = null;
  let inputError = null;
  try {
    const full = resolveEvidence(root, options.evidence);
    evidence = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (error) {
    inputError = error.message;
  }
  const report = evaluateReleaseEvidence({ ...options, root, evidence });
  if (inputError) report.checks.unshift({ id: 'evidence.input', ok: false, detail: inputError });
  report.ok = report.checks.every((check) => check.ok);
  const destination = path.resolve(root, options.output);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return { report, output: destination };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/release-gate.mjs --evidence <release-evidence.json> --output <release-gate-report.json> [--root <workspace>]');
    } else {
      const result = runReleaseGate(options);
      console.log(JSON.stringify({ ok: result.report.ok, output: result.output, checks: result.report.checks.length, failures: result.report.checks.filter((check) => !check.ok) }, null, 2));
      if (!result.report.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  }
}
