import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadJsonSchema, validateJsonSchema } from './schema-validator.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_INDEX = path.join(ROOT, 'handoff', 'm4', 'context-index.v19.json');
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'context-policy.v1.json');
const DEFAULT_CONDITIONAL_RULES = path.join(ROOT, 'specs', 'm4', 'conditional-rules.v1.json');
const DEFAULT_TOOL_CATALOG = path.join(ROOT, 'specs', 'm4', 'tool-catalog.v1.json');
const DEFAULT_SCHEMA = path.join(ROOT, 'specs', 'm4', 'context-pack.schema.json');
const MAX_SOURCE_BYTES = 300000;

function defaultIndexPath(root = ROOT) {
  const candidates = [
    path.join(root, 'handoff', 'm4', 'context-index.v19.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v18.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v17.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v16.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v15.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v14.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v13.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v12.json'),
    path.join(root, 'handoff', 'm4', 'context-index.v11.json'),
    path.join(root, 'specs', 'm4', 'context-index.json'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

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

function queryTerms(query) {
  const text = String(query ?? '').toLowerCase();
  const words = text.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const chinese = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const grams = [];
  for (const chunk of chinese) {
    for (let index = 0; index < chunk.length - 1; index += 1) grams.push(chunk.slice(index, index + 2));
  }
  return [...new Set([...words, ...chinese, ...grams])].slice(0, 120);
}

function ruleFor(relative, policy) {
  const normalized = relative.replaceAll('\\', '/');
  if (policy.restricted_prefixes.some((prefix) => normalized === prefix || normalized.startsWith(prefix))) {
    return { sensitivity: 'restricted', pinned: false, ttl_seconds: null };
  }
  const rule = policy.path_rules.find((item) => normalized === item.prefix || normalized.startsWith(item.prefix));
  return rule
    ? { sensitivity: rule.sensitivity, pinned: rule.pinned, ttl_seconds: rule.ttl_seconds }
    : { sensitivity: 'internal', pinned: false, ttl_seconds: null };
}

export function createContextStore(index, options = {}) {
  if (!index || !Array.isArray(index.files)) throw new Error('context index files are required');
  const policy = options.policy ?? JSON.parse(fs.readFileSync(options.policyPath ?? DEFAULT_POLICY, 'utf8'));
  const root = path.resolve(options.root ?? ROOT);
  const indexPath = options.indexPath ?? 'handoff/m4/context-index.v11.json';
  const indexSha256 = options.indexSha256 ?? sha256(stableStringify(index));
  const policySha256 = options.policySha256 ?? sha256(stableStringify(policy));
  const createdAt = options.createdAt ?? index.generated_at ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(createdAt))) throw new Error('context index generated_at must be ISO date-time');
  const chunks = index.files.map((file) => {
    const rule = ruleFor(file.path, policy);
    const chunkId = sha256(stableStringify([file.path, file.sha256, rule.sensitivity, rule.pinned, rule.ttl_seconds]));
    return {
      chunk_id: chunkId,
      path: file.path.replaceAll('\\', '/'),
      source_sha256: file.sha256,
      title: file.title ?? file.path,
      excerpt: file.excerpt ?? '',
      terms: new Set(file.terms ?? []),
      bytes: file.bytes,
      sensitivity: rule.sensitivity,
      pinned: rule.pinned,
      ttl_seconds: rule.ttl_seconds,
      created_at: createdAt,
    };
  });
  return {
    root,
    indexPath: indexPath.replaceAll('\\', '/'),
    index_sha256: indexSha256,
    index_schema: index.schema,
    file_count: index.file_count ?? chunks.length,
    policy,
    policy_sha256: policySha256,
    conditional_rules: options.conditionalRules ?? null,
    tool_catalog: options.toolCatalog ?? null,
    chunks,
    byPath: new Map(chunks.map((chunk) => [chunk.path, chunk])),
  };
}

export function loadContextStore(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const indexPath = path.resolve(root, options.indexPath ?? defaultIndexPath(root));
  const policyPath = path.resolve(root, options.policyPath ?? DEFAULT_POLICY);
  const conditionalPath = path.resolve(root, options.conditionalRulesPath ?? DEFAULT_CONDITIONAL_RULES);
  const toolCatalogPath = path.resolve(root, options.toolCatalogPath ?? DEFAULT_TOOL_CATALOG);
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const policy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
  const conditionalRules = JSON.parse(fs.readFileSync(conditionalPath, 'utf8'));
  const toolCatalog = JSON.parse(fs.readFileSync(toolCatalogPath, 'utf8'));
  return createContextStore(index, {
    ...options,
    root,
    policy,
    conditionalRules,
    toolCatalog,
    indexPath: path.relative(root, indexPath).replaceAll('\\', '/'),
    policyPath,
    indexSha256: sha256(fs.readFileSync(indexPath)),
    policySha256: sha256(fs.readFileSync(policyPath)),
  });
}

function scoreChunk(chunk, query, policy) {
  const terms = queryTerms(query);
  const lowerPath = chunk.path.toLowerCase();
  const lowerTitle = chunk.title.toLowerCase();
  const lowerExcerpt = chunk.excerpt.toLowerCase();
  let score = 0;
  const reasons = [];
  for (const term of terms) {
    if (lowerPath.includes(term)) {
      score += 4;
      reasons.push(`path:${term}`);
    }
    if (lowerTitle.includes(term)) {
      score += 3;
      reasons.push(`title:${term}`);
    }
    if (chunk.terms.has(term)) {
      score += 2;
      reasons.push(`term:${term}`);
    }
    if (lowerExcerpt.includes(term)) {
      score += 1;
      reasons.push(`excerpt:${term}`);
    }
  }
  const phrase = query.toLowerCase().trim();
  if (phrase.length >= 3 && (lowerTitle.includes(phrase) || lowerExcerpt.includes(phrase))) {
    score += 5;
    reasons.push('phrase');
  }
  return { score, reasons: reasons.slice(0, 8) };
}

function resolveSource(store, relative) {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw new Error('invalid workspace-relative path');
  const base = fs.realpathSync(store.root);
  const candidate = path.resolve(base, relative);
  const rel = path.relative(base, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('path escapes workspace');
  if (!fs.existsSync(candidate)) throw new Error('source file is missing');
  const real = fs.realpathSync(candidate);
  const realRel = path.relative(base, real);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) throw new Error('source symlink escapes workspace');
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new Error('source path is not a file');
  if (stat.size > MAX_SOURCE_BYTES) throw new Error('source file exceeds size limit');
  return real;
}

function desiredVisibility(chunk, score, mandatory, policy) {
  if (mandatory || chunk.pinned) return 'full';
  if (score >= policy.visibility.full_score) return 'full';
  if (score >= policy.visibility.long_score) return 'long';
  if (score >= policy.visibility.short_score) return 'short';
  return 'hide';
}

function visibilityLimit(visibility, policy) {
  if (visibility === 'full') return policy.limits.max_full_chunk_bytes;
  if (visibility === 'long') return policy.limits.max_long_chunk_bytes;
  return policy.limits.max_short_chunk_bytes;
}

function conditionMatches(when, request) {
  if (!when || when.all === true) return true;
  if (when.stages && !when.stages.includes(request.stage)) return false;
  if (when.roles && !when.roles.includes(request.role_id)) return false;
  if (when.path_prefixes && !(request.paths ?? []).some((item) => when.path_prefixes.some((prefix) => item === prefix || item.startsWith(prefix)))) return false;
  if (when.query_terms && !queryTerms(request.query).some((term) => when.query_terms.includes(term))) return false;
  return true;
}

export function buildRetrievalSnapshot(store, query, options = {}) {
  if (!query) throw new Error('query is required');
  const at = options.at ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(at))) throw new Error('at must be ISO date-time');
  const candidates = store.chunks.map((chunk) => ({ chunk, ...scoreChunk(chunk, query, store.policy) }));
  const core = {
    index_sha256: store.index_sha256,
    query,
    candidates: candidates.map(({ chunk, score, reasons }) => ({ path: chunk.path, score, reasons })).sort((left, right) => right.score - left.score || left.path.localeCompare(right.path)),
  };
  return {
    schema: 'codeforge.retrieval-snapshot/v1',
    retrieval_id: sha256(stableStringify(core)),
    created_at: at,
    ...core,
  };
}

function selectTools(catalog, request) {
  if (!catalog) return [];
  const terms = queryTerms(`${request.role_id} ${request.stage ?? ''} ${request.query}`);
  return catalog.capabilities
    .map((capability) => {
      const matched = capability.keywords.filter((keyword) => terms.includes(keyword.toLowerCase()) || request.query.toLowerCase().includes(keyword.toLowerCase()));
      return { capability, matched };
    })
    .filter((item) => item.matched.length > 0)
    .sort((left, right) => right.matched.length - left.matched.length || left.capability.id.localeCompare(right.capability.id))
    .slice(0, catalog.limits.max_disclosed)
    .map(({ capability, matched }) => ({
      capability_id: capability.id,
      snippet: capability.snippet,
      schema_path: capability.schema_path,
      docs_path: capability.docs_path,
      reason: `keyword:${matched.join(',')}`,
    }));
}

export function planContextPack(store, request = {}) {
  const taskId = request.task_id;
  const roleId = request.role_id;
  const query = request.query;
  if (!taskId || !roleId || !query) throw new Error('task_id, role_id and query are required');
  const at = request.at ?? new Date().toISOString();
  const atMs = Date.parse(at);
  if (Number.isNaN(atMs)) throw new Error('at must be ISO date-time');
  const policy = request.policy ?? store.policy;
  const mandatory = [...new Set(request.mandatory ?? [])];
  const roleContract = `agents/${roleId}.md`;
  if (store.byPath.has(roleContract)) mandatory.push(roleContract);
  if (store.conditional_rules) {
    for (const rule of store.conditional_rules.rules) {
      if (conditionMatches(rule.when, request)) mandatory.push(...rule.paths);
    }
  }
  const allowRestricted = request.allowRestricted === true;
  const maxSelected = request.maxSelected ?? policy.limits.max_selected_chunks;
  const maxPackBytes = request.maxPackBytes ?? policy.limits.max_pack_bytes;
  const errors = [];
  const expired = [];
  const restrictedDenied = [];
  const mandatoryMissing = [];
  const retrieval = request.retrieval ?? buildRetrievalSnapshot(store, query, { at });
  if (retrieval.schema !== 'codeforge.retrieval-snapshot/v1' || retrieval.index_sha256 !== store.index_sha256 || retrieval.query !== query) {
    throw new Error('retrieval snapshot does not match index or query');
  }
  const scoreByPath = new Map(retrieval.candidates.map((candidate) => [candidate.path, candidate]));
  const scored = store.chunks.map((chunk) => {
    const hit = scoreByPath.get(chunk.path);
    return { chunk, score: hit?.score ?? 0, reasons: hit?.reasons ?? [] };
  });
  const byPath = store.byPath;
  const mandatorySet = new Set(mandatory);

  for (const required of mandatory) {
    if (!byPath.has(required)) mandatoryMissing.push(required);
  }

  const candidates = scored.filter(({ chunk }) => {
    if (chunk.ttl_seconds !== null && atMs - Date.parse(chunk.created_at) > chunk.ttl_seconds * 1000) {
      expired.push(chunk.path);
      if (mandatorySet.has(chunk.path)) mandatoryMissing.push(chunk.path);
      return false;
    }
    if (chunk.sensitivity === 'restricted' && !allowRestricted) {
      restrictedDenied.push(chunk.path);
      if (mandatorySet.has(chunk.path)) mandatoryMissing.push(chunk.path);
      return false;
    }
    return true;
  });

  candidates.sort((left, right) => {
    const leftMandatory = mandatorySet.has(left.chunk.path) ? 1 : 0;
    const rightMandatory = mandatorySet.has(right.chunk.path) ? 1 : 0;
    return rightMandatory - leftMandatory || right.score - left.score || left.chunk.path.localeCompare(right.chunk.path);
  });

  const selected = [];
  const hidden = [];
  let includedBytes = 0;
  let sourceBytes = 0;
  let budgetExceeded = false;

  for (const candidate of candidates) {
    const { chunk, score, reasons } = candidate;
    const isMandatory = mandatorySet.has(chunk.path);
    const visibility = desiredVisibility(chunk, score, isMandatory, policy);
    if (visibility === 'hide') {
      if (hidden.length < policy.limits.max_hidden_audit && score > 0) {
        hidden.push({ chunk_id: chunk.chunk_id, path: chunk.path, score, reason: 'below-visibility-threshold' });
      }
      continue;
    }
    if (selected.length >= maxSelected && !isMandatory) {
      if (hidden.length < policy.limits.max_hidden_audit) hidden.push({ chunk_id: chunk.chunk_id, path: chunk.path, score, reason: 'selection-limit' });
      continue;
    }

    let full;
    try {
      const sourcePath = resolveSource(store, chunk.path);
      const buffer = fs.readFileSync(sourcePath);
      if (sha256(buffer) !== chunk.source_sha256) throw new Error('source sha256 mismatch');
      full = buffer.toString('utf8');
    } catch (error) {
      errors.push(`${chunk.path}: ${error.message}`);
      if (isMandatory) mandatoryMissing.push(chunk.path);
      continue;
    }

    sourceBytes += bufferBytes(full);
    let limit = visibilityLimit(visibility, policy);
    let remaining = maxPackBytes - includedBytes;
    if (remaining <= 0) {
      if (isMandatory) {
        budgetExceeded = true;
        mandatoryMissing.push(chunk.path);
        errors.push(`${chunk.path}: mandatory chunk cannot fit context budget`);
      } else if (hidden.length < policy.limits.max_hidden_audit) {
        hidden.push({ chunk_id: chunk.chunk_id, path: chunk.path, score, reason: 'budget' });
      }
      continue;
    }

    if (!isMandatory && Buffer.byteLength(full, 'utf8') > remaining) {
      const downgraded = visibility === 'full' ? 'long' : 'short';
      limit = Math.min(limit, visibilityLimit(downgraded, policy));
    }
    const minimumMandatoryBytes = isMandatory ? Math.min(Buffer.byteLength(full, 'utf8'), policy.limits.max_short_chunk_bytes) : 0;
    if (isMandatory && remaining < minimumMandatoryBytes) {
      budgetExceeded = true;
      mandatoryMissing.push(chunk.path);
      errors.push(`${chunk.path}: mandatory chunk cannot fit minimum context budget`);
      continue;
    }
    const content = truncateUtf8(full, Math.max(0, Math.min(limit, remaining)));
    const bytesIncluded = Buffer.byteLength(content, 'utf8');
    const truncated = bytesIncluded < Buffer.byteLength(full, 'utf8');
    if (isMandatory && bytesIncluded === 0) {
      mandatoryMissing.push(chunk.path);
      errors.push(`${chunk.path}: mandatory chunk cannot fit context budget`);
      budgetExceeded = true;
      continue;
    }
    includedBytes += bytesIncluded;
    selected.push({
      chunk_id: chunk.chunk_id,
      path: chunk.path,
      source_sha256: chunk.source_sha256,
      title: chunk.title,
      sensitivity: chunk.sensitivity,
      pinned: chunk.pinned,
      ttl_seconds: chunk.ttl_seconds,
      visibility: truncated && !isMandatory && !chunk.pinned && bytesIncluded <= policy.limits.max_short_chunk_bytes ? 'short' : visibility,
      reason: isMandatory ? 'mandatory' : chunk.pinned ? 'pinned-rule' : reasons.join(', ') || 'query-match',
      score,
      mandatory: isMandatory,
      bytes_included: bytesIncluded,
      truncated,
      content,
    });
  }

  const uniqueMissing = [...new Set(mandatoryMissing)];
  const tools = selectTools(store.tool_catalog, request);
  const conditionalRuleIds = store.conditional_rules
    ? store.conditional_rules.rules.filter((rule) => conditionMatches(rule.when, request)).map((rule) => rule.id)
    : [];
  const packCore = {
    task_id: taskId,
    role_id: roleId,
    query,
    chunks: selected.map(({ content, ...chunk }) => chunk),
    hidden,
    tools,
  };
  const pack = {
    schema: 'codeforge.context-pack/v1',
    pack_id: sha256(stableStringify(packCore)),
    ...packCore,
    generated_at: at,
    policy: {
      path: request.policyPath ?? 'specs/m4/context-policy.v1.json',
      sha256: request.policySha256 ?? sha256(stableStringify(policy)),
      version: policy.version,
    },
    provenance: {
      index_path: store.indexPath,
      index_sha256: store.index_sha256,
      index_schema: store.index_schema,
      file_count: store.file_count,
    },
    chunks: selected,
    audit: {
      considered: store.chunks.length,
      selected: selected.length,
      hidden: hidden.length,
      mandatory: mandatory.length,
      mandatory_missing: uniqueMissing,
      expired: [...new Set(expired)],
      restricted_denied: [...new Set(restrictedDenied)],
      total_source_bytes: sourceBytes,
      total_included_bytes: includedBytes,
      estimated_tokens: Math.ceil(includedBytes / 4),
      budget_exceeded: budgetExceeded,
      errors,
      retrieval_id: retrieval.retrieval_id,
      retrieval_reused: request.retrievalReused ?? request.retrieval != null,
      read_only: true,
      conditional_rules: conditionalRuleIds,
      tools_disclosed: tools.length,
    },
  };
  pack.ok = uniqueMissing.length === 0 && errors.length === 0 && !budgetExceeded;
  return pack;
}

function truncateUtf8(value, maxBytes) {
  const buffer = Buffer.from(value, 'utf8');
  let end = Math.max(0, Math.min(maxBytes, buffer.length));
  while (end > 0 && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

function bufferBytes(value) {
  return Buffer.byteLength(value, 'utf8');
}

export function validateContextPack(pack, schemaPath = DEFAULT_SCHEMA) {
  return validateJsonSchema(pack, loadJsonSchema(schemaPath));
}

export function parseArgs(argv) {
  const options = {
    root: ROOT,
    indexPath: null,
    policyPath: 'specs/m4/context-policy.v1.json',
    conditionalRulesPath: 'specs/m4/conditional-rules.v1.json',
    toolCatalogPath: 'specs/m4/tool-catalog.v1.json',
    taskId: null,
    roleId: null,
    query: null,
    stage: null,
    paths: [],
    mandatory: [],
    sharedOutput: null,
    retrieval: null,
    output: 'pilots/m4/context/context-pack.json',
    generatedAt: new Date().toISOString(),
    allowRestricted: false,
    maxPackBytes: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--index') options.indexPath = argv[++index];
    else if (arg === '--policy') options.policyPath = argv[++index];
    else if (arg === '--conditional-rules') options.conditionalRulesPath = argv[++index];
    else if (arg === '--tool-catalog') options.toolCatalogPath = argv[++index];
    else if (arg === '--task-id') options.taskId = argv[++index];
    else if (arg === '--role') options.roleId = argv[++index];
    else if (arg === '--query') options.query = argv[++index];
    else if (arg === '--stage') options.stage = argv[++index];
    else if (arg === '--path') options.paths.push(argv[++index]);
    else if (arg === '--mandatory') options.mandatory.push(argv[++index]);
    else if (arg === '--shared-output') options.sharedOutput = argv[++index];
    else if (arg === '--retrieval') options.retrieval = argv[++index];
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--allow-restricted') options.allowRestricted = true;
    else if (arg === '--max-pack-bytes') options.maxPackBytes = Number(argv[++index]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || (!options.help && (!options.taskId || !options.roleId || !options.query))) throw new Error('--task-id, --role and --query are required');
  if (!options.output && !options.help) throw new Error('--output is required');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  if (options.maxPackBytes !== null && (!Number.isInteger(options.maxPackBytes) || options.maxPackBytes <= 0)) throw new Error('--max-pack-bytes must be a positive integer');
  return options;
}

export function runContextEngine(options = {}) {
  const root = path.resolve(options.root ?? ROOT);
  const store = loadContextStore({ ...options, root });
  let retrieval = null;
  if (options.retrieval) retrieval = JSON.parse(fs.readFileSync(path.resolve(root, options.retrieval), 'utf8'));
  if (options.sharedOutput) {
    const snapshot = buildRetrievalSnapshot(store, options.query, { at: options.generatedAt });
    const sharedPath = path.resolve(root, options.sharedOutput);
    fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
    fs.writeFileSync(sharedPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    if (!retrieval) retrieval = snapshot;
  }
  const pack = planContextPack(store, {
    task_id: options.taskId,
    role_id: options.roleId,
    query: options.query,
    stage: options.stage,
    paths: options.paths,
    mandatory: options.mandatory,
    retrieval,
    retrievalReused: Boolean(options.retrieval),
    at: options.generatedAt,
    allowRestricted: options.allowRestricted,
    maxPackBytes: options.maxPackBytes ?? undefined,
    policyPath: options.policyPath,
    policySha256: store.policy_sha256,
  });
  const schemaResult = validateContextPack(pack);
  if (!schemaResult.ok) throw new Error(`context pack schema invalid: ${schemaResult.errors.join(' | ')}`);
  const destination = path.resolve(root, options.output);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, `${JSON.stringify(pack, null, 2)}\n`, 'utf8');
  return { pack, output: destination, exitCode: pack.ok ? 0 : 1 };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/context-engine.mjs --task-id <id> --role <role> --query <text> [--stage <stage>] [--path <prefix>]... [--mandatory <path>]... [--shared-output <snapshot.json>] [--retrieval <snapshot.json>] [--index <index.json>] [--output <pack.json>]');
    } else {
      const result = runContextEngine(options);
      console.log(JSON.stringify({ ok: result.pack.ok, output: result.output, pack_id: result.pack.pack_id, selected: result.pack.audit.selected, mandatory_missing: result.pack.audit.mandatory_missing, included_bytes: result.pack.audit.total_included_bytes, estimated_tokens: result.pack.audit.estimated_tokens }, null, 2));
      process.exitCode = result.exitCode;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }, null, 2));
    process.exitCode = 1;
  }
}
