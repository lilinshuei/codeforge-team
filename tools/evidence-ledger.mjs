import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildContextIndex } from './context-index.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_BASELINE = path.join(ROOT, 'handoff', 'm4', 'evidence-freeze.v1.json');
const DEFAULT_LEDGER = path.join(ROOT, 'handoff', 'm4', 'evidence-ledger.v1.json');
const DEFAULT_INDEX = path.join(ROOT, 'handoff', 'm4', 'context-index.v2.json');
const GENERATED_PREFIXES = ['handoff/m4/', 'pilots/m4/', 'dashboard/', 'state/m4/', 'state/real/', 'state/registry-runtime/'];
const INDEX_EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'state', 'handoff', 'pilots', 'dashboard', 'adapters', '.qoder', '.idea', '.vscode', 'coverage']);
const INDEX_EXCLUDED_FILES = new Set([
  'M0-VALIDATION.json',
  'M1-VALIDATION.json',
  'M2-VALIDATION.json',
  'M3-VALIDATION.json',
  'M4-SPEC-VALIDATION.json',
  'M4-11-VALIDATION.json',
  'M4-11-SMOKE-REPORT.md',
  'M4-11-BASELINE.json',
  'M4-FINAL-VALIDATION.json',
  'RELEASE-2.0.md',
  'ROLLBACK-2.0.md',
  'SHA256SUMS',
  'CODEFORGE-3.0-BASELINE.json',
  'CODEFORGE-3.0-VALIDATION.json',
  'CODEFORGE-3.0-SMOKE-REPORT.md',
  'SHA256SUMS-3.0',
  'RELEASE-3.0.md',
  'ROLLBACK-3.0.md',
  'M0-EXECUTION-REPORT.md',
  'M1-EXECUTION-REPORT.md',
  'M2-EXECUTION-REPORT.md',
  'M3-EXECUTION-REPORT.md',
]);

export const FROZEN_RANGES = Object.freeze([
  {
    id: 'organization-and-prompts',
    milestone: 'M0',
    patterns: ['team.json', 'agents/**'],
    source: 'team.json + 40 role prompts',
  },
  {
    id: 'm0-specifications-and-baseline',
    milestone: 'M0',
    patterns: [
      'specs/agent-spec.schema.json',
      'specs/agent-registry.schema.json',
      'specs/agent-registry.v0.json',
      'specs/task-card-v2.schema.json',
      'specs/task-graph.schema.json',
      'specs/state.schema.json',
      'specs/permission-matrix.json',
      'specs/permission-matrix.csv',
      'specs/metrics-dictionary.md',
      'specs/metrics-baseline.csv',
      'specs/baseline-v1.json',
      'specs/examples/**',
      'specs/agents/**',
      'specs/qoder-adapter.md',
      'upgrade-distribution.csv',
    ],
    source: 'M0 frozen specifications, examples, W0 specs and ledger',
  },
  {
    id: 'm0-m3-execution-reports',
    milestone: 'M0-M3',
    patterns: ['M0-EXECUTION-REPORT.md', 'M1-EXECUTION-REPORT.md', 'M2-EXECUTION-REPORT.md', 'M3-EXECUTION-REPORT.md', 'M1-VALIDATION.json', 'M2-VALIDATION.json', 'M3-VALIDATION.json'],
    source: 'Historical execution reports and validation snapshots; M0-VALIDATION.json is a new supplement, not part of this freeze',
  },
  {
    id: 'm1-pilot-evidence',
    milestone: 'M1',
    patterns: ['pilots/report.json', 'pilots/cards/**', 'pilots/evidence/**', 'state/pilots/**', 'state/checkpoints/CF-2026-10*/**'],
    source: 'M1 pipeline pilot cards, states, events, evidence and checkpoints',
  },
  {
    id: 'm2-pilot-evidence',
    milestone: 'M2',
    patterns: ['pilots/report-m2.json', 'pilots/m2/**', 'state/m2/**', 'state/checkpoints/CF-2026-20*/**'],
    source: 'M2 runtime pilot cards, states, events, evidence and checkpoints',
  },
  {
    id: 'm3-pilot-evidence',
    milestone: 'M3',
    patterns: ['pilots/report-m3.json', 'pilots/m3/**', 'state/m3/**', 'state/checkpoints/CF-2026-30*/**', 'state/checkpoints/CF-2026-390/**'],
    source: 'M3 runtime pilot cards, states, events, evidence and checkpoints',
  },
  {
    id: 'historical-context-indexes',
    milestone: 'M2-M3',
    patterns: ['specs/context-index.v0.json', 'specs/context-index.v1.json'],
    source: 'Immutable context-index snapshots referenced by M2/M3 reports',
  },
  {
    id: 'historical-runtime-policies',
    milestone: 'M1-M3',
    patterns: [
      'specs/concurrency-policy.v1.json',
      'specs/concurrency-policy.v2.json',
      'specs/model-routing.v2.json',
      'specs/sandbox-policy.v1.json',
      'specs/sandbox-policy.v2.json',
      'specs/quality-gate-policy.v1.json',
      'specs/auto-repair-policy.v1.json',
      'specs/dedupe-policy.v1.json',
      'specs/evaluator-policy.v1.json',
      'specs/efficiency-profile.v1.json',
      'specs/roi-policy.v1.json',
      'specs/handoff.schema.json',
      'specs/memory-entry.schema.json',
    ],
    source: 'Policies used by historical M1/M2/M3 evidence',
  },
  {
    id: 'historical-memory-and-signoff',
    milestone: 'M2-M3',
    patterns: ['memory/entries.jsonl', 'handoff/SIGNOFF-M0-M3.json'],
    source: 'Read-only synthetic memory and pending signature material',
  },
]);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function slash(value) {
  return value.replaceAll('\\', '/');
}

function isWithin(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function matchesPattern(relative, pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**/', '\u0000')
    .replaceAll('**', '\u0001')
    .replaceAll('*', '[^/]*')
    .replaceAll('\u0000', '(?:.*/)?')
    .replaceAll('\u0001', '.*');
  return new RegExp(`^${escaped}$`).test(relative);
}

function walkFiles(root) {
  const files = [];
  const pending = [''];
  while (pending.length) {
    const relativeDir = pending.pop();
    const absoluteDir = path.join(root, relativeDir);
    for (const entry of fs.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) pending.push(relative);
      else if (entry.isFile()) files.push(slash(relative));
      else if (entry.isSymbolicLink()) files.push(slash(relative));
    }
  }
  return files.sort();
}

function scopesFor(relative) {
  return FROZEN_RANGES.filter((scope) => scope.patterns.some((pattern) => matchesPattern(relative, pattern)));
}

function schemaOf(relative, buffer) {
  const ext = path.extname(relative).toLowerCase();
  if (ext === '.json') {
    try {
      const value = JSON.parse(buffer.toString('utf8'));
      return {
        declared: typeof value.schema === 'string' ? value.schema : typeof value.$id === 'string' ? value.$id : null,
        milestone: value.milestone ?? value.stage ?? value.work_package ?? null,
        generator: value.generator ?? null,
      };
    } catch {
      return { declared: null, milestone: null, generator: null, parse_error: true };
    }
  }
  if (ext === '.jsonl') {
    const schemas = new Set();
    let malformed = 0;
    for (const line of buffer.toString('utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const value = JSON.parse(line);
        if (typeof value.schema === 'string') schemas.add(value.schema);
      } catch {
        malformed += 1;
      }
    }
    return { declared: [...schemas].sort(), malformed_lines: malformed, milestone: null, generator: null };
  }
  return { declared: null, milestone: null, generator: null };
}

function fileRecord(root, relative, scope) {
  const absolute = path.join(root, relative);
  const stat = fs.statSync(absolute);
  const buffer = fs.readFileSync(absolute);
  return {
    path: relative,
    scope: scope.id,
    milestone: scope.milestone,
    source: scope.source,
    bytes: stat.size,
    mtime: stat.mtime.toISOString(),
    sha256: sha256(buffer),
    ...schemaOf(relative, buffer),
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}

export function captureFreeze({ root = ROOT, output = DEFAULT_BASELINE, generatedAt = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const destination = path.isAbsolute(output) ? output : path.join(resolvedRoot, output);
  if (fs.existsSync(destination)) throw new Error(`freeze baseline already exists: ${destination}`);
  const files = walkFiles(resolvedRoot)
    .map((relative) => ({ relative, scopes: scopesFor(relative) }))
    .filter((item) => item.scopes.length > 0);
  const records = files.map(({ relative, scopes }) => fileRecord(resolvedRoot, relative, scopes[0]));
  const baseline = {
    schema: 'codeforge.evidence-freeze/v1',
    generated_at: generatedAt,
    root: resolvedRoot,
    policy: {
      immutable: true,
      stale_rules: [
        'missing-file',
        'sha256-mismatch',
        'mtime-mismatch',
        'schema-or-source-mismatch',
        'untracked-file-in-frozen-range',
      ],
      note: 'mtime is corroborating evidence; SHA-256 is authoritative. New files inside a frozen range are stale until explicitly versioned outside that range.',
    },
    ranges: FROZEN_RANGES.map((scope) => ({ ...scope, file_count: records.filter((record) => record.scope === scope.id).length })),
    file_count: records.length,
    files: records,
  };
  atomicWrite(destination, baseline);
  return { baseline, output: destination };
}

export function checkFreshness({ root = ROOT, baselineFile = DEFAULT_BASELINE, output = DEFAULT_LEDGER, generatedAt = new Date().toISOString() } = {}) {
  const resolvedRoot = path.resolve(root);
  const baselinePath = path.isAbsolute(baselineFile) ? baselineFile : path.join(resolvedRoot, baselineFile);
  const destination = path.isAbsolute(output) ? output : path.join(resolvedRoot, output);
  const baselineBuffer = fs.readFileSync(baselinePath);
  const baseline = JSON.parse(baselineBuffer.toString('utf8'));
  if (baseline.schema !== 'codeforge.evidence-freeze/v1') throw new Error('unsupported evidence freeze schema');
  const expectedByPath = new Map(baseline.files.map((record) => [record.path, record]));
  const currentPaths = walkFiles(resolvedRoot).filter((relative) => scopesFor(relative).length > 0);
  const currentSet = new Set(currentPaths);
  const records = [];

  for (const relative of currentPaths) {
    const scope = scopesFor(relative)[0];
    const expected = expectedByPath.get(relative);
    let current = null;
    let readError = null;
    try {
      current = fileRecord(resolvedRoot, relative, scope);
    } catch (error) {
      readError = error.code ?? error.message;
    }
    const reasons = [];
    if (!expected) reasons.push('untracked-file-in-frozen-range');
    if (!current) reasons.push(`read-error:${readError}`);
    if (expected && current) {
      if (current.sha256 !== expected.sha256) reasons.push('sha256-mismatch');
      if (current.mtime !== expected.mtime) reasons.push('mtime-mismatch');
      if (stableStringify(current.declared) !== stableStringify(expected.declared)) reasons.push('schema-or-source-mismatch');
      if (current.source !== expected.source) reasons.push('schema-or-source-mismatch');
    }
    records.push({
      ...(current ?? { path: relative, scope: scope.id, milestone: scope.milestone, source: scope.source }),
      exists: Boolean(current),
      baseline_sha256: expected?.sha256 ?? null,
      baseline_mtime: expected?.mtime ?? null,
      baseline_schema: expected?.declared ?? null,
      stale: reasons.length > 0,
      stale_reasons: reasons,
      age_hours: current ? Number(((Date.parse(generatedAt) - Date.parse(current.mtime)) / 3600000).toFixed(2)) : null,
    });
  }

  for (const expected of baseline.files) {
    if (currentSet.has(expected.path)) continue;
    records.push({
      ...expected,
      exists: false,
      baseline_sha256: expected.sha256,
      baseline_mtime: expected.mtime,
      baseline_schema: expected.declared,
      stale: true,
      stale_reasons: ['missing-file'],
      age_hours: null,
    });
  }

  records.sort((left, right) => left.path.localeCompare(right.path));
  const stale = records.filter((record) => record.stale);
  const ledger = {
    schema: 'codeforge.evidence-ledger/v1',
    work_package: 'WP-M4-13',
    generated_at: generatedAt,
    baseline: {
      path: slash(path.relative(resolvedRoot, baselinePath)),
      sha256: sha256(baselineBuffer),
      generated_at: baseline.generated_at,
      file_count: baseline.file_count,
    },
    policy: baseline.policy,
    summary: {
      files: records.length,
      fresh: records.length - stale.length,
      stale: stale.length,
      missing: records.filter((record) => !record.exists).length,
      frozen_ranges: FROZEN_RANGES.length,
    },
    historical_freeze: FROZEN_RANGES.map((scope) => {
      const scoped = records.filter((record) => record.scope === scope.id);
      return {
        id: scope.id,
        milestone: scope.milestone,
        patterns: scope.patterns,
        source: scope.source,
        file_count: scoped.length,
        stale: scoped.filter((record) => record.stale).length,
        manifest_sha256: sha256(stableStringify(scoped.map((record) => [record.path, record.baseline_sha256 ?? record.sha256]))),
      };
    }),
    files: records,
  };
  atomicWrite(destination, ledger);
  return { ledger, output: destination, ok: stale.length === 0 };
}

function indexProfile(root, { schema = 'codeforge.context-index/v2', version = '2.0.0', profile = 'runtime-source-v2' } = {}) {
  const raw = buildContextIndex({ root, schema, version, write: false });
  const files = raw.files
    .filter((entry) => {
      const top = entry.path.split('/')[0];
      if (INDEX_EXCLUDED_DIRS.has(top)) return false;
      if (INDEX_EXCLUDED_FILES.has(entry.path)) return false;
      if (/^specs\/context-index\.v\d+.*\.json$/.test(entry.path)) return false;
      if (GENERATED_PREFIXES.some((prefix) => entry.path.startsWith(prefix))) return false;
      return true;
    })
    .map((entry) => ({ ...entry }));
  const content = files.map((entry) => [entry.path, entry.bytes, entry.sha256]);
  return {
    schema,
    version,
    profile,
    content_revision: sha256(stableStringify(content)),
    root: '.',
    exclusions: {
      directories: [...INDEX_EXCLUDED_DIRS].sort(),
      files: [...INDEX_EXCLUDED_FILES].sort(),
      generated_prefixes: GENERATED_PREFIXES,
      note: 'Runtime source profile excludes generated reports, all pilots/state/handoff/dashboard/adapters/dist and every context-index snapshot.',
    },
    file_count: files.length,
    total_bytes: files.reduce((sum, entry) => sum + entry.bytes, 0),
    files,
  };
}

function withoutVolatile(value) {
  const copy = structuredClone(value);
  delete copy.generated_at;
  return copy;
}

export function buildVersionedIndex({ root = ROOT, output = DEFAULT_INDEX, generatedAt = new Date().toISOString(), check = false, schema = 'codeforge.context-index/v2', version = '2.0.0', profile = 'runtime-source-v2' } = {}) {
  const resolvedRoot = path.resolve(root);
  const destination = path.isAbsolute(output) ? output : path.join(resolvedRoot, output);
  const index = { ...indexProfile(resolvedRoot, { schema, version, profile }), generated_at: generatedAt };
  if (fs.existsSync(destination)) {
    const existing = JSON.parse(fs.readFileSync(destination, 'utf8'));
    if (existing.schema !== index.schema || existing.profile !== index.profile) {
      throw new Error('refusing to replace a different index schema/profile; choose a new versioned output');
    }
    if (stableStringify(withoutVolatile(existing)) !== stableStringify(withoutVolatile(index))) {
      if (check) return { index, existing, output: destination, ok: false, changed: true };
      throw new Error(`index content changed (${existing.content_revision} -> ${index.content_revision}); choose a new versioned output instead of overwriting history`);
    }
    return { index: existing, existing, output: destination, ok: true, changed: false };
  }
  if (check) return { index, existing: null, output: destination, ok: false, changed: true };
  atomicWrite(destination, index);
  return { index, existing: null, output: destination, ok: true, changed: true };
}

export function historicalIndexImpact({ root = ROOT } = {}) {
  const resolvedRoot = path.resolve(root);
  const reports = ['pilots/report-m2.json', 'pilots/report-m3.json'];
  return reports.map((relative) => {
    const absolute = path.join(resolvedRoot, relative);
    if (!fs.existsSync(absolute)) return { path: relative, exists: false, modified: false };
    const report = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    return {
      path: relative,
      exists: true,
      sha256: sha256(fs.readFileSync(absolute)),
      generated_at: report.generated_at,
      context_index: report.context?.index_file ?? report.environment?.context_index ?? null,
      modified: false,
      note: 'Read-only comparison; a v2 refresh never rewrites this historical report.',
    };
  });
}

export function parseArgs(argv) {
  const options = { root: ROOT, command: 'check', baseline: DEFAULT_BASELINE, output: null, outputExplicit: false, generatedAt: new Date().toISOString(), schema: 'codeforge.context-index/v2', version: '2.0.0', profile: 'runtime-source-v2' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (['freeze', 'check', 'index'].includes(arg)) options.command = arg;
    else if (arg === '--root') options.root = argv[++index];
    else if (arg === '--baseline') options.baseline = argv[++index];
    else if (arg === '--output') {
      options.output = argv[++index];
      options.outputExplicit = true;
    }
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--schema') options.schema = argv[++index];
    else if (arg === '--version') options.version = argv[++index];
    else if (arg === '--profile') options.profile = argv[++index];
    else if (arg === '--check') options.check = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || !options.generatedAt) throw new Error('missing option value');
  if (!options.output) {
    options.output = options.command === 'freeze' ? DEFAULT_BASELINE : options.command === 'index' ? DEFAULT_INDEX : DEFAULT_LEDGER;
  }
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/evidence-ledger.mjs <freeze|check|index> [--root <repo>] [--baseline <file>] [--output <file>] [--generated-at <ISO>] [--schema <schema>] [--version <version>] [--profile <profile>] [--check]');
    } else if (options.command === 'freeze') {
      const result = captureFreeze(options);
      console.log(JSON.stringify({ ok: true, output: slash(path.relative(options.root, result.output)), files: result.baseline.file_count }, null, 2));
    } else if (options.command === 'index') {
      const result = buildVersionedIndex({ ...options, output: options.output ?? DEFAULT_INDEX });
      console.log(JSON.stringify({ ok: result.ok, output: slash(path.relative(options.root, result.output)), changed: result.changed, schema: result.index.schema, profile: result.index.profile, content_revision: result.index.content_revision, files: result.index.file_count, total_bytes: result.index.total_bytes, historical_reports: historicalIndexImpact({ root: options.root }) }, null, 2));
      if (!result.ok) process.exitCode = 1;
    } else {
      const result = checkFreshness(options);
      console.log(JSON.stringify({ ok: result.ok, output: slash(path.relative(options.root, result.output)), baseline_sha256: result.ledger.baseline.sha256, summary: result.ledger.summary, stale: result.ledger.files.filter((file) => file.stale).map((file) => ({ path: file.path, reasons: file.stale_reasons })) }, null, 2));
      if (!result.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
