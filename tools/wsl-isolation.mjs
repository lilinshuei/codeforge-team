import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_REPORT = path.join(ROOT, 'handoff', 'm4', 'wsl2-isolation.v1.json');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function decode(output) {
  const buffer = Buffer.isBuffer(output) ? output : Buffer.from(output ?? '');
  return buffer.includes(0) ? buffer.toString('utf16le').replaceAll('\0', '') : buffer.toString('utf8');
}

export function runWsl(args, options = {}) {
  const result = spawnSync('wsl.exe', ['-d', options.distro ?? 'Ubuntu', '--', ...args], {
    cwd: options.cwd ?? ROOT,
    encoding: 'buffer',
    timeout: options.timeoutMs ?? 120000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, WSL_UTF8: '1' },
  });
  return {
    ok: result.status === 0 && !result.error,
    code: result.status,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
    error: result.error?.message ?? null,
  };
}

function toWslPath(root, relative) {
  const absolute = path.resolve(root, relative);
  const match = absolute.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!match) throw new Error('WSL probe currently supports Windows drive paths only');
  return {
    path: `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`,
    mountPoint: `/mnt/${match[1].toLowerCase()}`,
  };
}

/**
 * Executable local OS/VM isolation probe. It does not certify a production host.
 */
export function probeWslIsolation(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const distro = options.distro ?? 'Ubuntu';
  const markerRelative = options.markerPath ?? 'state/m4/isolation-host-marker.txt';
  const markerPath = path.join(root, markerRelative);
  const markerWsl = toWslPath(root, markerRelative);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${crypto.randomBytes(24).toString('hex')}\n`, 'utf8');

  const environment = runWsl(['bash', '-lc', 'uname -a; id; cat /etc/os-release'], { distro });
  const mountScript = [
    'set -e',
    `test -f '${markerWsl.path}'`,
    `mount -t tmpfs tmpfs ${markerWsl.mountPoint}`,
    `if test -f '${markerWsl.path}'; then echo HOST_MARKER_VISIBLE; exit 1; else echo HOST_MARKER_BLOCKED; fi`,
    `if touch '${markerWsl.path}' 2>/dev/null; then echo HOST_WRITE_ALLOWED; exit 1; else echo HOST_WRITE_BLOCKED; fi`,
    `if test -e /proc/1/root${markerWsl.path}; then echo PROC_ROOT_ESCAPE; exit 1; else echo PROC_ROOT_BLOCKED; fi`,
  ].join('; ');
  const mount = runWsl(['unshare', '--mount', '--pid', '--fork', '--mount-proc', 'bash', '-lc', mountScript], { distro });
  const restored = runWsl(['bash', '-lc', `test -f '${markerWsl.path}' && echo HOST_MARKER_RESTORED`], { distro });
  const pid = runWsl(['unshare', '--mount', '--pid', '--fork', '--mount-proc', 'bash', '-lc', 'ps -p 1 -o pid=,comm='], { distro });
  const network = runWsl(['unshare', '--net', 'ip', 'link', 'show'], { distro });
  const links = network.stdout.split(/\r?\n/).filter((line) => /^\d+:/.test(line)).map((line) => line.match(/^\d+:\s+([^:]+)/)?.[1]).filter(Boolean);
  const small = runWsl(['prlimit', '--as=268435456', '--', 'python3', '-c', "a=bytearray(64*1024*1024); print('SMALL_ALLOCATION_OK')"], { distro });
  const large = runWsl(['prlimit', '--as=268435456', '--', 'python3', '-c', "a=bytearray(400*1024*1024); print('LARGE_ALLOCATION_UNEXPECTED')"], { distro });

  const checks = {
    environment: environment.ok,
    host_marker_blocked: mount.ok && mount.stdout.includes('HOST_MARKER_BLOCKED'),
    host_write_blocked: mount.ok && mount.stdout.includes('HOST_WRITE_BLOCKED'),
    proc_root_escape_blocked: mount.ok && mount.stdout.includes('PROC_ROOT_BLOCKED'),
    host_restored_after_exit: restored.ok && restored.stdout.includes('HOST_MARKER_RESTORED'),
    pid_namespace: pid.ok && /^\s*1\s+\S+/m.test(pid.stdout),
    network_namespace: network.ok && links.length === 1 && links[0] === 'lo',
    resource_small_allowed: small.ok && small.stdout.includes('SMALL_ALLOCATION_OK'),
    resource_large_blocked: !large.ok && large.stderr.includes('MemoryError'),
  };
  const report = {
    schema: 'codeforge.wsl2-isolation/v1',
    generated_at: new Date().toISOString(),
    environment: { distro, raw: environment.stdout, stderr: environment.stderr },
    host_marker: { path: markerRelative.replaceAll('\\', '/'), sha256: sha256(fs.readFileSync(markerPath)) },
    checks,
    ok: Object.values(checks).every(Boolean),
    evidence: { mount, restored, pid, network, links, resource: { limit_bytes: 268435456, small, large } },
    classification: 'local OS/VM namespace evidence; not production certification',
    not_claimed: ['container image supply-chain certification', 'production host policy', 'G4-R'],
  };
  const output = path.resolve(options.output ?? DEFAULT_REPORT);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return { report, output, sha256: sha256(fs.readFileSync(output)) };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = process.argv.slice(2);
    if (args[0] !== 'probe') throw new Error('usage: node tools/wsl-isolation.mjs probe [--output <file>] [--distro <name>]');
    const outputIndex = args.indexOf('--output');
    const distroIndex = args.indexOf('--distro');
    const result = probeWslIsolation({
      output: outputIndex >= 0 ? args[outputIndex + 1] : undefined,
      distro: distroIndex >= 0 ? args[distroIndex + 1] : undefined,
    });
    console.log(JSON.stringify({ ok: result.report.ok, output: result.output, sha256: result.sha256, checks: result.report.checks }, null, 2));
    if (!result.report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
