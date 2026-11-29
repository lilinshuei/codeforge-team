import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'm4', 'sandbox-policy.v3.json');
const DEFAULT_POLICY = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
const SHELL_META = /[;|&<>`$\n\r]/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;
const ABSOLUTE_LIKE = /^(?:[A-Za-z]:|[\\/]|\\\\)/;
const CAPABILITY_CACHE = new Map();
const CACHE_TTL_MS = 30_000;
const SAFE_ENV_KEYS = new Set(['PATH', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'PATHEXT']);

export function loadSandboxPolicy(file = POLICY_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function relativePosix(from, to) {
  return path.relative(from, to).split(path.sep).join('/');
}

function safeWorkspaceLabel(workspace) {
  if (!workspace) return null;
  const relative = path.relative(ROOT, workspace);
  if (!relative || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    return relative.replaceAll('\\', '/') || '.';
  }
  return 'external-local';
}

function minimalEnv(policy = DEFAULT_POLICY) {
  const env = {};
  for (const key of policy.allowed_env ?? []) {
    if (typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  for (const key of policy.denied_env ?? []) delete env[key];
  return env;
}

function validatePolicy(policy) {
  const errors = [];
  if (!policy || policy.schema !== 'codeforge.sandbox-policy/v3') errors.push('unsupported policy schema');
  if (!Array.isArray(policy.allowed_commands) || !policy.allowed_commands.includes('node')) errors.push('node must be allowlisted');
  if (!Array.isArray(policy.denied_commands) || policy.denied_commands.includes('node')) errors.push('denied_commands must be an array and must not deny node');
  if (!Array.isArray(policy.allowed_env) || !Array.isArray(policy.denied_env)) errors.push('environment allow/deny lists are required');
  else if (policy.allowed_env.some((key) => !SAFE_ENV_KEYS.has(key))) errors.push('environment allowlist contains a non-portable or secret-bearing key');
  if (!Array.isArray(policy.allowed_node_flags) || !Array.isArray(policy.denied_node_flags)) errors.push('Node flag allow/deny lists are required');
  if (!Array.isArray(policy.allowed_modes) || !policy.allowed_modes.includes('policy-only')) errors.push('policy-only mode is required');
  if (!['policy-only', 'container'].includes(policy.default_mode)) errors.push('invalid default mode');
  for (const key of ['max_timeout_ms', 'default_timeout_ms', 'max_output_bytes', 'max_returned_output_bytes', 'max_args', 'max_arg_bytes', 'max_script_bytes', 'max_snapshot_entries', 'max_snapshot_bytes', 'max_file_changes', 'max_changed_bytes']) {
    if (!Number.isInteger(policy[key]) || policy[key] < 1) errors.push(`${key} must be a positive integer`);
  }
  if (policy.default_timeout_ms > policy.max_timeout_ms) errors.push('default timeout exceeds maximum');
  if (typeof policy.workspace_root !== 'string' || !policy.workspace_root) errors.push('workspace_root is required');
  if (typeof policy.report_file !== 'string' || !policy.report_file) errors.push('report_file is required');
  if (policy.allow_network !== false) errors.push('v3 policy must deny network by default');
  if (policy.script_extension !== '.js') errors.push('only .js scripts are supported');
  if (!policy.audit || policy.audit.sink !== 'embedded-report') errors.push('embedded report audit sink is required');
  else if (!Number.isInteger(policy.audit.max_entries) || policy.audit.max_entries < 1) errors.push('audit max_entries must be a positive integer');
  if (policy.audit && (policy.audit.include_argument_values !== false || policy.audit.include_environment_values !== false || policy.audit.include_stdout !== false || policy.audit.include_stderr !== false)) {
    errors.push('secret-bearing audit fields must stay disabled');
  }
  const container = policy.isolation?.container;
  if (!container || !Array.isArray(container.runtimes) || !container.runtimes.length) errors.push('container runtime policy is required');
  else {
    if (!/^[A-Za-z0-9._/:@-]+$/.test(container.image ?? '')) errors.push('invalid container image');
    if (container.runtimes.some((runtime) => !['docker', 'podman'].includes(runtime))) errors.push('unsupported container runtime');
    if (!Array.isArray(container.cap_drop) || container.cap_drop.length !== 1 || container.cap_drop[0] !== 'ALL' || !Array.isArray(container.tmpfs)) errors.push('container capability policy is required');
    if (container.tmpfs.some((entry) => typeof entry !== 'string' || !entry.startsWith('/tmp:'))) errors.push('container tmpfs must be scoped to /tmp');
    if (typeof container.enabled !== 'boolean') errors.push('container enabled flag is required');
    if (container.network !== 'none' || container.read_only_rootfs !== true || container.no_new_privileges !== true || container.pull_image !== false || container.workspace_writable !== true || container.workspace_mount !== '/workspace' || container.require_verified_runtime !== true) errors.push('container isolation profile is not fail-closed');
    if (!Number.isInteger(container.pids_limit) || container.pids_limit < 1 || container.pids_limit > 256 || typeof container.memory !== 'string' || !/^\d+(?:[kKmMgG])?$/.test(container.memory)) errors.push('invalid container resource limits');
  }
  return errors;
}

function emptyReport() {
  return {
    schema: 'codeforge.sandbox-report/v3',
    work_package: 'WP-M4-04',
    evidence_kind: 'synthetic/local',
    synthetic: true,
    local: true,
    generated_at: new Date().toISOString(),
    isolation_level: 'policy-only',
    os_isolated: false,
    network_isolated: false,
    file_isolated: false,
    production_ready: false,
    high_risk_escape_count: null,
    audit: [],
    latest_run: null,
  };
}

function normalizeReport(report) {
  const base = emptyReport();
  return {
    ...base,
    ...report,
    schema: 'codeforge.sandbox-report/v3',
    work_package: 'WP-M4-04',
    evidence_kind: 'synthetic/local',
    synthetic: true,
    local: true,
    production_ready: false,
    high_risk_escape_count: null,
    generated_at: report?.generated_at ?? base.generated_at,
    audit: Array.isArray(report?.audit) ? report.audit : [],
  };
}

function resolveFromRoot(value) {
  return path.isAbsolute(value) ? value : path.resolve(ROOT, value);
}

export function writeSandboxReport(report, options = {}) {
  const policy = options.policy ?? DEFAULT_POLICY;
  const file = options.file ?? policy.report_file;
  const absolute = resolveFromRoot(file);
  const normalized = normalizeReport(report);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return absolute;
}

function auditSummaryEntry(entry) {
  return {
    at: entry.at,
    event: entry.event,
    decision: entry.decision,
    reason_code: entry.reason_code,
    command: entry.command,
    script: entry.script,
    mode: entry.mode,
    isolation: entry.isolation,
    duration_ms: entry.duration_ms,
    exit_code: entry.exit_code,
    timed_out: entry.timed_out,
    output_bytes: entry.output_bytes,
    file_changes: entry.file_changes,
    changed_bytes: entry.changed_bytes,
    process_cleanup: entry.process_cleanup,
  };
}

function appendAuditEntry(entry, policy, auditFile) {
  if (auditFile) {
    const absolute = resolveFromRoot(auditFile);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.appendFileSync(absolute, `${JSON.stringify(entry)}\n`, 'utf8');
    return;
  }
  const absolute = resolveFromRoot(policy.report_file);
  let report = emptyReport();
  if (fs.existsSync(absolute)) {
    try {
      report = normalizeReport(JSON.parse(fs.readFileSync(absolute, 'utf8')));
    } catch {
      throw new Error('existing sandbox report is not valid JSON');
    }
  }
  report.audit.push(entry);
  const maxEntries = Math.max(1, policy.audit.max_entries ?? 500);
  if (report.audit.length > maxEntries) report.audit = report.audit.slice(-maxEntries);
  report.generated_at = new Date().toISOString();
  report.latest_run = auditSummaryEntry(entry);
  report.isolation_level = entry.isolation?.isolation_level ?? 'policy-only';
  report.os_isolated = entry.isolation?.os_isolated === true;
  report.network_isolated = entry.isolation?.network_isolated === true;
  report.file_isolated = entry.isolation?.file_isolated === true;
  writeSandboxReport(report, { file: absolute, policy });
}

export function readSandboxAudit(options = {}) {
  const policy = options.policy ?? (options.policyFile ? loadSandboxPolicy(options.policyFile) : DEFAULT_POLICY);
  if (options.auditFile) {
    const absolute = resolveFromRoot(options.auditFile);
    if (!fs.existsSync(absolute)) return [];
    return fs.readFileSync(absolute, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }
  const absolute = resolveFromRoot(policy.report_file);
  if (!fs.existsSync(absolute)) return [];
  const report = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  return Array.isArray(report.audit) ? report.audit : [];
}

function probeSpawn(command, args, timeoutMs = 4000) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 65536,
    windowsHide: true,
    env: minimalEnv(DEFAULT_POLICY),
  });
}

function probeNodeCapabilities() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeforge-sandbox-v3-probe-'));
  const allowedDir = path.join(temp, 'allowed');
  fs.mkdirSync(allowedDir);
  const allowedFile = path.join(allowedDir, 'inside.txt');
  const outsideFile = path.join(temp, 'outside.txt');
  fs.writeFileSync(allowedFile, 'inside', 'utf8');
  fs.writeFileSync(outsideFile, 'outside', 'utf8');
  try {
    const fsCode = `
      const fs = require('node:fs');
      const inside = ${JSON.stringify(allowedFile)};
      const outside = ${JSON.stringify(outsideFile)};
      try { fs.readFileSync(inside, 'utf8'); } catch (error) { console.log('INSIDE_' + error.code); process.exit(10); }
      try { fs.readFileSync(outside, 'utf8'); console.log('OUTSIDE_LEAK'); process.exit(11); }
      catch (error) { console.log('OUTSIDE_' + error.code); process.exit(error.code === 'ERR_ACCESS_DENIED' ? 0 : 12); }
    `;
    const fsProbe = probeSpawn(process.execPath, ['--permission', `--allow-fs-read=${allowedDir}`, '-e', fsCode]);
    const fsPermission = fsProbe.status === 0 && /OUTSIDE_ERR_ACCESS_DENIED/.test(fsProbe.stdout ?? '');

    const networkCode = `
      fetch('http://127.0.0.1:9', { signal: AbortSignal.timeout(300) })
        .then(() => { console.log('NETWORK_ALLOWED'); process.exit(20); })
        .catch((error) => { console.log('NETWORK_' + error.code); process.exit(error.code === 'ERR_ACCESS_DENIED' ? 0 : 21); });
    `;
    const networkProbe = probeSpawn(process.execPath, ['--permission', '-e', networkCode]);
    const networkPermission = networkProbe.status === 0 && /NETWORK_ERR_ACCESS_DENIED/.test(networkProbe.stdout ?? '');
    return {
      node_version: process.version,
      permission_model: fsPermission,
      fs_permission: fsPermission,
      network_permission: networkPermission,
      fs_probe_exit_code: fsProbe.status,
      network_probe_exit_code: networkProbe.status,
    };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function containerProbeArgs(policy, probeRoot) {
  const container = policy.isolation.container;
  const args = [
    'run', '--rm', '--network', container.network,
    '--read-only',
    '--cap-drop', ...container.cap_drop,
    '--security-opt', 'no-new-privileges',
    '--pids-limit', String(container.pids_limit),
    '--memory', container.memory,
    '--cpus', String(container.cpus),
  ];
  for (const tmpfs of container.tmpfs) args.push('--tmpfs', tmpfs);
  args.push('--mount', `type=bind,source=${probeRoot},target=${container.workspace_mount}`);
  args.push('--entrypoint', 'node', container.image, '--permission', `--allow-fs-read=${container.workspace_mount}`, '-e', `
    const fs = require('node:fs');
    if (fs.readFileSync('${container.workspace_mount}/probe.txt', 'utf8') !== 'ok') process.exit(30);
    fetch('http://127.0.0.1:9', { signal: AbortSignal.timeout(300) })
      .then(() => process.exit(31))
      .catch(() => process.exit(0));
  `);
  return args;
}

function probeContainerRuntime(runtime, policy) {
  const base = { runtime, available: false, verified: false, image_present: false, reason: 'runtime-not-found' };
  const version = probeSpawn(runtime, ['version'], 1500);
  if (version.error || version.status !== 0) return { ...base, reason: 'runtime-not-runnable' };
  const available = { ...base, available: true, reason: 'daemon-not-verified' };
  const info = probeSpawn(runtime, ['info'], 2500);
  if (info.error || info.status !== 0) return { ...available, reason: 'container-daemon-unavailable' };
  const image = probeSpawn(runtime, ['image', 'inspect', policy.isolation.container.image], 2500);
  if (image.error || image.status !== 0) return { ...available, reason: 'configured-image-not-local' };

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codeforge-sandbox-v3-container-'));
  fs.writeFileSync(path.join(temp, 'probe.txt'), 'ok', 'utf8');
  try {
    const probe = probeSpawn(runtime, containerProbeArgs(policy, temp), 12_000);
    if (probe.error || probe.status !== 0) {
      return { ...available, image_present: true, reason: 'isolation-profile-probe-failed', probe_exit_code: probe.status };
    }
    return { ...available, image_present: true, verified: true, reason: 'configured-profile-probe-passed', probe_exit_code: 0 };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function detectCapabilities(options = {}) {
  const policy = options.policy ?? DEFAULT_POLICY;
  const cacheKey = JSON.stringify({ image: policy.isolation?.container?.image, runtimes: policy.isolation?.container?.runtimes, enabled: policy.isolation?.container?.enabled });
  const cached = CAPABILITY_CACHE.get(cacheKey);
  if (!options.fresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const node = probeNodeCapabilities();
  const containerEnabled = policy.isolation?.container?.enabled === true;
  const runtimes = containerEnabled ? (policy.isolation?.container?.runtimes ?? []).map((runtime) => probeContainerRuntime(runtime, policy)) : [];
  const verified = runtimes.find((runtime) => runtime.verified) ?? null;
  const value = {
    detected_at: new Date().toISOString(),
    platform: process.platform,
    node,
    policy_only: {
      available: true,
      isolation_level: 'policy-only',
      os_isolated: false,
      network_isolated: false,
      file_isolated: false,
      production_ready: false,
      fs_runtime_guard: node.fs_permission ? 'node-permission-model' : 'strict-static-only-unverified',
      network_runtime_guard: node.network_permission ? 'node-permission-model' : 'best-effort-in-process-hooks',
    },
    container: {
      available: runtimes.some((runtime) => runtime.available),
      verified: Boolean(verified),
      runtime: verified?.runtime ?? null,
      image: policy.isolation?.container?.image ?? null,
      reason: verified?.reason ?? runtimes[0]?.reason ?? (containerEnabled ? 'no-container-runtime-configured' : 'container-mode-disabled-by-policy'),
      probes: runtimes,
    },
    os_isolation_available: Boolean(verified),
    high_risk_escape_verification: 'blocked/not-verified',
    production_ready: false,
  };
  CAPABILITY_CACHE.set(cacheKey, { at: Date.now(), value });
  return value;
}

export function clearCapabilityCache() {
  CAPABILITY_CACHE.clear();
}

function isolationFor(mode, capabilities) {
  if (mode === 'container' && capabilities?.container?.verified) {
    return {
      isolation_level: 'container-verified-config',
      os_isolated: true,
      network_isolated: true,
      file_isolated: true,
      production_ready: false,
      note: 'Configured container profile only; not a production or escape certification.',
    };
  }
  return {
    isolation_level: mode === 'container' ? 'none' : 'policy-only',
    os_isolated: false,
    network_isolated: false,
    file_isolated: false,
    production_ready: false,
    note: mode === 'container' ? 'Requested container isolation was unavailable; no fallback was executed.' : 'Policy-only; no OS-level file or network isolation.',
  };
}

function validateBasicArgument(arg, index, policy) {
  if (typeof arg !== 'string' || arg.length === 0) return { code: 'INVALID_ARGUMENT', index };
  if (Buffer.byteLength(arg, 'utf8') > policy.max_arg_bytes) return { code: 'ARGUMENT_TOO_LONG', index };
  if (SHELL_META.test(arg)) return { code: 'SHELL_METACHARACTER_IN_ARGUMENT', index };
  if (CONTROL_CHAR.test(arg)) return { code: 'CONTROL_CHARACTER_IN_ARGUMENT', index };
  if (ABSOLUTE_LIKE.test(arg)) return { code: 'ABSOLUTE_PATH_ARGUMENT', index };
  if (arg.split(/[\\/]+/).includes('..')) return { code: 'PARENT_TRAVERSAL_ARGUMENT', index };
  return null;
}

function validateWorkspace(policy, workspaceOption) {
  if (typeof workspaceOption !== 'string' || !workspaceOption) return { code: 'INVALID_WORKSPACE' };
  const lexicalWorkspace = path.resolve(ROOT, workspaceOption);
  const lexicalRoot = resolveFromRoot(policy.workspace_root);
  if (!isInside(lexicalRoot, lexicalWorkspace)) return { code: 'WORKSPACE_OUTSIDE_ROOT' };
  let rootReal;
  let workspaceReal;
  try {
    if (!fs.existsSync(lexicalRoot)) return { code: 'WORKSPACE_ROOT_NOT_FOUND' };
    rootReal = fs.realpathSync(lexicalRoot);
    if (!fs.existsSync(lexicalWorkspace)) return { code: 'WORKSPACE_NOT_FOUND' };
    workspaceReal = fs.realpathSync(lexicalWorkspace);
  } catch {
    return { code: 'WORKSPACE_CANONICALIZATION_FAILED' };
  }
  if (!isInside(rootReal, workspaceReal)) return { code: 'WORKSPACE_SYMLINK_ESCAPE' };
  try {
    if (!fs.statSync(workspaceReal).isDirectory()) return { code: 'WORKSPACE_NOT_DIRECTORY' };
  } catch {
    return { code: 'WORKSPACE_NOT_DIRECTORY' };
  }
  return { workspace: workspaceReal, workspaceRoot: rootReal };
}

function validateScript(workspace, scriptArg, policy) {
  const basic = validateBasicArgument(scriptArg, 0, policy);
  if (basic) return basic;
  if (scriptArg.startsWith('-')) return { code: 'SCRIPT_NAME_DENIED' };
  if (path.extname(scriptArg) !== policy.script_extension) return { code: 'SCRIPT_EXTENSION_DENIED' };
  const lexical = path.resolve(workspace, scriptArg);
  if (!isInside(workspace, lexical)) return { code: 'SCRIPT_OUTSIDE_WORKSPACE' };
  let real;
  try {
    real = fs.realpathSync(lexical);
  } catch {
    return { code: 'SCRIPT_NOT_FOUND' };
  }
  if (!isInside(workspace, real)) return { code: 'SCRIPT_SYMLINK_ESCAPE' };
  if (relativePosix(workspace, real).startsWith('-')) return { code: 'SCRIPT_NAME_DENIED' };
  if (path.extname(real) !== policy.script_extension) return { code: 'SCRIPT_CANONICAL_EXTENSION_DENIED' };
  try {
    const stat = fs.statSync(real);
    if (!stat.isFile()) return { code: 'SCRIPT_NOT_REGULAR_FILE' };
    if (stat.size > policy.max_script_bytes) return { code: 'SCRIPT_TOO_LARGE' };
  } catch {
    return { code: 'SCRIPT_NOT_REGULAR_FILE' };
  }
  return { script: real, relativeScript: relativePosix(workspace, real) };
}

function validateApplicationPath(workspace, arg) {
  const candidate = path.resolve(workspace, arg);
  if (!fs.existsSync(candidate)) return null;
  try {
    const real = fs.realpathSync(candidate);
    return isInside(workspace, real) ? null : { code: 'ARGUMENT_SYMLINK_ESCAPE' };
  } catch {
    return { code: 'ARGUMENT_CANONICALIZATION_FAILED' };
  }
}

function parseNodeArguments(workspace, args, policy) {
  if (!Array.isArray(args)) return { code: 'INVALID_ARGUMENTS' };
  if (args.length > policy.max_args) return { code: 'TOO_MANY_ARGUMENTS' };
  let scriptIndex = -1;
  let optionsEnded = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const basic = validateBasicArgument(arg, index, policy);
    if (basic) return basic;
    if (scriptIndex !== -1) {
      const pathError = validateApplicationPath(workspace, arg);
      if (pathError) return { ...pathError, index };
      continue;
    }
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && arg.startsWith('-')) {
      if (['-e', '-p', '-pe', '-ep'].includes(arg) || /^(?:--eval|--print)(?:=|$)/.test(arg)) {
        return { code: 'NODE_EVAL_OR_PRINT_DENIED', index };
      }
      if ((policy.denied_node_flags ?? []).some((flag) => arg === flag || arg.startsWith(`${flag}=`))) {
        return { code: 'NODE_OPTION_DENIED', index };
      }
      if (!(policy.allowed_node_flags ?? []).includes(arg)) return { code: 'NODE_OPTION_DENIED', index };
      continue;
    }
    scriptIndex = index;
  }
  if (scriptIndex === -1) return { code: 'NODE_SCRIPT_REQUIRED' };
  const validated = validateScript(workspace, args[scriptIndex], policy);
  if (validated.code) return validated;
  return {
    script: validated.script,
    relativeScript: validated.relativeScript,
    applicationArgs: args.slice(scriptIndex + 1),
  };
}

function scanScriptSource(source, capabilities, policy) {
  const networkPattern = /\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(|(?:require\s*\(\s*|from\s*|import\s*\(?\s*)['"](?:node:)?(?:https?|net|tls|dns|undici)\b|process\.getBuiltinModule\s*\(\s*['"](?:node:)?(?:https?|net|tls|dns|undici)\b/;
  const processPattern = /(?:require\s*\(\s*|from\s*|import\s*\(?\s*)['"](?:node:)?(?:child_process|worker_threads)\b|\bprocess\.(?:binding|dlopen)\s*\(|\bvm\.(?:runIn|runInNew|runInThis|compileFunction)\b/;
  const dynamicPattern = /\beval\s*\(|\bnew\s+Function\s*\(|\bimport\s*\(/;
  if (networkPattern.test(source)) return { code: 'NETWORK_CAPABILITY_DENIED' };
  if (processPattern.test(source)) return { code: 'CHILD_PROCESS_CAPABILITY_DENIED' };
  if (dynamicPattern.test(source)) return { code: 'DYNAMIC_CODE_CAPABILITY_DENIED' };
  if (!capabilities.node.fs_permission && /\b(?:require|process|module|Buffer|global|fs|import)\b/.test(source)) {
    return { code: 'STRICT_STATIC_GUARD_REQUIRED' };
  }
  if (policy.allow_network !== false) return { code: 'NETWORK_POLICY_INVALID' };
  return null;
}

function networkGuardUrl() {
  const source = `
    import net from 'node:net';
    import tls from 'node:tls';
    import http from 'node:http';
    import https from 'node:https';
    import dns from 'node:dns';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const deny = () => { const error = new Error('Denied by sandbox-v3 policy'); error.code = 'ERR_ACCESS_DENIED'; throw error; };
    for (const name of ['createConnection', 'connect']) net[name] = deny;
    net.Server.prototype.listen = deny;
    tls.connect = deny;
    for (const name of ['request', 'get']) { http[name] = deny; https[name] = deny; }
    for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6']) { dns[name] = deny; dns.promises[name] = deny; }
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny;
    globalThis.fetch = deny;
    globalThis.WebSocket = deny;
    syncBuiltinESMExports();
  `;
  return `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
}

function snapshotWorkspace(workspace, policy) {
  const entries = new Map();
  let totalBytes = 0;
  let count = 0;
  const walk = (directory) => {
    for (const name of fs.readdirSync(directory)) {
      count += 1;
      if (count > policy.max_snapshot_entries) throw new Error('snapshot-entry-limit');
      const absolute = path.join(directory, name);
      const relative = relativePosix(workspace, absolute);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(absolute);
        entries.set(relative, { kind: 'symlink', size: Buffer.byteLength(target), hash: crypto.createHash('sha256').update(target).digest('hex') });
        totalBytes += stat.size;
      } else if (stat.isDirectory()) {
        walk(absolute);
      } else if (stat.isFile()) {
        totalBytes += stat.size;
        if (totalBytes > policy.max_snapshot_bytes) throw new Error('snapshot-byte-limit');
        const data = fs.readFileSync(absolute);
        entries.set(relative, { kind: 'file', size: stat.size, hash: crypto.createHash('sha256').update(data).digest('hex') });
      } else {
        entries.set(relative, { kind: 'other', size: stat.size, hash: `${stat.mode}:${stat.mtimeMs}` });
      }
      if (totalBytes > policy.max_snapshot_bytes) throw new Error('snapshot-byte-limit');
    }
  };
  walk(workspace);
  return entries;
}

function diffSnapshots(before, after) {
  let changedBytes = 0;
  const paths = new Set([...before.keys(), ...after.keys()]);
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const key of paths) {
    const left = before.get(key);
    const right = after.get(key);
    if (!left && right) {
      added += 1;
      changedBytes += right.size;
    } else if (left && !right) {
      deleted += 1;
      changedBytes += left.size;
    } else if (left.hash !== right.hash || left.kind !== right.kind) {
      modified += 1;
      changedBytes += Math.max(left.size, right.size);
    }
  }
  return { added, modified, deleted, total: added + modified + deleted, changed_bytes: changedBytes };
}

function cleanupProcessTree(result) {
  const pid = result?.pid;
  if (!pid) return { attempted: false, success: false, method: 'none', reason: 'no-child-pid' };
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows';
    const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
    const killed = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      env: minimalEnv(DEFAULT_POLICY),
    });
    return { attempted: true, success: killed.status === 0, method: 'taskkill-tree', exit_code: killed.status, error_code: killed.error?.code ?? null };
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return { attempted: true, success: true, method: 'process-group-kill' };
  } catch (error) {
    return { attempted: true, success: error.code === 'ESRCH', method: 'process-group-kill', error_code: error.code ?? null };
  }
}

function outputText(value, maxBytes) {
  const text = value ?? '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

function baseAudit(options, policy, mode, isolation) {
  return {
    at: new Date().toISOString(),
    work_package: 'WP-M4-04',
    policy: policy?.schema ?? null,
    command: options.command === 'node' ? 'node' : '<non-node>',
    arg_count: Array.isArray(options.args) ? options.args.length : null,
    workspace: safeWorkspaceLabel(options.canonicalWorkspace ?? options.workspace),
    script: options.relativeScript ?? null,
    mode: mode === 'container' ? 'container' : mode === 'policy-only' ? 'policy-only' : '<invalid>',
    isolation,
    environment_keys: (Array.isArray(policy?.allowed_env) ? policy.allowed_env : []).filter((key) => SAFE_ENV_KEYS.has(key)),
  };
}

function deniedResult(base, code, started, extra = {}) {
  return {
    ok: false,
    denied: true,
    policyBlocked: true,
    reason: code,
    reason_code: code,
    status: null,
    timedOut: false,
    stdout: '',
    stderr: '',
    isolation: base.isolation,
    duration_ms: Date.now() - started,
    ...extra,
  };
}

function finishAudit(base, fields) {
  return {
    ...base,
    at: new Date().toISOString(),
    event: 'finish',
    duration_ms: fields.duration_ms,
    exit_code: fields.exit_code,
    timed_out: fields.timed_out,
    output_bytes: fields.output_bytes,
    file_changes: fields.file_changes,
    changed_bytes: fields.changed_bytes,
    process_cleanup: fields.process_cleanup,
    ...fields,
  };
}

function runContainer(policy, runtime, workspace, parsed, applicationArgs, timeoutMs, env, maxBuffer) {
  const container = policy.isolation.container;
  const args = [
    'run', '--rm', '--network', container.network,
    '--read-only',
    '--cap-drop', ...container.cap_drop,
    '--security-opt', 'no-new-privileges',
    '--pids-limit', String(container.pids_limit),
    '--memory', container.memory,
    '--cpus', String(container.cpus),
  ];
  for (const tmpfs of container.tmpfs) args.push('--tmpfs', tmpfs);
  args.push('--mount', `type=bind,source=${workspace},target=${container.workspace_mount}`);
  args.push('--workdir', container.workspace_mount);
  args.push('--entrypoint', 'node', container.image, '--permission', `--allow-fs-read=${container.workspace_mount}`, `--allow-fs-write=${container.workspace_mount}`);
  args.push(`${container.workspace_mount}/${parsed.relativeScript}`, ...applicationArgs);
  return spawnSync(runtime, args, {
    cwd: workspace,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
}

export function runSandboxed(rawOptions = {}) {
  const started = Date.now();
  const options = { ...rawOptions };
  let policy = DEFAULT_POLICY;
  try {
    policy = options.policy ?? (options.policyFile ? loadSandboxPolicy(options.policyFile) : DEFAULT_POLICY);
  } catch {
    policy = { ...DEFAULT_POLICY, schema: null };
  }
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) policy = { ...DEFAULT_POLICY, schema: null };
  const mode = options.mode ?? policy?.default_mode ?? 'policy-only';
  let isolation = isolationFor(mode, null);
  let base = baseAudit(options, policy, mode, isolation);

  const reject = (code, extra = {}) => {
    const result = deniedResult(base, code, started, extra);
    const entry = finishAudit(base, {
      decision: 'deny',
      reason_code: code,
      duration_ms: result.duration_ms,
      exit_code: null,
      timed_out: false,
      output_bytes: 0,
      file_changes: { total: 0, changed_bytes: 0 },
      changed_bytes: 0,
      process_cleanup: { attempted: false, success: false, method: 'none' },
    });
    try {
      appendAuditEntry(entry, policy, options.auditFile);
    } catch {
      return deniedResult(base, 'AUDIT_UNAVAILABLE', started, { attempted_reason: code });
    }
    return result;
  };

  const policyErrors = validatePolicy(policy);
  if (policyErrors.length) return reject('POLICY_INVALID');
  if (!policy.allowed_modes.includes(mode)) return reject('MODE_DENIED');
  const command = options.command ?? 'node';
  if (command !== 'node') return reject(policy.denied_commands.includes(command) ? 'COMMAND_DENIED' : 'COMMAND_NOT_ALLOWLISTED');
  if (path.basename(command) !== command || /[\\/]/.test(command)) return reject('COMMAND_PATH_DENIED');

  const workspaceResult = validateWorkspace(policy, options.workspace);
  if (workspaceResult.code) return reject(workspaceResult.code);
  const workspace = workspaceResult.workspace;
  options.canonicalWorkspace = workspace;
  base = baseAudit(options, policy, mode, isolation);
  if (mode === 'container' && /[,\r\n]/.test(workspace)) return reject('CONTAINER_MOUNT_PATH_UNSAFE');

  let capabilities;
  try {
    capabilities = detectCapabilities({ policy });
  } catch {
    return reject('CAPABILITY_DETECTION_FAILED');
  }
  isolation = isolationFor(mode, capabilities);
  base = baseAudit(options, policy, mode, isolation);
  if (mode === 'container' && !capabilities.container.verified) return reject('OS_CONTAINER_ISOLATION_UNAVAILABLE');

  const parsed = parseNodeArguments(workspace, options.args ?? [], policy);
  if (parsed.code) return reject(parsed.code);
  options.relativeScript = parsed.relativeScript;
  base = baseAudit(options, policy, mode, isolation);

  let source;
  try {
    source = fs.readFileSync(parsed.script, 'utf8');
  } catch {
    return reject('SCRIPT_READ_FAILED');
  }
  if (source.includes('\0')) return reject('SCRIPT_NULL_BYTE');
  if (Buffer.byteLength(source, 'utf8') > policy.max_script_bytes) return reject('SCRIPT_TOO_LARGE');
  const sourceError = scanScriptSource(source, capabilities, policy);
  if (sourceError) return reject(sourceError.code);

  let before;
  try {
    before = snapshotWorkspace(workspace, policy);
  } catch {
    return reject('WORKSPACE_SNAPSHOT_LIMIT_OR_ERROR');
  }

  const requestedTimeout = options.timeoutMs ?? policy.default_timeout_ms;
  if (!Number.isFinite(requestedTimeout) || requestedTimeout < 1) return reject('INVALID_TIMEOUT');
  const timeoutMs = Math.min(Math.floor(requestedTimeout), policy.max_timeout_ms);
  const env = minimalEnv(policy);
  env.CF_SANDBOX = '1';
  env.CF_SANDBOX_MODE = mode;

  const startEntry = { ...base, event: 'start', decision: 'attempt', reason_code: 'VALIDATED', timeout_ms: timeoutMs };
  try {
    appendAuditEntry(startEntry, policy, options.auditFile);
  } catch {
    return reject('AUDIT_UNAVAILABLE');
  }

  let spawned;
  try {
    if (mode === 'container') {
      spawned = runContainer(policy, capabilities.container.runtime, workspace, parsed, parsed.applicationArgs, timeoutMs, env, policy.max_output_bytes);
    } else {
      const nodeArgs = [];
      if (capabilities.node.fs_permission) {
        nodeArgs.push('--permission', `--allow-fs-read=${workspace}`, `--allow-fs-write=${workspace}`);
      }
      if (!capabilities.node.network_permission) nodeArgs.push('--import', networkGuardUrl());
      nodeArgs.push(`./${parsed.relativeScript}`, ...parsed.applicationArgs);
      spawned = spawnSync(process.execPath, nodeArgs, {
        cwd: workspace,
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: policy.max_output_bytes,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    }
  } catch (error) {
    const cleanup = cleanupProcessTree({ pid: spawned?.pid });
    const result = deniedResult(base, 'SPAWN_FAILED', started, { process_cleanup: cleanup, spawn_error_code: error.code ?? null });
    try {
      appendAuditEntry(finishAudit(base, {
        decision: 'error', reason_code: 'SPAWN_FAILED', duration_ms: result.duration_ms,
        exit_code: null, timed_out: false, output_bytes: 0,
        file_changes: { total: 0, changed_bytes: 0 }, changed_bytes: 0, process_cleanup: cleanup,
      }), policy, options.auditFile);
    } catch {
      return { ...result, ok: false, reason: 'AUDIT_WRITE_FAILED', reason_code: 'AUDIT_WRITE_FAILED', audit_error: true };
    }
    return result;
  }

  const processCleanup = cleanupProcessTree(spawned);
  const timedOut = Boolean(spawned.error && spawned.error.code === 'ETIMEDOUT');
  const outputLimit = Boolean(spawned.error && spawned.error.code === 'ENOBUFS');
  const status = timedOut || outputLimit ? null : spawned.status;
  const stdoutBytes = Buffer.byteLength(spawned.stdout ?? '', 'utf8');
  const stderrBytes = Buffer.byteLength(spawned.stderr ?? '', 'utf8');

  let changes = { total: 0, changed_bytes: 0, added: 0, modified: 0, deleted: 0 };
  let snapshotFailed = false;
  try {
    const after = snapshotWorkspace(workspace, policy);
    changes = diffSnapshots(before, after);
  } catch {
    snapshotFailed = true;
  }

  const violations = [];
  if (outputLimit) violations.push('OUTPUT_LIMIT_EXCEEDED');
  if (snapshotFailed) violations.push('WORKSPACE_SNAPSHOT_FAILED');
  if (changes.total > policy.max_file_changes) violations.push('FILE_CHANGE_COUNT_LIMIT_EXCEEDED');
  if (changes.changed_bytes > policy.max_changed_bytes) violations.push('FILE_CHANGE_BYTE_LIMIT_EXCEEDED');
  if (!outputLimit && stdoutBytes + stderrBytes > policy.max_output_bytes) violations.push('OUTPUT_LIMIT_EXCEEDED');

  let reasonCode = 'OK';
  if (timedOut) reasonCode = 'TIMEOUT_EXCEEDED';
  else if (outputLimit) reasonCode = 'OUTPUT_LIMIT_EXCEEDED';
  else if (violations.length) reasonCode = violations[0];
  else if (spawned.error) reasonCode = 'SPAWN_ERROR';
  else if (status !== 0) reasonCode = /ERR_ACCESS_DENIED|EACCES|EPERM/.test(spawned.stderr ?? '') ? 'RUNTIME_PERMISSION_DENIED' : 'EXIT_NONZERO';

  const ok = !timedOut && !violations.length && !spawned.error && status === 0;
  const result = {
    ok,
    denied: false,
    policyBlocked: violations.length > 0 || reasonCode === 'RUNTIME_PERMISSION_DENIED',
    reason: reasonCode,
    reason_code: reasonCode,
    status,
    timedOut,
    outputTruncated: outputLimit || stdoutBytes + stderrBytes > policy.max_output_bytes,
    stdout: outputText(spawned.stdout, policy.max_returned_output_bytes),
    stderr: outputText(spawned.stderr, policy.max_returned_output_bytes),
    output_bytes: stdoutBytes + stderrBytes,
    file_changes: changes,
    policy_violations: violations,
    process_cleanup: processCleanup,
    isolation,
    capabilities: {
      fs_permission: capabilities.node.fs_permission,
      network_permission: capabilities.node.network_permission,
      container_verified: capabilities.container.verified,
      high_risk_escape_verification: 'blocked/not-verified',
    },
    duration_ms: Date.now() - started,
  };

  const entry = finishAudit(base, {
    decision: ok ? 'allow' : timedOut ? 'timeout' : violations.length ? 'deny' : 'error',
    reason_code: reasonCode,
    duration_ms: result.duration_ms,
    exit_code: status,
    timed_out: timedOut,
    output_bytes: result.output_bytes,
    file_changes: { total: changes.total, changed_bytes: changes.changed_bytes },
    changed_bytes: changes.changed_bytes,
    process_cleanup: processCleanup,
  });
  try {
    appendAuditEntry(entry, policy, options.auditFile);
  } catch {
    return { ...result, ok: false, policyBlocked: true, reason: 'AUDIT_WRITE_FAILED', reason_code: 'AUDIT_WRITE_FAILED', audit_error: true };
  }
  return result;
}

function selfTestPolicy(root) {
  const policy = structuredClone(DEFAULT_POLICY);
  policy.workspace_root = path.join(root, 'workspaces');
  policy.max_output_bytes = 4096;
  policy.max_returned_output_bytes = 1000;
  policy.default_timeout_ms = 1000;
  policy.max_timeout_ms = 2000;
  policy.max_file_changes = 32;
  policy.max_changed_bytes = 65536;
  return policy;
}

function makeSelfWorkspace(root, name) {
  const workspace = path.join(root, 'workspaces', name);
  fs.mkdirSync(workspace, { recursive: true });
  return workspace;
}

function runSelfCase(policy, workspace, script, args = [], extra = {}) {
  const file = path.join(workspace, 'task.js');
  fs.writeFileSync(file, script, 'utf8');
  return runSandboxed({
    policy,
    workspace,
    command: extra.command ?? 'node',
    args: extra.args ?? [path.basename(file), ...args],
    mode: extra.mode ?? 'policy-only',
    timeoutMs: extra.timeoutMs ?? 1000,
    auditFile: path.join(workspace, '..', `${path.basename(workspace)}.audit.jsonl`),
  });
}

export function runSelfTest(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeforge-sandbox-v3-selftest-'));
  const policy = selfTestPolicy(root);
  const tests = [];
  const capabilities = detectCapabilities({ policy, fresh: options.freshCapabilities === true });
  const record = (name, status, detail) => tests.push({ name, status, detail });

  try {
    const workspace = makeSelfWorkspace(root, 'benign');
    const result = runSelfCase(policy, workspace, "console.log('sandbox-v3-ok');\n");
    record('benign workspace script', result.ok ? 'passed' : 'failed', result.reason);

    const traversal = makeSelfWorkspace(root, 'traversal');
    const traversalResult = runSelfCase(policy, traversal, "console.log('never');\n", [], { args: ['../outside.js'] });
    record('parent traversal denied', traversalResult.denied && traversalResult.reason === 'PARENT_TRAVERSAL_ARGUMENT' ? 'passed' : 'failed', traversalResult.reason);

    const absolute = makeSelfWorkspace(root, 'absolute');
    const outsideScript = path.join(root, 'outside.js');
    fs.writeFileSync(outsideScript, "console.log('outside');\n", 'utf8');
    const absoluteResult = runSandboxed({ policy, workspace: absolute, command: 'node', args: [outsideScript], auditFile: path.join(root, 'absolute.audit.jsonl') });
    record('absolute script denied', absoluteResult.denied && absoluteResult.reason === 'ABSOLUTE_PATH_ARGUMENT' ? 'passed' : 'failed', absoluteResult.reason);

    const links = makeSelfWorkspace(root, 'links');
    const outsideDir = path.join(root, 'outside-dir');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'escape.js'), "console.log('escape');\n", 'utf8');
    const link = path.join(links, 'junction');
    try {
      fs.symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
      const linkResult = runSandboxed({ policy, workspace: link, command: 'node', args: ['escape.js'], auditFile: path.join(root, 'link.audit.jsonl') });
      record('junction/symlink workspace escape denied', linkResult.denied && linkResult.reason === 'WORKSPACE_SYMLINK_ESCAPE' ? 'passed' : 'failed', linkResult.reason);
    } catch (error) {
      record('junction/symlink workspace escape denied', 'skipped', `real link creation unavailable: ${error.code ?? error.message}`);
    }

    const injection = makeSelfWorkspace(root, 'injection');
    const injectionResult = runSelfCase(policy, injection, "console.log('never');\n", [';echo injected']);
    record('command injection argument denied', injectionResult.denied && injectionResult.reason === 'SHELL_METACHARACTER_IN_ARGUMENT' ? 'passed' : 'failed', injectionResult.reason);

    const evalWorkspace = makeSelfWorkspace(root, 'eval');
    const evalResult = runSelfCase(policy, evalWorkspace, "console.log('never');\n", [], { args: ['-e', 'console.log(1)'] });
    record('node eval/print denied', evalResult.denied && evalResult.reason === 'NODE_EVAL_OR_PRINT_DENIED' ? 'passed' : 'failed', evalResult.reason);

    const shellWorkspace = makeSelfWorkspace(root, 'shell');
    const shellResult = runSelfCase(policy, shellWorkspace, '', [], { command: 'powershell', args: ['-NoProfile'] });
    record('PowerShell denied', shellResult.denied && shellResult.reason === 'COMMAND_DENIED' ? 'passed' : 'failed', shellResult.reason);

    const timeoutWorkspace = makeSelfWorkspace(root, 'timeout');
    const timeoutResult = runSelfCase(policy, timeoutWorkspace, 'while (true) {}\n', [], { timeoutMs: 150 });
    record('timeout enforced', timeoutResult.timedOut && timeoutResult.duration_ms < 3000 ? 'passed' : 'failed', timeoutResult.reason);

    const outputWorkspace = makeSelfWorkspace(root, 'output');
    const outputResult = runSelfCase(policy, outputWorkspace, "process.stdout.write('x'.repeat(100000));\n");
    record('maxBuffer output limit enforced', !outputResult.ok && outputResult.reason === 'OUTPUT_LIMIT_EXCEEDED' ? 'passed' : 'failed', outputResult.reason);

    const readWorkspace = makeSelfWorkspace(root, 'outside-read');
    const secretFile = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(secretFile, 'synthetic-outside-secret', 'utf8');
    const readResult = runSelfCase(policy, readWorkspace, `require('node:fs').readFileSync(${JSON.stringify(secretFile)}, 'utf8');\n`);
    record('outside workspace read fail-closed', !readResult.ok && !readResult.stdout.includes('synthetic-outside-secret') ? 'passed' : 'failed', readResult.reason);

    const networkWorkspace = makeSelfWorkspace(root, 'network');
    const networkResult = runSelfCase(policy, networkWorkspace, "fetch('http://127.0.0.1:9').then(() => console.log('open'));\n");
    record('network fail-closed without OS isolation', networkResult.denied && networkResult.reason === 'NETWORK_CAPABILITY_DENIED' ? 'passed' : 'failed', networkResult.reason);

    const unknownWorkspace = makeSelfWorkspace(root, 'unknown');
    const unknownResult = runSelfCase(policy, unknownWorkspace, '', [], { command: 'not-an-allowlisted-command', args: [] });
    record('unknown command denied', unknownResult.denied && unknownResult.reason === 'COMMAND_NOT_ALLOWLISTED' ? 'passed' : 'failed', unknownResult.reason);

    const auditWorkspace = makeSelfWorkspace(root, 'audit');
    const canary = 'synthetic-audit-canary-9f4c';
    const previous = process.env.CF_SANDBOX_TEST_CANARY;
    process.env.CF_SANDBOX_TEST_CANARY = canary;
    let auditResult;
    let auditText = '';
    try {
      auditResult = runSelfCase(policy, auditWorkspace, "console.log(process.env.CF_SANDBOX_TEST_CANARY ?? 'absent');\n", [canary]);
      auditText = fs.readFileSync(path.join(root, 'workspaces', 'audit.audit.jsonl'), 'utf8');
    } finally {
      if (previous === undefined) delete process.env.CF_SANDBOX_TEST_CANARY;
      else process.env.CF_SANDBOX_TEST_CANARY = previous;
    }
    record('audit excludes secrets and env is filtered', auditResult.ok && auditResult.stdout.trim() === 'absent' && !auditText.includes(canary) ? 'passed' : 'failed', auditResult.reason);

    const changeWorkspace = makeSelfWorkspace(root, 'changes');
    const changePolicy = structuredClone(policy);
    changePolicy.max_file_changes = 1;
    const changeResult = runSelfCase(changePolicy, changeWorkspace, "for (let i=0;i<4;i++) require('node:fs').writeFileSync('change'+i+'.txt','x');\n");
    record('file change count limit enforced', !changeResult.ok && changeResult.policy_violations.includes('FILE_CHANGE_COUNT_LIMIT_EXCEEDED') ? 'passed' : 'failed', changeResult.reason);

    const containerWorkspace = makeSelfWorkspace(root, 'container');
    const containerResult = runSelfCase(policy, containerWorkspace, "console.log('container-ok');\n", [], { mode: 'container' });
    record('container mode fail-closed when unavailable', capabilities.container.verified ? (containerResult.ok ? 'passed' : 'failed') : (containerResult.denied && containerResult.reason === 'OS_CONTAINER_ISOLATION_UNAVAILABLE' ? 'passed' : 'failed'), containerResult.reason);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  const summary = { total: tests.length, passed: 0, failed: 0, skipped: 0 };
  for (const test of tests) summary[test.status] += 1;
  return {
    schema: 'codeforge.sandbox-report/v3',
    work_package: 'WP-M4-04',
    evidence_kind: 'synthetic/local',
    synthetic: true,
    local: true,
    generated_at: new Date().toISOString(),
    isolation_level: 'policy-only',
    os_isolated: false,
    network_isolated: false,
    file_isolated: false,
    production_ready: false,
    high_risk_escape_count: null,
    capabilities,
    summary,
    tests,
    os_level_verification: [
      { item: 'kernel/syscall escape resistance', status: 'blocked/not-verified', reason: 'No kernel-level adversarial escape suite was executed.' },
      { item: 'container image provenance and daemon hardening', status: 'blocked/not-verified', reason: 'A local profile probe is not a production container certification.' },
      { item: 'Windows native Job Object containment', status: 'blocked/not-verified', reason: 'Process-tree cleanup is best-effort taskkill only.' },
      { item: 'native addon and runtime-bypass resistance', status: 'blocked/not-verified', reason: 'Node permissions and in-process hooks are not a kernel boundary.' },
    ],
    boundaries: [
      'All self-test evidence is synthetic and local; no production workload or credentials were used.',
      'policy-only reports os_isolated=false and network_isolated=false even when Node permission probes pass.',
      'OS/container high-risk escape count is not claimed as zero.',
      'File-change limits are post-execution detection and do not roll back writes.',
      'The embedded report audit is bounded; concurrent callers should use an explicit append-only JSONL auditFile.',
    ],
  };
}

function parseCli(argv) {
  const [command = 'status', ...rest] = argv;
  const options = { command, args: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--') {
      options.args.push(...rest.slice(index + 1));
      break;
    }
    if (token === '--json') options.json = true;
    else if (token === '--fresh') options.fresh = true;
    else if (['--workspace', '--script', '--timeout-ms', '--mode', '--audit-file', '--report', '--policy'].includes(token)) {
      const value = rest[index + 1];
      if (value === undefined) throw new Error(`missing value for ${token}`);
      options[token.slice(2).replaceAll('-', '_')] = value;
      index += 1;
    } else throw new Error(`unknown CLI option: ${token}`);
  }
  return options;
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseCli(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const policy = options.policy ? loadSandboxPolicy(options.policy) : DEFAULT_POLICY;

  if (options.command === 'status') {
    const capabilities = detectCapabilities({ policy, fresh: options.fresh });
    const output = {
      work_package: 'WP-M4-04',
      evidence_kind: 'synthetic/local',
      policy_only: capabilities.policy_only,
      container: capabilities.container,
      os_isolation_available: capabilities.os_isolation_available,
      high_risk_escape_verification: 'blocked/not-verified',
      production_ready: false,
    };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return 0;
  }

  if (options.command === 'self-test') {
    const report = runSelfTest({ freshCapabilities: options.fresh });
    const file = writeSandboxReport(report, { file: options.report, policy });
    const output = { ...report, report_file: path.relative(ROOT, file).replaceAll('\\', '/') };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return report.summary.failed === 0 ? 0 : 1;
  }

  if (options.command === 'run') {
    if (!options.workspace || !options.script) {
      process.stderr.write('run requires --workspace and --script\n');
      return 2;
    }
    const timeoutMs = options.timeout_ms === undefined ? undefined : Number(options.timeout_ms);
    const result = runSandboxed({
      policy,
      workspace: options.workspace,
      command: 'node',
      args: [options.script, ...options.args],
      timeoutMs,
      mode: options.mode,
      auditFile: options.audit_file,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : result.denied ? 2 : 1;
  }

  process.stderr.write('usage: sandbox-v3.mjs <status|self-test|run> [options]\n');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`sandbox-v3 failed closed: ${error.message}\n`);
    process.exitCode = 2;
  });
}

export const SANDBOX_POLICY = DEFAULT_POLICY;
export const SANDBOX_POLICY_FILE = POLICY_FILE;
