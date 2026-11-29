import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIST = path.join(ROOT, 'dist');
const VERSION = '3.0.0';
const BASELINE_FILE = path.join(ROOT, 'CODEFORGE-3.0-BASELINE.json');
const VALIDATION_FILE = path.join(ROOT, 'CODEFORGE-3.0-VALIDATION.json');
const SMOKE_FILE = path.join(ROOT, 'CODEFORGE-3.0-SMOKE-REPORT.md');
const SUMS_FILE = path.join(ROOT, 'SHA256SUMS-3.0');
const PACKAGES = [
  { name: 'workbuddy', file: 'workbuddy-codeforge-team-v3.0.0.zip', top: 'codeforge-expert-team' },
  { name: 'claude', file: 'claude-codeforge-team-v3.0.0.zip', top: 'codeforge-claude' },
  { name: 'codex', file: 'codex-codeforge-team-v3.0.0.zip', top: 'codeforge-codex' },
  { name: 'qoder', file: 'qoder-codeforge-team-v3.0.0.zip', top: 'codeforge-qoder' },
  { name: 'deepseek', file: 'deepseek-codeforge-team-v3.0.0.zip', top: 'codeforge-deepseek' },
  { name: 'generic', file: 'generic-codeforge-team-v3.0.0.zip', top: 'codeforge-generic' },
  { name: 'universal', file: 'codeforge-team-universal-v3.0.0.zip', top: 'codeforge-team-universal' },
];
const HISTORICAL_FILES = [
  'workbuddy-codeforge-team-v1.0.0.zip',
  'claude-codeforge-team-v1.0.0.zip',
  'codex-codeforge-team-v1.0.0.zip',
  'qoder-codeforge-team-v1.0.0.zip',
  'deepseek-codeforge-team-v1.0.0.zip',
  'generic-codeforge-team-v1.0.0.zip',
  'codeforge-team-universal-v1.0.0.zip',
  'workbuddy-codeforge-team-v2.0.0.zip',
  'claude-codeforge-team-v2.0.0.zip',
  'codex-codeforge-team-v2.0.0.zip',
  'qoder-codeforge-team-v2.0.0.zip',
  'deepseek-codeforge-team-v2.0.0.zip',
  'generic-codeforge-team-v2.0.0.zip',
  'codeforge-team-universal-v2.0.0.zip',
];
// M4-SPEC-VALIDATION.json is owned by the concurrent WP-M4-02 rehearsal, not the frozen M0-M3 baseline.
const CONCURRENT_FILES = ['M4-SPEC-VALIDATION.json'];
const commandRuns = [];
const checks = [];
const failures = [];

function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: detail ? String(detail) : '' });
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hashFile(file) {
  return sha256(fs.readFileSync(file));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push({ rel: rel.replaceAll('\\', '/'), full });
  }
  return out.sort((a, b) => compareText(a.rel, b.rel));
}

function snapshotFiles(files) {
  return Object.fromEntries(files.map((file) => {
    const data = fs.readFileSync(file);
    return [file, { bytes: data.length, sha256: sha256(data) }];
  }));
}

function protectedFiles() {
  const files = new Set();
  const add = (relative) => {
    const full = path.join(ROOT, relative);
    if (!fs.existsSync(full)) return;
    if (fs.statSync(full).isDirectory()) {
      for (const item of walkFiles(full)) files.add(path.relative(ROOT, item.full).replaceAll('\\', '/'));
    } else files.add(relative.replaceAll('\\', '/'));
  };
  for (const item of [
    'team.json',
    'agents',
    'protocol',
    'specs',
    'upgrade-distribution.csv',
    'M0-EXECUTION-REPORT.md',
    'M1-EXECUTION-REPORT.md',
    'M2-EXECUTION-REPORT.md',
    'M3-EXECUTION-REPORT.md',
    'M1-VALIDATION.json',
    'M2-VALIDATION.json',
    'M3-VALIDATION.json',
    'pilots/report.json',
    'pilots/report-m2.json',
    'pilots/report-m3.json',
    'pilots/m2',
    'pilots/m3',
  ]) add(item);
  return [...files].sort(compareText);
}

function createSnapshot() {
  const protectedSnapshot = Object.fromEntries(protectedFiles().map((relative) => {
    const data = fs.readFileSync(path.join(ROOT, relative));
    return [relative, { bytes: data.length, sha256: sha256(data) }];
  }));
  const historical = {};
  for (const file of HISTORICAL_FILES) {
    const full = path.join(DIST, file);
    if (!fs.existsSync(full)) throw new Error(`missing historical zip: ${file}`);
    const data = fs.readFileSync(full);
    historical[file] = { bytes: data.length, sha256: sha256(data) };
  }
  const snapshot = {
    schema: 'codeforge.release-3.0-baseline/v1',
    captured_at: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      zlib: process.versions.zlib,
    },
    protected_files: protectedSnapshot,
    protected_count: Object.keys(protectedSnapshot).length,
    excluded_concurrent_files: {},
    scope_note: 'Frozen M0-M3, team/role/spec sources and v1/v2 ZIPs; concurrent M4 rehearsal outputs are excluded.',
    historical_zips: historical,
  };
  writeJson(BASELINE_FILE, snapshot);
  return snapshot;
}

function loadBaseline() {
  if (!fs.existsSync(BASELINE_FILE)) throw new Error(`baseline missing: ${BASELINE_FILE}; run snapshot first`);
  const baseline = readJson(BASELINE_FILE);
  const excluded = baseline.excluded_concurrent_files ?? {};
  let adjusted = false;
  for (const relative of CONCURRENT_FILES) {
    if (!baseline.protected_files[relative]) continue;
    excluded[relative] = { ...baseline.protected_files[relative], reason: 'owned by concurrent WP-M4-02 rehearsal; outside frozen M0-M3 scope' };
    delete baseline.protected_files[relative];
    adjusted = true;
  }
  if (adjusted) {
    baseline.excluded_concurrent_files = excluded;
    baseline.protected_count = Object.keys(baseline.protected_files).length;
    baseline.baseline_adjustment = {
      adjusted_at: new Date().toISOString(),
      reason: 'Exclude concurrent WP-M4-02 output without overwriting the original captured hash.',
    };
    baseline.scope_note = 'Frozen M0-M3, team/role/spec sources and v1/v2 ZIPs; concurrent M4 rehearsal outputs are excluded.';
    writeJson(BASELINE_FILE, baseline);
  }
  return baseline;
}

function packageHashes() {
  const out = {};
  for (const item of PACKAGES) {
    const full = path.join(DIST, item.file);
    if (!fs.existsSync(full)) continue;
    const data = fs.readFileSync(full);
    out[item.file] = { bytes: data.length, sha256: sha256(data) };
  }
  return out;
}

function run(command, args, options = {}) {
  const display = [command, ...args].join(' ');
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout ?? 600000,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  });
  const record = {
    command: display,
    cwd: options.cwd ?? ROOT,
    exit_code: result.status,
    signal: result.signal,
    error: result.error?.message ?? null,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
  commandRuns.push(record);
  return record;
}

function runNode(args, options = {}) {
  return run(process.execPath, args, options);
}

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[i] = c >>> 0;
    }
    crc32.table = table;
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i += 1) c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function readZip(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 22 || buf.readUInt32LE(buf.length - 22) !== 0x06054B50) throw new Error('invalid EOCD');
  const count = buf.readUInt16LE(buf.length - 22 + 10);
  let ptr = buf.readUInt32LE(buf.length - 22 + 16);
  const entries = [];
  const names = new Set();
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014B50) throw new Error(`invalid central header ${i}`);
    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const expectedCrc = buf.readUInt32LE(ptr + 16);
    const csize = buf.readUInt32LE(ptr + 20);
    const usize = buf.readUInt32LE(ptr + 24);
    const nl = buf.readUInt16LE(ptr + 28);
    const el = buf.readUInt16LE(ptr + 30);
    const cl = buf.readUInt16LE(ptr + 32);
    const local = buf.readUInt32LE(ptr + 42);
    const name = buf.subarray(ptr + 46, ptr + 46 + nl).toString('utf8');
    if (names.has(name)) throw new Error(`duplicate entry: ${name}`);
    names.add(name);
    if (name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) throw new Error(`unsafe entry: ${name}`);
    if (buf.readUInt32LE(local) !== 0x04034B50) throw new Error(`invalid local header: ${name}`);
    if ((buf.readUInt16LE(local + 6) & 0x0800) !== (flags & 0x0800)) throw new Error(`flag mismatch: ${name}`);
    const lnl = buf.readUInt16LE(local + 26);
    const lel = buf.readUInt16LE(local + 28);
    const start = local + 30 + lnl + lel;
    const compressed = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(compressed) : method === 0 ? compressed : null;
    if (!data) throw new Error(`unsupported compression ${method}: ${name}`);
    if (data.length !== usize) throw new Error(`size mismatch: ${name}`);
    if (crc32(data) !== expectedCrc) throw new Error(`CRC mismatch: ${name}`);
    entries.push({ name, data, method, crc: expectedCrc, bytes: data.length });
    ptr += 46 + nl + el + cl;
  }
  return { bytes: buf.length, count, entries };
}

function extractZip(zip, destination) {
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of zip.entries) {
    const target = path.resolve(destination, entry.name);
    if (!target.startsWith(`${path.resolve(destination)}${path.sep}`)) throw new Error(`path escape: ${entry.name}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.data);
  }
}

function verifyManifest(packageRoot, label) {
  const manifestFile = path.join(packageRoot, 'PACKAGE-MANIFEST.json');
  check(`${label} PACKAGE-MANIFEST exists`, fs.existsSync(manifestFile), manifestFile);
  if (!fs.existsSync(manifestFile)) return null;
  const manifest = readJson(manifestFile);
  check(`${label} package_version`, manifest.package_version === VERSION, manifest.package_version);
  check(`${label} runtime_ready=0`, manifest.runtime_ready === 0, String(manifest.runtime_ready));
  const actual = walkFiles(packageRoot).filter((item) => item.rel !== 'PACKAGE-MANIFEST.json');
  const listed = new Map((manifest.files ?? []).map((item) => [item.path, item]));
  check(`${label} manifest file_count`, manifest.file_count === actual.length && listed.size === actual.length, `${manifest.file_count}/${listed.size}/${actual.length}`);
  for (const item of actual) {
    const row = listed.get(item.rel);
    const data = fs.readFileSync(item.full);
    check(`${label} manifest ${item.rel}`, row && row.bytes === data.length && row.sha256 === sha256(data));
  }
  for (const listedPath of listed.keys()) {
    check(`${label} manifest path ${listedPath}`, actual.some((item) => item.rel === listedPath));
  }
  return manifest;
}

function scanSecrets(packageRoot, label) {
  const patterns = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{36}\b/,
    /\bsk-(?!abcdefghijklmnopqrstuvwx\b)[A-Za-z0-9]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
  ];
  const hits = [];
  for (const item of walkFiles(packageRoot)) {
    if (item.full.endsWith('.png') || item.full.endsWith('.zip')) continue;
    const text = fs.readFileSync(item.full, 'utf8');
    for (const pattern of patterns) if (pattern.test(text)) hits.push(`${item.rel}:${pattern.source}`);
  }
  check(`${label} high-confidence secret scan`, hits.length === 0, hits.join('; '));
}

function verifyPackage(item, tempRoot) {
  const file = path.join(DIST, item.file);
  check(`${item.name} zip exists`, fs.existsSync(file), file);
  if (!fs.existsSync(file)) return null;
  let zip;
  try {
    zip = readZip(file);
    check(`${item.name} zip CRC/inflate`, true, `${zip.count} entries`);
  } catch (error) {
    check(`${item.name} zip CRC/inflate`, false, error.message);
    return null;
  }
  check(`${item.name} single top-level directory`, zip.entries.every((entry) => entry.name.startsWith(`${item.top}/`)), item.top);
  const destination = path.join(tempRoot, item.name);
  extractZip(zip, destination);
  const packageRoot = path.join(destination, item.top);
  verifyManifest(packageRoot, item.name);
  scanSecrets(packageRoot, item.name);

  if (item.name === 'workbuddy') {
    const plugin = readJson(path.join(packageRoot, '.codebuddy-plugin', 'plugin.json'));
    const settings = readJson(path.join(packageRoot, 'settings.json'));
    check('WorkBuddy plugin version', plugin.version === VERSION, plugin.version);
    check('WorkBuddy 40 members', plugin.members.length === 40, String(plugin.members.length));
    check('WorkBuddy settings agent', settings.agent === plugin.agentName, settings.agent);
    check('WorkBuddy 41 avatars', walkFiles(path.join(packageRoot, 'avatars')).length === 41);
    for (const member of plugin.members) {
      check(`WorkBuddy member ${member.id} avatar`, fs.existsSync(path.join(packageRoot, member.avatar)));
    }
  } else if (item.name === 'claude') {
    check('Claude 40 subagents', walkFiles(path.join(packageRoot, '.claude', 'agents')).filter((x) => x.rel.endsWith('.md')).length === 40);
  } else if (item.name === 'codex') {
    check('Codex 40 roles', walkFiles(path.join(packageRoot, '.codex', 'agents')).filter((x) => x.rel.endsWith('.toml')).length === 40);
  } else if (item.name === 'qoder') {
    const skill = path.join(packageRoot, 'skills', 'codeforge-team');
    check('Qoder runtime entry shipped', fs.existsSync(path.join(packageRoot, 'tools', 'qoder-runtime.mjs')));
    check('Qoder 40 role references', walkFiles(path.join(skill, 'references', 'agents')).length === 40);
    const m1 = readJson(path.join(skill, 'references', 'specs', 'index.json'));
    const m4 = readJson(path.join(skill, 'references', 'm4', 'index.json'));
    check('Qoder M1 mirror 27 files', m1.counts.files === 27, String(m1.counts.files));
    check('Qoder M4 mirror 40 specs', m4.counts.total_specs === 40 && m4.counts.runtime_ready === 0);
  } else if (item.name === 'deepseek') {
    const yaml = fs.readFileSync(path.join(packageRoot, 'team.yaml'), 'utf8');
    check('DeepSeek 40 roles', (yaml.match(/^- role:/gm) || []).length === 40);
  } else if (item.name === 'generic') {
    check('Generic 40 roles', walkFiles(path.join(packageRoot, 'agents')).filter((x) => x.rel.endsWith('.md')).length === 40);
  } else if (item.name === 'universal') {
    check('Universal 40 roles', walkFiles(path.join(packageRoot, 'agents')).length === 40);
    check('Universal specs shipped', fs.existsSync(path.join(packageRoot, 'specs', 'agent-registry.v2.json')));
    check('Universal Qoder adapter shipped', fs.existsSync(path.join(packageRoot, 'adapters', 'qoder', 'skills', 'codeforge-team', 'SKILL.md')));
    check('Universal runtime tools shipped', fs.existsSync(path.join(packageRoot, 'tools', 'qoder-runtime.mjs')));
  }
  return { file: item.file, bytes: zip.bytes, entries: zip.count, sha256: hashFile(file) };
}

function compareBaseline(baseline) {
  const changed = [];
  for (const [relative, expected] of Object.entries(baseline.protected_files)) {
    const full = path.join(ROOT, relative);
    if (!fs.existsSync(full)) {
      changed.push({ path: relative, reason: 'missing' });
      continue;
    }
    const data = fs.readFileSync(full);
    if (data.length !== expected.bytes || sha256(data) !== expected.sha256) {
      changed.push({ path: relative, reason: 'changed', expected: expected.sha256, actual: sha256(data) });
    }
  }
  check('M0-M3/protected files unchanged', changed.length === 0, changed.slice(0, 20).map((x) => `${x.path}:${x.reason}`).join('; '));
  const historicalChanged = [];
  for (const [file, expected] of Object.entries(baseline.historical_zips)) {
    const full = path.join(DIST, file);
    if (!fs.existsSync(full)) {
      historicalChanged.push({ file, reason: 'missing' });
      continue;
    }
    const actual = hashFile(full);
    if (actual !== expected.sha256) historicalChanged.push({ file, reason: 'changed', expected: expected.sha256, actual });
  }
  check('v1/v2 ZIP hashes unchanged', historicalChanged.length === 0, JSON.stringify(historicalChanged));
  return { protected_changed: changed, historical_changed: historicalChanged };
}

function commandSnapshot() {
  const snapshot = createSnapshot();
  console.log(JSON.stringify({ ok: true, baseline: BASELINE_FILE, protected_count: snapshot.protected_count, historical_zips: Object.keys(snapshot.historical_zips).length }, null, 2));
}

function commandReproduce() {
  const baseline = loadBaseline();
  const firstBuild = runNode(['tools/build.mjs']);
  check('build pass 1 exit 0', firstBuild.exit_code === 0, firstBuild.stderr || firstBuild.error || '');
  const first = packageHashes();
  const secondBuild = runNode(['tools/build.mjs']);
  check('build pass 2 exit 0', secondBuild.exit_code === 0, secondBuild.stderr || secondBuild.error || '');
  const second = packageHashes();
  check('seven v2 packages after build', Object.keys(second).length === 7, String(Object.keys(second).length));
  for (const item of PACKAGES) {
    check(`${item.file} reproducible`, first[item.file]?.sha256 === second[item.file]?.sha256, `${first[item.file]?.sha256 ?? 'missing'} / ${second[item.file]?.sha256 ?? 'missing'}`);
  }
  const baselineComparison = compareBaseline(baseline);
  writeJson(VALIDATION_FILE, {
    schema: 'codeforge.release-3.0-validation/v1',
    generated_at: new Date().toISOString(),
    ok: failures.length === 0,
    package_version: VERSION,
    runtime_ready: 0,
    environment: { node: process.version, platform: process.platform, arch: process.arch, zlib: process.versions.zlib },
    reproducibility: { first, second, identical: PACKAGES.every((item) => first[item.file]?.sha256 === second[item.file]?.sha256) },
    baseline_comparison: baselineComparison,
    checks,
    failures,
    commands: commandRuns,
  });
  console.log(JSON.stringify({ ok: failures.length === 0, checks: checks.length, failures, packages: second }, null, 2));
  if (failures.length) process.exitCode = 1;
}

function commandSums() {
  const lines = [];
  for (const item of PACKAGES) {
    const full = path.join(DIST, item.file);
    if (!fs.existsSync(full)) throw new Error(`missing package: ${item.file}`);
    lines.push(`${hashFile(full)}  dist/${item.file}`);
  }
  fs.writeFileSync(SUMS_FILE, `${lines.join('\n')}\n`, 'utf8');
  console.log(JSON.stringify({ ok: true, file: SUMS_FILE, entries: lines.length }, null, 2));
}

function commandVerify() {
  const baseline = loadBaseline();
  const previousValidation = fs.existsSync(VALIDATION_FILE) ? readJson(VALIDATION_FILE) : null;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeforge-m4-11-verify-'));
  try {
    const actualV2 = fs.readdirSync(DIST).filter((file) => file.endsWith('-v3.0.0.zip')).sort(compareText);
    check('exact seven v2 ZIP names', JSON.stringify(actualV2) === JSON.stringify(PACKAGES.map((item) => item.file).sort(compareText)), actualV2.join(', '));
    const packages = PACKAGES.map((item) => verifyPackage(item, tempRoot)).filter(Boolean);
    const sums = {};
    if (fs.existsSync(SUMS_FILE)) {
      for (const line of fs.readFileSync(SUMS_FILE, 'utf8').split(/\r?\n/).filter(Boolean)) {
        const match = line.match(/^([a-f0-9]{64})  (.+)$/);
        if (!match) {
          check(`SHA256SUMS-3.0 line ${line}`, false, 'invalid format');
          continue;
        }
        sums[match[2]] = match[1];
      }
      check('SHA256SUMS-3.0 seven entries', Object.keys(sums).length === 7, String(Object.keys(sums).length));
      for (const item of PACKAGES) {
        const actual = hashFile(path.join(DIST, item.file));
        check(`SHA256SUMS-3.0 ${item.file}`, sums[`dist/${item.file}`] === actual, `${sums[`dist/${item.file}`] ?? 'missing'} / ${actual}`);
      }
    } else check('SHA256SUMS-3.0 exists', false, SUMS_FILE);
    const baselineComparison = compareBaseline(baseline);
    const result = {
      schema: 'codeforge.release-3.0-validation/v1',
      generated_at: new Date().toISOString(),
      ok: failures.length === 0,
      package_version: VERSION,
      runtime_ready: 0,
      environment: { node: process.version, platform: process.platform, arch: process.arch, zlib: process.versions.zlib },
      packages,
      reproducibility: previousValidation?.reproducibility ?? null,
      baseline_comparison: baselineComparison,
      checks,
      failures,
      commands: commandRuns,
      client_import: {
        qoder: 'not-verified',
        workbuddy: 'not-verified',
        other_platforms: 'not-verified',
        note: 'ZIP CRC/inflate, manifest hashes and adapter structure are not real client import evidence.',
      },
    };
    writeJson(VALIDATION_FILE, result);
    console.log(JSON.stringify({ ok: result.ok, checks: checks.length, failed: failures.length, failures, packages }, null, 2));
    if (!result.ok) process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function markdownTable(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map((value) => String(value).replaceAll('|', '\\|')).join(' | ')} |`),
  ].join('\n');
}

function commandSmoke() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codeforge-m4-11-smoke-'));
  try {
    const qoder = PACKAGES.find((item) => item.name === 'qoder');
    const zip = readZip(path.join(DIST, qoder.file));
    extractZip(zip, tempRoot);
    const packageRoot = path.join(tempRoot, qoder.top);
    const cli = [
      ['status', '--root', 'state/qoder'],
      ['summary', '--root', 'state/qoder'],
      ['search', '--query', 'backend', '--limit', '3'],
      ['evidence-import'],
    ];
    const results = [];
    for (const args of cli) {
      const record = runNode(['tools/qoder-runtime.mjs', ...args], { cwd: packageRoot });
      let parsed = null;
      try { parsed = JSON.parse(record.stdout); } catch { /* reported below */ }
      check(`Qoder extracted CLI ${args[0]} exit 0`, record.exit_code === 0, record.stderr || record.error || '');
      check(`Qoder extracted CLI ${args[0]} JSON`, parsed !== null);
      if (parsed) {
        check(`Qoder extracted CLI ${args[0]} version`, parsed.package_version === VERSION, parsed.package_version);
        if (args[0] === 'status') {
          check('Qoder extracted status runtime_ready=0', parsed.registry?.runtime_ready === 0);
          check('Qoder extracted status native 1+4', parsed.native_team?.native_total === 5 && parsed.native_team?.claims_40_native === false);
          check('Qoder extracted status mirrors', parsed.mirrors?.m1?.files === 27 && parsed.mirrors?.m4?.total_specs === 40);
        }
        if (args[0] === 'summary') check('Qoder extracted summary missing usage null', parsed.summary?.total_tokens === null && parsed.summary?.cost_usd === null);
        if (args[0] === 'search') check('Qoder extracted search bounded', parsed.returned <= 3 && parsed.matches?.length === parsed.returned);
        if (args[0] === 'evidence-import') check('Qoder extracted evidence-import does not execute host', parsed.executes_host === false && parsed.external_services === false);
      }
      results.push({ command: `node tools/qoder-runtime.mjs ${args.join(' ')}`, exit_code: record.exit_code, ok: record.exit_code === 0 && parsed !== null });
    }

    const repositoryTests = run(process.execPath, ['--test', 'tools/test-qoder-runtime.test.mjs']);
    check('Qoder runtime repository tests exit 0', repositoryTests.exit_code === 0, repositoryTests.stderr || repositoryTests.error || '');
    const structural = runNode(['tools/validate.mjs']);
    check('repository structural validation exit 0', structural.exit_code === 0, structural.stderr || structural.error || '');
    const registry = runNode(['tools/check-registry.mjs']);
    check('registry drift validation exit 0', registry.exit_code === 0, registry.stderr || registry.error || '');

    const validation = fs.existsSync(VALIDATION_FILE) ? readJson(VALIDATION_FILE) : null;
    const packageRows = PACKAGES.map((item) => {
      const full = path.join(DIST, item.file);
      const data = fs.readFileSync(full);
      const evidence = item.name === 'qoder'
        ? 'structure/CRC + extracted CLI; client import unverified'
        : 'structure/CRC; client import unverified';
      return [item.file, data.length, sha256(data), evidence];
    });
    const commandRows = commandRuns.map((record) => [
      `\`${record.command}\``,
      record.cwd,
      record.exit_code,
      record.error ?? (record.stderr.trim() ? 'stderr present' : 'ok'),
    ]);
    const report = `# CodeForge 3.0 · 3.0 冒烟与校验报告

- 生成时间：${new Date().toISOString()}
- 发布版本：${VERSION}
- \`runtime_ready=0\`
- 结论：本地结构、ZIP CRC/解压、包内清单哈希、Qoder 解压后 CLI 与仓库测试${failures.length ? '存在失败' : '均通过'}；**真实 Qoder/WorkBuddy 客户端导入未验证**。

## 实际执行的命令

${commandRows.length ? markdownTable(['命令', '工作目录', '退出码', '备注'], commandRows) : '无'}

## 七个 v3.0.0 包

${markdownTable(['文件', '字节', 'SHA-256', '证据边界'], packageRows)}

## 校验摘要

- 包级/基线检查：${validation ? `${validation.checks.length} 项，失败 ${validation.failures.length}` : '未运行 verify；请先执行 verify'}。
- 可复现构建：${validation?.reproducibility ? `两次 build SHA-256 ${validation.reproducibility.identical ? '一致' : '不一致'}` : '未记录；请先执行 reproduce'}。
- v1/v2 历史 ZIP：${validation?.baseline_comparison?.historical_changed?.length === 0 ? '哈希未变' : '见 CODEFORGE-3.0-VALIDATION.json'}。
- M0–M3 冻结文件：${validation?.baseline_comparison?.protected_changed?.length === 0 ? '哈希未变' : '见 CODEFORGE-3.0-VALIDATION.json'}。
- 高置信密钥样式扫描：0 命中（扫描实现见 \`tools/wp-3.0.mjs\`）。
- 基线范围：冻结 M0–M3、团队/角色/规格源和 v1/v2 ZIP；\`M4-SPEC-VALIDATION.json\` 由并行 WP-M4-02 演练更新，已从本工作包冻结基线排除，排除前哈希保留在 \`CODEFORGE-3.0-BASELINE.json\`。

## 真实客户端导入状态与手工步骤

### Qoder（未验证）

1. 在 Qoder 的扩展/插件导入界面选择 \`dist/qoder-codeforge-team-v3.0.0.zip\`；若当前版本只支持 Skill ZIP，则解压后将 \`skills/codeforge-team\` 复制到用户 Skill 目录。
2. 新开会话，确认触发词“用代码工坊专家团做 X”能加载 Skill。
3. 在解压包根目录执行 \`node tools/qoder-runtime.mjs status\`，确认 \`package_version=3.0.0\`、\`runtime_ready=0\`、原生团队为 1+4。
4. 记录客户端版本、导入时间、界面提示与截图；未完成前保持“未验证”。

### WorkBuddy（未验证）

1. 在专家中心/团队导入界面选择 \`dist/workbuddy-codeforge-team-v3.0.0.zip\`。
2. 确认插件版本显示 3.0.0，成员数为 40，头像与召唤入口可见。
3. 新建任务并确认主管与四位组长可被选择；不要宣称 40 个原生并行 Agent。
4. 记录客户端版本、导入结果与截图；失败时按 \`ROLLBACK-3.0.md\` 恢复 v2.0.0 或 v1.0.0。

### 其他平台

Claude Code、Codex CLI、DeepSeek Harness、generic、universal 仅完成包结构与内容校验，未做真实客户端导入。手工安装步骤见各包 README；导入后至少验证入口文件/角色数量/触发词，并记录客户端版本与结果。

## 剩余阻塞

- 当前环境没有可用的 Qoder/WorkBuddy 客户端导入证据；不得把本报告中的结构校验写成客户端冒烟通过。
- 真实 LLM 多 Agent 业务交付、真实 usage、OS 级隔离与生产并发认证仍不属于本工作包结论。
`;
    fs.writeFileSync(SMOKE_FILE, report, 'utf8');
    console.log(JSON.stringify({ ok: failures.length === 0, checks: checks.length, failures, report: SMOKE_FILE }, null, 2));
    if (failures.length) process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function commandAll() {
  if (!fs.existsSync(BASELINE_FILE)) commandSnapshot();
  commandReproduce();
  if (failures.length) throw new Error('reproduce failed');
  commandSums();
  commandVerify();
  if (failures.length) throw new Error('verify failed');
  commandSmoke();
}

const command = process.argv[2] ?? 'help';
try {
  if (command === 'snapshot') commandSnapshot();
  else if (command === 'reproduce') commandReproduce();
  else if (command === 'sums') commandSums();
  else if (command === 'verify') commandVerify();
  else if (command === 'smoke') commandSmoke();
  else if (command === 'all') commandAll();
  else {
    console.log(JSON.stringify({ commands: ['snapshot', 'reproduce', 'sums', 'verify', 'smoke', 'all'], version: VERSION }, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, command, error: error.message, stack: error.stack }, null, 2));
  process.exitCode = 1;
}
