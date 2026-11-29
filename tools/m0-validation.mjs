import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_VALIDATOR = path.join(ROOT, 'tools', 'validate-m0.mjs');
const DEFAULT_OUTPUT = path.join(ROOT, 'M0-VALIDATION.json');
export const M0_INPUTS = [
  'team.json',
  'specs/agent-spec.schema.json',
  'specs/agent-registry.schema.json',
  'specs/task-card-v2.schema.json',
  'specs/task-graph.schema.json',
  'specs/state.schema.json',
  'specs/permission-matrix.json',
  'specs/agent-registry.v0.json',
  'specs/examples/task-card.example.json',
  'specs/examples/task-graph.example.json',
  'specs/examples/state.example.json',
  'specs/baseline-v1.json',
  'specs/metrics-baseline.csv',
  'specs/qoder-adapter.md',
  'upgrade-distribution.csv',
  ...['codeforge-team-lead', 'product-planning-lead', 'engineering-lead', 'quality-security-lead', 'experience-delivery-lead']
    .map((id) => `specs/agents/${id}.spec.json`),
];

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}

function subprocessEnv() {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function runM0Validation({ root = ROOT, validator = DEFAULT_VALIDATOR, output = DEFAULT_OUTPUT, generatedAt = new Date().toISOString(), node = process.execPath, timeoutMs = 120000 } = {}) {
  const resolvedRoot = path.resolve(root);
  const validatorPath = path.isAbsolute(validator) ? validator : path.join(resolvedRoot, validator);
  const outputPath = path.isAbsolute(output) ? output : path.join(resolvedRoot, output);
  if (!fs.existsSync(validatorPath)) throw new Error(`validator not found: ${validatorPath}`);
  const started = Date.now();
  const run = spawnSync(node, [validatorPath], {
    cwd: resolvedRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    env: subprocessEnv(),
  });
  const durationMs = Date.now() - started;
  let summary = null;
  let parseError = null;
  try {
    summary = JSON.parse(run.stdout);
  } catch (error) {
    parseError = error.message;
  }
  const exitCode = run.status;
  const inputs = M0_INPUTS.map((relative) => {
    const absolute = path.join(resolvedRoot, relative);
    if (!fs.existsSync(absolute)) return { path: relative, exists: false, sha256: null, mtime: null };
    const stat = fs.statSync(absolute);
    return { path: relative, exists: true, sha256: sha256(fs.readFileSync(absolute)), mtime: stat.mtime.toISOString() };
  });
  const inputsComplete = inputs.every((item) => item.exists && /^[a-f0-9]{64}$/.test(item.sha256 ?? ''));
  const ok = exitCode === 0 && !run.error && !parseError && summary?.failed === 0 && summary?.checks > 0 && inputsComplete;
  const result = {
    schema: 'codeforge.m0-validation/v1',
    stage: 'M0',
    gate: 'G0-T',
    generated_at: generatedAt,
    ok,
    exit_code: exitCode,
    signal: run.signal ?? null,
    duration_ms: durationMs,
    command: ['node', path.relative(resolvedRoot, validatorPath).replaceAll('\\', '/')],
    cwd: '.',
    summary: summary ? { checks: summary.checks, passed: summary.checks - summary.failed, failed: summary.failed, failures: summary.failures } : null,
    parse_error: parseError,
    process_error: run.error?.message ?? null,
    stderr: run.stderr ?? '',
    generator: {
      path: 'tools/m0-validation.mjs',
      sha256: sha256(fs.readFileSync(fileURLToPath(import.meta.url))),
    },
    validator: {
      path: path.relative(resolvedRoot, validatorPath).replaceAll('\\', '/'),
      sha256: sha256(fs.readFileSync(validatorPath)),
    },
    inputs,
    provenance: {
      method: 'Real child-process rerun of the unchanged read-only M0 validator; stdout parsed and persisted.',
      historical_report_modified: false,
      signature_status: 'not-applicable',
      note: 'This JSON supplements M0 evidence. It does not constitute WP-M4-12 signature or change the historical M0 report.',
    },
  };
  atomicWrite(outputPath, result);
  return { result, output: outputPath, stdout: run.stdout, stderr: run.stderr };
}

export function parseArgs(argv) {
  const options = { root: ROOT, validator: DEFAULT_VALIDATOR, output: DEFAULT_OUTPUT, generatedAt: new Date().toISOString(), timeoutMs: 120000 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--validator') options.validator = argv[++index];
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--timeout-ms') options.timeoutMs = Number(argv[++index]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || !options.validator || !options.output || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new Error('invalid option');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/m0-validation.mjs [--root <repo>] [--validator <file>] [--output <M0-VALIDATION.json>] [--generated-at <ISO>]');
    } else {
      const run = runM0Validation(options);
      console.log(JSON.stringify({ ok: run.result.ok, exit_code: run.result.exit_code, output: path.relative(options.root, run.output).replaceAll('\\', '/'), checks: run.result.summary?.checks ?? null, failed: run.result.summary?.failed ?? null, sha256: sha256(fs.readFileSync(run.output)) }, null, 2));
      if (!run.result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
