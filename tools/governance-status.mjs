import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_JSON = path.join(ROOT, 'pilots/m4/governance/status.json');
const DEFAULT_MD = path.join(ROOT, 'pilots/m4/governance/STATUS.md');

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readJson(root, relative) {
  return JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
}

function evidence(root, relative, note = null) {
  const file = path.join(root, relative);
  if (!fs.existsSync(file)) return { path: relative, exists: false, sha256: null, mtime: null, ...(note ? { note } : {}) };
  const stat = fs.statSync(file);
  return { path: relative, exists: true, bytes: stat.size, sha256: sha256(fs.readFileSync(file)), mtime: stat.mtime.toISOString(), ...(note ? { note } : {}) };
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(temporary, content, 'utf8');
  fs.renameSync(temporary, file);
}

function markdown(status) {
  const lines = [
    '# WP-M4-12 / WP-M4-13 治理状态',
    '',
    `- 状态：**${status.status}**`,
    `- 生成时间：${status.generated_at}`,
    '- 本文件是签字材料，不是签字。五位负责人的 decision/signature/decided_at/comments 仍须由本人填写。',
    '',
    '## 里程碑技术口径',
    '',
    '| 里程碑 | 门禁 | 技术裁决 | 校验 | 证据哈希核对 |',
    '|---|---|---|---|---|',
  ];
  for (const milestone of status.milestones) {
    lines.push(`| ${milestone.id} | ${milestone.gate} | ${milestone.verdict} | ${milestone.checks}/${milestone.failed} | ${milestone.evidence_hash_check} |`);
  }
  lines.push('', 'M0 的 `M0-VALIDATION.json` 是对控制台校验的真实重跑补充，不修改历史 M0 报告，也不改变签字表。');
  lines.push('', '## WP-M4-13 技术交付', '');
  for (const item of status.wp_m4_13.outputs) lines.push(`- ${item.path} — ${item.note}`);
  lines.push('', `- 报告重算：${status.wp_m4_13.recompute.summary.passed}/${status.wp_m4_13.recompute.summary.checks} 通过，${status.wp_m4_13.recompute.summary.failed} 失败。`);
  lines.push(`- 证据新鲜度：${status.wp_m4_13.freshness.files} 文件，${status.wp_m4_13.freshness.stale} stale。`);
  lines.push(`- 索引 v2：${status.wp_m4_13.index.file_count} 文件，profile=${status.wp_m4_13.index.profile}，revision=${status.wp_m4_13.index.content_revision}。`);
  lines.push(`- 去重前置：CF-2026-304 对 CF-2026-303 相似度 ${status.wp_m4_13.dedupe.duplicate.score}，动作 ${status.wp_m4_13.dedupe.duplicate.action}，整批 dispatch_allowed=${status.wp_m4_13.dedupe.dispatch_allowed}。证据分类=${status.wp_m4_13.dedupe.evidence_classification}。`);
  lines.push(`- 历史索引叙述核对：${status.wp_m4_13.historical_index_finding}`);
  lines.push('', '## 五位签字人', '', '| 角色 | 姓名 | decision | signature | decided_at |', '|---|---|---|---|---|');
  for (const signer of status.signatories) lines.push(`| ${signer.role_id} | ${signer.name_zh} | ${signer.decision} | ${signer.signature === null ? 'signature-pending' : 'present'} | ${signer.decided_at ?? 'pending'} |`);
  lines.push('', '## 未完成条件与人工动作', '');
  for (const condition of status.open_conditions) lines.push(`- ${condition}`);
  lines.push('', '## 冻结的未宣称事项', '');
  for (const item of status.not_claimed) lines.push(`- ${item}`);
  lines.push('', '## 验证记录', '');
  if (status.verification) {
    lines.push(`- 验证报告：${status.verification.path}`);
    lines.push(`- 总结果：ok=${status.verification.ok}，命令 ${status.verification.commands.length} 条。`);
    for (const command of status.verification.commands) lines.push(`- ${command.id}: expected=${command.expected_exit_code}, actual=${command.exit_code}, ok=${command.ok}`);
  } else {
    lines.push('-  preliminary verification not found; run tools/wp-m4-13.mjs.');
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function buildGovernanceStatus({ root = ROOT, generatedAt = new Date().toISOString(), verificationFile = 'handoff/m4/wp-m4-13-verification.json' } = {}) {
  const resolvedRoot = path.resolve(root);
  const signoff = readJson(resolvedRoot, 'handoff/SIGNOFF-M0-M3.json');
  const recompute = readJson(resolvedRoot, 'handoff/m4/report-recompute.v1.json');
  const ledger = readJson(resolvedRoot, 'handoff/m4/evidence-ledger.v1.json');
  const indexFile = fs.existsSync(path.join(resolvedRoot, 'handoff/m4/context-index.v4.json')) ? 'handoff/m4/context-index.v4.json'
    : fs.existsSync(path.join(resolvedRoot, 'handoff/m4/context-index.v3.json')) ? 'handoff/m4/context-index.v3.json'
      : 'handoff/m4/context-index.v2.json';
  const index = readJson(resolvedRoot, indexFile);
  const m0 = readJson(resolvedRoot, 'M0-VALIDATION.json');
  const dedupe = readJson(resolvedRoot, 'pilots/m4/governance/dedupe-preflight.json');
  const verificationPath = path.join(resolvedRoot, verificationFile);
  const verification = fs.existsSync(verificationPath) ? JSON.parse(fs.readFileSync(verificationPath, 'utf8')) : null;

  const milestones = signoff.milestones.map((milestone) => {
    const checks = milestone.evidence.map((item) => {
      const current = evidence(resolvedRoot, item.path);
      return { path: item.path, declared_sha256: item.sha256, actual_sha256: current.sha256, matches: current.exists && current.sha256 === item.sha256 };
    });
    return {
      ...milestone,
      evidence_hash_check: checks.every((item) => item.matches) ? 'match' : 'mismatch',
      evidence_hash_checks: checks,
      supplemental_evidence: milestone.id === 'M0' ? [evidence(resolvedRoot, 'M0-VALIDATION.json', 'New real-rerun JSON supplement; historical signoff entry remains unchanged.')] : [],
    };
  });

  const duplicateDecision = dedupe.decisions.find((item) => item.candidate_task_id === 'CF-2026-304');
  const outputDefinitions = [
    ['handoff/m4/evidence-freeze.v1.json', 'Immutable 750-file historical baseline captured before new evidence generation.'],
    ['handoff/m4/evidence-ledger.v1.json', 'Per-file SHA-256, mtime, schema/source, stale decision and freeze range.'],
    ['handoff/m4/context-index.v2.json', 'Immutable v2 runtime-source snapshot; retained for historical reproduction.'],
    ['handoff/m4/context-index.v3.json', 'Immutable runtime-source v3 snapshot from the governance hardening pass.'],
    ['handoff/m4/context-index.v4.json', 'Current immutable runtime-source v4 snapshot; generated release/final reports are excluded.'],
    ['M0-VALIDATION.json', 'Real child-process rerun of unchanged read-only M0 validator.'],
    ['handoff/m4/report-recompute.v1.json', 'Read-only M0-M3 recomputation plus v2 index/ROI impact preview.'],
    ['pilots/m4/governance/dedupe-preflight.json', 'Report-only pre-dispatch duplicate block; no M2/M3 workflow mutation.'],
  ];

  const status = {
    schema: 'codeforge.governance-status/v1',
    work_packages: ['WP-M4-12', 'WP-M4-13'],
    generated_at: generatedAt,
    status: 'materials-ready / signature-pending',
    signature_policy: {
      fabricated_signatures: 0,
      programmatic_placeholders_are_signatures: false,
      required_human_action: 'Each signatory must enter decision, signature, decided_at and comments in the authorized signoff process; deferral is allowed but must be written and attributable.',
    },
    source_signoff: evidence(resolvedRoot, 'handoff/SIGNOFF-M0-M3.json'),
    milestones,
    signatories: signoff.signatories.map((signer) => ({ ...signer, signature_status: signer.signature ? 'present' : 'signature-pending' })),
    wp_m4_13: {
      outputs: outputDefinitions.map(([relative, note]) => evidence(resolvedRoot, relative, note)),
      m0: { ok: m0.ok, exit_code: m0.exit_code, checks: m0.summary.checks, failed: m0.summary.failed, validator_sha256: m0.validator.sha256 },
      freshness: ledger.summary,
      index: { path: indexFile, schema: index.schema, profile: index.profile, content_revision: index.content_revision, file_count: index.file_count, total_bytes: index.total_bytes },
      recompute: { ok: recompute.ok, content_revision: recompute.content_revision, summary: recompute.summary },
      dedupe: {
        dispatch_allowed: dedupe.dispatch_allowed,
        blocked_task_ids: dedupe.blocked_task_ids,
        evidence_classification: dedupe.evidence_classification,
        duplicate: duplicateDecision ? { canonical: duplicateDecision.canonical_task_id, candidate: duplicateDecision.candidate_task_id, score: duplicateDecision.score, action: duplicateDecision.action, blocked: duplicateDecision.blocked } : null,
        integration: dedupe.integration,
      },
      index_refresh_impact: recompute.index_refresh_impact.status,
      historical_index_finding: recompute.historical_index_audit.finding,
    },
    verification: verification ? {
      path: verificationFile,
      generated_at: verification.generated_at,
      ok: verification.ok,
      summary: verification.summary,
      commands: verification.commands.map((command) => ({ id: command.id, expected_exit_code: command.expected_exit_code, exit_code: command.exit_code, ok: command.ok })),
      note: 'Summary of the preliminary technical verification. The final verification file additionally records this governance generator and final hashes.',
    } : null,
    open_conditions: [
      'BL-01 未完成：五位负责人签字或可追溯书面延期均待人工完成；当前不得宣称已验收。',
      '去重工具是独立前置门禁，尚未接入调度器主流程；CF-2026-304 阻断证据是 synthetic，不构成真实重复任务验收。',
      'M3 历史报告关于 v1 索引排除 adapters/ 与 pilots/ 的叙述与冻结快照不一致；历史报告保持不改，后续文档修订须单独版本化。',
      'v2 索引的效率/ROI 数字仅为 preview；任何采纳都必须运行新的版本化试点，不得回写 M0-M3 历史数字。',
      '真实 LLM、真实 Token/成本、生产并发、OS 隔离和 G3-R 均未宣称。',
    ],
    not_claimed: signoff.not_claimed,
  };
  const problems = [];
  if (signoff.status !== 'pending-signatures') problems.push('source signoff is not pending-signatures');
  if (signoff.signatories.length !== 5 || signoff.signatories.some((signer) => signer.decision !== 'pending' || signer.signature !== null)) problems.push('signature state changed; governance generator refuses to invent or normalize signatures');
  if (milestones.some((milestone) => milestone.evidence_hash_check !== 'match')) problems.push('historical milestone evidence hash mismatch');
  if (!m0.ok || m0.exit_code !== 0) problems.push('M0 validation is not passing');
  if (!recompute.ok) problems.push('report recomputation has failures');
  if (ledger.summary.stale !== 0) problems.push('frozen evidence is stale');
  const validIndex = (index.schema === 'codeforge.context-index/v2' && index.profile === 'runtime-source-v2')
    || (index.schema === 'codeforge.context-index/v3' && index.profile === 'runtime-source-v3')
    || (index.schema === 'codeforge.context-index/v4' && index.profile === 'runtime-source-v4');
  if (!validIndex) problems.push('current index schema/profile invalid');
  if (dedupe.dispatch_allowed !== false || duplicateDecision?.score !== 0.9571 || duplicateDecision?.action !== 'merge') problems.push('expected duplicate blocking evidence missing');
  status.material_checks = { ok: problems.length === 0, problems };
  return status;
}

export function writeGovernanceStatus(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const jsonOutput = options.jsonOutput ?? DEFAULT_JSON;
  const mdOutput = options.mdOutput ?? DEFAULT_MD;
  const jsonPath = path.isAbsolute(jsonOutput) ? jsonOutput : path.join(root, jsonOutput);
  const mdPath = path.isAbsolute(mdOutput) ? mdOutput : path.join(root, mdOutput);
  const status = buildGovernanceStatus(options);
  atomicWrite(jsonPath, `${JSON.stringify(status, null, 2)}\n`);
  atomicWrite(mdPath, markdown(status));
  return { status, jsonOutput: jsonPath, mdOutput: mdPath };
}

export function parseArgs(argv) {
  const options = { root: ROOT, generatedAt: new Date().toISOString(), jsonOutput: DEFAULT_JSON, mdOutput: DEFAULT_MD, verificationFile: 'handoff/m4/wp-m4-13-verification.json' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--json-output') options.jsonOutput = argv[++index];
    else if (arg === '--md-output') options.mdOutput = argv[++index];
    else if (arg === '--verification') options.verificationFile = argv[++index];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || !options.jsonOutput || !options.mdOutput || !options.verificationFile) throw new Error('missing option value');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/governance-status.mjs [--root <repo>] [--json-output <status.json>] [--md-output <STATUS.md>] [--verification <verification.json>]');
    } else {
      const result = writeGovernanceStatus(options);
      console.log(JSON.stringify({ ok: result.status.material_checks.ok, status: result.status.status, problems: result.status.material_checks.problems, json_output: path.relative(options.root, result.jsonOutput).replaceAll('\\', '/'), md_output: path.relative(options.root, result.mdOutput).replaceAll('\\', '/'), json_sha256: sha256(fs.readFileSync(result.jsonOutput)), md_sha256: sha256(fs.readFileSync(result.mdOutput)) }, null, 2));
      if (!result.status.material_checks.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
