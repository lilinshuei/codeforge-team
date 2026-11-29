import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SRC = path.join(ROOT, 'specs');
const REFERENCES = path.join(
  ROOT,
  'adapters',
  'qoder',
  'skills',
  'codeforge-team',
  'references',
);
const DEST = path.join(REFERENCES, 'specs');
const M4_DEST = path.join(REFERENCES, 'm4');
const M4_SPEC_DEST = path.join(M4_DEST, 'specs');
const GENERATED_AT = '2026-11-10T12:00:00.000Z';

const FILES = [
  'agent-spec.schema.json',
  'agent-registry.schema.json',
  'task-card-v2.schema.json',
  'task-graph.schema.json',
  'state.schema.json',
  'permission-matrix.json',
  'permission-matrix.csv',
  'agent-registry.v0.json',
  'agent-registry.v1.json',
  'baseline-v1.json',
  'metrics-dictionary.md',
  'metrics-baseline.csv',
  'qoder-adapter.md',
  'model-routing.v1.json',
];

// M4 lives in a separate mirror. Paths below are relative to specs/ so the
// registry v2 spec_path values remain usable without rewriting frozen data.
const M4_FILES = [
  'agent-registry.v2.json',
  'model-routing.v3.json',
  'm4/agent-spec.v2.schema.json',
  'm4/agent-registry.v2.schema.json',
  'm4/host-request.schema.json',
  'm4/host-response.schema.json',
  'm4/usage-record.schema.json',
  'm4/organization-memory.schema.json',
  'm4/registry-runtime.schema.json',
  'm4/sandbox-policy.v3.json',
  'm4/evaluator-policy.v2.json',
  'm4/spec-manifest.json',
  'm4/qoder-runtime.md',
];

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function copyInto(sourceRoot, destinationRoot, rel) {
  const from = path.join(sourceRoot, rel);
  const to = path.join(destinationRoot, rel);
  if (!fs.existsSync(from)) throw new Error(`missing source spec: ${rel}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const content = fs.readFileSync(from);
  fs.writeFileSync(to, content);
  return { path: rel.replaceAll('\\', '/'), bytes: content.length, sha256: sha256(content) };
}

function copy(rel) {
  return copyInto(SRC, DEST, rel);
}

function syncM4Specs() {
  fs.rmSync(M4_DEST, { recursive: true, force: true });
  fs.mkdirSync(M4_DEST, { recursive: true });

  const copied = M4_FILES.map((rel) => copyInto(SRC, M4_SPEC_DEST, rel));
  for (const file of fs.readdirSync(path.join(SRC, 'm4', 'agents')).filter((name) => name.endsWith('.spec.json'))) {
    copied.push(copyInto(SRC, M4_SPEC_DEST, path.join('m4', 'agents', file)));
  }
  for (const file of fs.readdirSync(path.join(SRC, 'agents')).filter((name) => name.endsWith('.spec.json'))) {
    copied.push(copyInto(SRC, M4_SPEC_DEST, path.join('agents', file)));
  }

  const index = {
    schema: 'codeforge.synced-m4-specs/v1',
    generated_at: GENERATED_AT,
    source: 'specs/',
    target: 'adapters/qoder/skills/codeforge-team/references/m4/',
    stage: 'M4',
    package_version: '3.0.0',
    files: copied,
    counts: {
      files: copied.length,
      m4_specs: copied.filter((file) => file.path.startsWith('m4/agents/')).length,
      m1_specs_reused: copied.filter((file) => file.path.startsWith('agents/')).length,
      total_specs: copied.filter((file) => file.path.endsWith('.spec.json')).length,
      runtime_ready: 0,
    },
    notes: [
      'Independent M4 mirror; the frozen M1 references/specs/ mirror is not overwritten.',
      'Registry v2 keeps its original spec_path values under this mirror specs/ layout.',
      'Real Qoder host execution is evidence-import; command means a local command only.',
      'Missing host usage stays unavailable/null; no OS-level isolation is claimed.',
      'Qoder native team remains 1+4, with 35 specialists in the Skill; runtime_ready remains 0.',
    ],
  };
  fs.writeFileSync(path.join(M4_DEST, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8');

  const readme = `# CodeForge M4 Qoder 运行时规格镜像

本目录由 \`tools/sync-specs.mjs\` 生成，不要手改。M1 的 \`../specs/\` 27 文件口径保持不变，M4 使用独立镜像。

- Registry v2：40 个角色投影，40 份 draft Spec，\`runtime_ready=0\`
- Routing v3：40 条静态角色路由
- Host 契约：request / response / usage / organization-memory schema
- 运行入口：[\`specs/m4/qoder-runtime.md\`](specs/m4/qoder-runtime.md)

在 2.0 包根目录运行：

\`\`\`bash
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs evidence-import
\`\`\`

真实 Qoder 宿主执行通过 \`runtime-host.mjs\` 的 \`evidence-import\` 留证；\`command\` 只是本地命令。宿主 usage 缺失时为 \`unavailable\` / \`null\`，不得估算。Qoder 原生仍是 1+4，35 位专家在 Skill 内，不是 40 个原生 Agent；命令沙箱不提供 OS 隔离。
`;
  fs.writeFileSync(path.join(M4_DEST, 'README.md'), readme, 'utf8');
  return { target: path.relative(ROOT, M4_DEST).replaceAll('\\', '/'), counts: index.counts };
}

export function syncSpecs() {
  fs.rmSync(DEST, { recursive: true, force: true });
  fs.mkdirSync(DEST, { recursive: true });

  const copied = FILES.map(copy);
  for (const file of fs.readdirSync(path.join(SRC, 'agents')).filter((name) => name.endsWith('.spec.json'))) {
    copied.push(copy(path.join('agents', file)));
  }
  for (const file of fs.readdirSync(path.join(SRC, 'examples')).filter((name) => name.endsWith('.json'))) {
    copied.push(copy(path.join('examples', file)));
  }

  const m4 = syncM4Specs();

  const index = {
    schema: 'codeforge.synced-specs/v1',
    generated_at: GENERATED_AT,
    source: 'specs/',
    target: 'adapters/qoder/skills/codeforge-team/references/specs/',
    stage: 'M1',
    files: copied,
    counts: {
      files: copied.length,
      agent_specs: copied.filter((file) => file.path.startsWith('agents/')).length,
      schemas: copied.filter((file) => file.path.endsWith('.schema.json')).length,
      examples: copied.filter((file) => file.path.startsWith('examples/')).length,
    },
    notes: [
      'This is a read-only mirror for the Qoder Skill; edit specs/ and rerun tools/sync-specs.mjs.',
      'build.mjs runs this mirror automatically after generating adapters.',
      'M1 has 10 draft agent specs and 30 pending; runtime_ready remains 0.',
      'Qoder keeps the 1+4 native team plus specialists in the Skill; this mirror does not create 40 native agents.',
    ],
  };
  fs.writeFileSync(path.join(DEST, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8');

  const readme = `# CodeForge 2.0 规格镜像（Qoder Skill）

本目录由 \`tools/sync-specs.mjs\` 从仓库 \`specs/\` 同步，**不要手改**。\`node tools/build.mjs\` 会在生成适配包后自动执行同步。

- 阶段：M1
- Agent Spec：10 份 draft（W0 5 + W1 5），30 份 pending
- Registry：v1，40 个角色投影，\`runtime_ready=false\`
- 权限矩阵：40 角色 allow / deny / requires_approval
- 路由：静态模型路由 \`model-routing.v1.json\`
- 示例：任务卡、任务图、状态

Qoder 仍是 1 名主管 + 4 名原生成员 + Skill 内 35 位专家，不因本镜像变成 40 个原生 Agent。运行时限制见 \`qoder-adapter.md\`。
`;
  fs.writeFileSync(path.join(DEST, 'README.md'), readme, 'utf8');

  return {
    ok: true,
    target: path.relative(ROOT, DEST).replaceAll('\\', '/'),
    counts: index.counts,
    m4,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  console.log(JSON.stringify(syncSpecs(), null, 2));
}