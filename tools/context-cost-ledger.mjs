import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadJsonSchema, validateJsonSchema } from './schema-validator.mjs';
import { validateContextPack } from './context-engine.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_SCHEMA = path.join(ROOT, 'specs', 'm4', 'context-cost-record.schema.json');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function buildCostRecord(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const packPath = path.resolve(root, options.packPath);
  const packBuffer = fs.readFileSync(packPath);
  const pack = JSON.parse(packBuffer.toString('utf8'));
  const indexPath = path.resolve(root, options.indexPath ?? pack.provenance?.index_path);
  const indexBuffer = fs.readFileSync(indexPath);
  const index = JSON.parse(indexBuffer.toString('utf8'));
  const packValidation = validateContextPack(pack);
  if (!packValidation.ok) throw new Error(`context pack schema invalid: ${packValidation.errors.join(' | ')}`);
  if (!pack.ok) throw new Error('cannot record a failed context pack as a successful cost record');
  if (pack.provenance.index_sha256 !== sha256(indexBuffer)) throw new Error('context pack index hash mismatch');
  const classification = options.classification ?? 'local';
  if (!['local', 'synthetic'].includes(classification)) throw new Error('classification must be local or synthetic; real-host usage is not available');
  const baselineTokens = Math.ceil(index.total_bytes / 4);
  const selectedTokens = pack.audit.estimated_tokens;
  const core = {
    task_id: pack.task_id,
    role_id: pack.role_id,
    pack_id: pack.pack_id,
    retrieval_id: pack.audit.retrieval_id,
    retrieval_reused: pack.audit.retrieval_reused,
    classification,
    index_sha256: sha256(indexBuffer),
    pack_sha256: sha256(packBuffer),
  };
  return {
    schema: 'codeforge.context-cost-record/v1',
    record_id: sha256(stableStringify(core)),
    recorded_at: options.generatedAt ?? new Date().toISOString(),
    task_id: pack.task_id,
    role_id: pack.role_id,
    pack_id: pack.pack_id,
    retrieval_id: pack.audit.retrieval_id,
    retrieval_reused: pack.audit.retrieval_reused,
    classification,
    index: {
      path: path.relative(root, indexPath).replaceAll('\\', '/'),
      sha256: sha256(indexBuffer),
      file_count: index.file_count,
      total_bytes: index.total_bytes,
    },
    context: {
      selected_chunks: pack.audit.selected,
      included_bytes: pack.audit.total_included_bytes,
      baseline_tokens_estimate: baselineTokens,
      selected_tokens_estimate: selectedTokens,
      saved_pct_estimate: Number(((1 - selectedTokens / baselineTokens) * 100).toFixed(2)),
      mandatory_missing: pack.audit.mandatory_missing,
    },
    usage: {
      status: 'unavailable',
      total_tokens: null,
      cost_usd: null,
      latency_ms: null,
      retries: null,
      human_interventions: null,
      source: null,
    },
    provenance: {
      pack_path: path.relative(root, packPath).replaceAll('\\', '/'),
      pack_sha256: sha256(packBuffer),
      policy_path: pack.policy.path,
      policy_sha256: pack.policy.sha256,
    },
  };
}

export function appendCostRecord(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const record = buildCostRecord({ ...options, root });
  const schema = validateJsonSchema(record, loadJsonSchema(DEFAULT_SCHEMA));
  if (!schema.ok) throw new Error(`cost record schema invalid: ${schema.errors.join(' | ')}`);
  const output = path.resolve(root, options.output ?? 'state/m4/context-cost-ledger.jsonl');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const existing = fs.existsSync(output) ? fs.readFileSync(output, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
  const duplicate = existing.find((item) => item.record_id === record.record_id);
  if (duplicate) {
    if (stableStringify(duplicate) !== stableStringify(record)) throw new Error('conflicting context cost record id');
    return { record: duplicate, output, appended: false };
  }
  fs.appendFileSync(output, `${JSON.stringify(record)}\n`, 'utf8');
  return { record, output, appended: true };
}

export function parseArgs(argv) {
  const options = { root: ROOT, packPath: null, indexPath: null, output: 'state/m4/context-cost-ledger.jsonl', classification: 'local', generatedAt: new Date().toISOString() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--pack') options.packPath = argv[++index];
    else if (arg === '--index') options.indexPath = argv[++index];
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--classification') options.classification = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || (!options.help && !options.packPath)) throw new Error('--pack is required');
  if (!options.output && !options.help) throw new Error('--output is required');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/context-cost-ledger.mjs --pack <context-pack.json> [--index <index.json>] [--output <ledger.jsonl>] [--classification local|synthetic]');
    } else {
      const result = appendCostRecord(options);
      console.log(JSON.stringify({ ok: true, appended: result.appended, record_id: result.record.record_id, output: result.output, usage: result.record.usage }, null, 2));
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  }
}
