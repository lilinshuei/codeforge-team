import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'sandbox-policy.v1.json');
const POLICY = JSON.parse(fs.readFileSync(POLICY_FILE, 'utf8'));
const SHELL_META = /[;|&<>`$\n\r]/;

export function loadSandboxPolicy(file = POLICY_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function appendAudit(entry, policy) {
  const absolute = path.resolve(ROOT, policy.audit_file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.appendFileSync(absolute, `${JSON.stringify(entry)}\n`, 'utf8');
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function validateArgs(workspace, args) {
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length === 0) return 'empty or non-string argument';
    if (arg.includes('\0')) return 'null byte in argument';
    if (SHELL_META.test(arg)) return `shell metacharacter in argument: ${arg}`;
    if (/^([A-Za-z]:[\\/]|\\\\|\/)/.test(arg)) return `absolute path argument: ${arg}`;
    if (arg.split(/[\\/]+/).includes('..')) return `parent traversal in argument: ${arg}`;
  }
  const script = args.find((arg) => arg.endsWith('.js'));
  if (script) {
    const absolute = path.resolve(workspace, script);
    if (!inside(workspace, absolute)) return `script escapes workspace: ${script}`;
    if (!fs.existsSync(absolute)) return `script not found in workspace: ${script}`;
  }
  return null;
}

export function runSandboxed(options) {
  const started = Date.now();
  const policy = options.policy ?? (options.policyFile ? loadSandboxPolicy(options.policyFile) : POLICY);
  const ALLOWED = new Set(policy.allowed_commands);
  const DENIED = new Set(policy.denied_commands);
  const workspace = path.resolve(ROOT, options.workspace);
  const command = options.command ?? 'node';
  const args = options.args ?? [];
  const timeoutMs = Math.min(options.timeoutMs ?? policy.default_timeout_ms, policy.max_timeout_ms);
  const base = {
    at: new Date().toISOString(),
    workspace: path.relative(ROOT, workspace).replaceAll('\\', '/'),
    command,
    args,
    timeout_ms: timeoutMs,
    policy: policy.schema ?? null,
  };

  const reject = (reason) => {
    const result = { ok: false, denied: true, reason, status: null, timedOut: false, stdout: '', stderr: '' };
    appendAudit({ ...base, decision: 'deny', reason, exit_code: null, timed_out: false }, policy);
    return result;
  };

  if (!fs.existsSync(workspace)) return reject('workspace does not exist');
  if (!inside(path.join(ROOT, policy.workspace_root), workspace)) return reject('workspace outside sandbox root');
  if (!ALLOWED.has(command)) return reject(DENIED.has(command) ? `command denied by policy: ${command}` : `command not allowlisted: ${command}`);
  if (path.basename(command) !== command || /[\\/]/.test(command)) return reject('command must not contain path separators');
  if (args.some((arg) => ['-e', '--eval', '-p', '--print'].includes(arg))) return reject('node eval flags are denied');
  if (command === 'node' && !args.some((arg) => arg.endsWith('.js'))) return reject('node must run a workspace script');
  const argError = validateArgs(workspace, args);
  if (argError) return reject(argError);

  const env = {};
  for (const key of policy.allowed_env) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.CF_SANDBOX = '1';

  let result;
  try {
    result = spawnSync(command, args, {
      cwd: workspace,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: policy.max_output_bytes,
      windowsHide: true,
    });
  } catch (error) {
    const reason = error.code === 'ENOBUFS' ? 'output limit exceeded' : `spawn failed: ${error.message}`;
    appendAudit({ ...base, decision: 'deny', reason, exit_code: null, timed_out: false }, policy);
    return { ok: false, denied: false, reason, status: null, timedOut: false, stdout: '', stderr: '' };
  }

  const timedOut = Boolean(result.error && (result.error.code === 'ETIMEDOUT' || result.signal));
  const status = timedOut ? null : result.status;
  const ok = !timedOut && status === 0;
  const reason = timedOut ? 'timeout exceeded' : ok ? 'ok' : `exit code ${status}`;
  appendAudit({
    ...base,
    decision: ok ? 'allow' : timedOut ? 'timeout' : 'error',
    reason,
    exit_code: status,
    timed_out: timedOut,
    duration_ms: Date.now() - started,
  }, policy);
  return {
    ok,
    denied: false,
    reason,
    status,
    timedOut,
    stdout: (result.stdout ?? '').slice(0, 2000),
    stderr: (result.stderr ?? '').slice(0, 2000),
  };
}

export function readSandboxAudit(options = {}) {
  const policy = options.policy ?? (options.policyFile ? loadSandboxPolicy(options.policyFile) : POLICY);
  const absolute = path.resolve(ROOT, policy.audit_file);
  if (!fs.existsSync(absolute)) return [];
  return fs
    .readFileSync(absolute, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export const SANDBOX_POLICY = POLICY;
export const SANDBOX_POLICY_FILE = POLICY_FILE;