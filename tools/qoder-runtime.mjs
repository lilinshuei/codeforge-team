import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectUsageRecords, summarizeUsage } from './usage-meter.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PACKAGE_VERSION = '3.0.0';
const DEFAULT_STATE_ROOT = 'state/qoder';
const SKILL_REFERENCES = 'adapters/qoder/skills/codeforge-team/references';
const COMMANDS = ['status', 'summary', 'search', 'context', 'evidence-import', 'help'];

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function relativePath(root, value) {
  return path.relative(root, path.resolve(root, value)).replaceAll('\\', '/');
}

function usageView(stateRoot) {
  const collected = collectUsageRecords(stateRoot);
  return {
    files: collected.files,
    invalid: collected.invalid,
    summary: summarizeUsage(collected),
  };
}

function skillReferences(root) {
  const candidates = [
    path.join(root, SKILL_REFERENCES),
    path.join(root, 'skills', 'codeforge-team', 'references'),
  ];
  const found = candidates.find((candidate) => fs.existsSync(path.join(candidate, 'specs', 'index.json')));
  if (!found) throw new Error('Qoder Skill references were not found');
  return found;
}

export function qoderStatus(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const registry = readJson(path.join(root, 'specs', 'agent-registry.v2.json'));
  const references = skillReferences(root);
  const m1 = readJson(path.join(references, 'specs', 'index.json'));
  const m4 = readJson(path.join(references, 'm4', 'index.json'));
  const stateRoot = path.resolve(root, options.stateRoot ?? DEFAULT_STATE_ROOT);
  const usage = usageView(stateRoot);
  return {
    schema: 'codeforge.qoder-runtime-status/v1',
    package_version: PACKAGE_VERSION,
    adapter: 'qoder',
    read_only: true,
    native_team: {
      lead: 1,
      members: 4,
      native_total: 5,
      specialists_in_skill: 35,
      claims_40_native: false,
    },
    registry: {
      schema: registry.schema,
      total: registry.summary.total,
      spec_draft: registry.summary.spec_draft,
      spec_pending: registry.summary.spec_pending,
      spec_active: registry.summary.spec_active,
      runtime_ready: registry.summary.runtime_ready,
    },
    mirrors: {
      m1: { stage: m1.stage, files: m1.counts.files, agent_specs: m1.counts.agent_specs },
      m4: { stage: m4.stage, files: m4.counts.files, total_specs: m4.counts.total_specs, runtime_ready: m4.counts.runtime_ready },
    },
    usage: { root: relativePath(root, stateRoot), ...usage },
    execution: {
      real_host: 'evidence-import',
      local_command: 'command',
      missing_host_usage: 'unavailable/null',
      os_isolation: false,
      external_services: false,
    },
  };
}

export function qoderSummary(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const stateRoot = path.resolve(root, options.stateRoot ?? DEFAULT_STATE_ROOT);
  return {
    schema: 'codeforge.qoder-runtime-summary/v1',
    package_version: PACKAGE_VERSION,
    adapter: 'qoder',
    read_only: true,
    root: relativePath(root, stateRoot),
    ...usageView(stateRoot),
    note: 'Unknown host metrics remain null; partial known_* sums are not complete actuals.',
  };
}

export function qoderSearch(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const query = typeof options.query === 'string' ? options.query.trim() : '';
  if (!query) throw new TypeError('--query must be a non-empty string');
  if (query.length > 200) throw new TypeError('--query must be at most 200 characters');
  const limit = options.limit === undefined ? 10 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 40) throw new TypeError('--limit must be an integer in 1..40');

  const registry = readJson(path.join(root, 'specs', 'agent-registry.v2.json'));
  const team = readJson(path.join(root, 'team.json'));
  const members = new Map(team.members.map((member) => [member.id, member]));
  const group = options.group === undefined ? null : String(options.group);
  const needle = query.toLocaleLowerCase();
  const matches = [];
  for (const agent of registry.agents) {
    const member = members.get(agent.id) ?? {};
    if (group && agent.group !== group) continue;
    const fields = {
      id: agent.id,
      name_zh: agent.name_zh,
      name_en: agent.name_en,
      profession: member.profession?.zh,
      profession_en: member.profession?.en,
      description: member.description,
      group: agent.group,
      spec_path: agent.spec_path,
    };
    const matched_fields = Object.entries(fields)
      .filter(([, value]) => typeof value === 'string' && value.toLocaleLowerCase().includes(needle))
      .map(([key]) => key);
    if (!matched_fields.length) continue;
    matches.push({
      role_id: agent.id,
      name_zh: agent.name_zh,
      name_en: agent.name_en,
      profession: member.profession?.zh ?? null,
      group: agent.group,
      reports_to: agent.reports_to,
      spec_path: agent.spec_path,
      model_primary: agent.model_primary,
      runtime_ready: agent.runtime_ready,
      matched_fields,
    });
  }
  matches.sort((left, right) => left.role_id.localeCompare(right.role_id));
  return {
    schema: 'codeforge.qoder-runtime-search/v1',
    package_version: PACKAGE_VERSION,
    read_only: true,
    query,
    group,
    total: matches.length,
    returned: Math.min(limit, matches.length),
    matches: matches.slice(0, limit),
  };
}

export function evidenceImportWorkflow() {
  return {
    schema: 'codeforge.qoder-evidence-import-workflow/v1',
    package_version: PACKAGE_VERSION,
    adapter: 'evidence-import',
    executes_host: false,
    external_services: false,
    steps: [
      '在 Qoder 宿主完成真实执行，并由操作者导出 request.json 与 response.json。',
      '请求 adapter 使用 evidence-import；response 的 request_id/trace_id 必须与请求一致。',
      '运行 node tools/runtime-host.mjs run --request request.json --response response.json --state-root state/qoder --evidence-root .',
      '只有操作者明确作证真实宿主响应及 usage 时才追加 --trusted；本地复核证据使用 local-verified。',
      '宿主未提供 usage 时使用 {"source":"unavailable"}；规范化后缺失指标全部为 null。',
    ],
    local_command: {
      adapter: 'command',
      meaning: 'Run a local workspace .js script through runtime-host; this is not Qoder host execution.',
      host_reported_usage_allowed: false,
      os_isolation: false,
    },
    native_team: { lead: 1, members: 4, specialists_in_skill: 35, claims_40_native: false },
  };
}

export function contextWorkflow() {
  return {
    schema: 'codeforge.qoder-context-workflow/v1',
    package_version: PACKAGE_VERSION,
    adapter: 'qoder',
    executes_llm: false,
    commands: [
      'node tools/context-engine.mjs --task-id <id> --role <role> --stage <stage> --query <text> --shared-output <retrieval.json> --output <context-pack.json>',
      'node tools/context-cost-ledger.mjs --pack <context-pack.json> --output state/m4/context-cost-ledger.jsonl',
    ],
    guarantees: ['mandatory files fail closed', 'source sha256 verified', 'conditional rules pinned', 'tool schemas on demand', 'read-only retrieval shared', 'host usage remains unavailable/null'],
  };
}

export function runQoderRuntime(command = 'status', options = {}) {
  if (command === 'status') return { ok: true, result: qoderStatus(options) };
  if (command === 'summary') return { ok: true, result: qoderSummary(options) };
  if (command === 'search') return { ok: true, result: qoderSearch(options) };
  if (command === 'context') return { ok: true, result: contextWorkflow() };
  if (command === 'evidence-import') return { ok: true, result: evidenceImportWorkflow() };
  if (command === 'help') return { ok: true, result: { commands: COMMANDS, default_state_root: DEFAULT_STATE_ROOT } };
  return { ok: false, error: `unknown command: ${command}` };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const [key, inline] = token.slice(2).split('=', 2);
    if (inline !== undefined) options[key] = inline;
    else if (argv[index + 1] && !argv[index + 1].startsWith('--')) options[key] = argv[++index];
    else options[key] = true;
  }
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const [command = 'status', ...args] = process.argv.slice(2);
  const options = parseArgs(args);
  try {
    const outcome = runQoderRuntime(command, {
      stateRoot: options.root,
      query: options.query,
      limit: options.limit,
      group: options.group,
    });
    console.log(JSON.stringify(outcome.result ?? outcome, null, 2));
    if (!outcome.ok) process.exitCode = 1;
    else if (outcome.result?.usage?.invalid?.length) process.exitCode = 1;
    else if (outcome.result?.invalid?.length) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  }
}
