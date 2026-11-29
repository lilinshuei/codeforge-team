import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUTPUT = path.join(ROOT, 'specs', 'context-index.v0.json');
export const CONTEXT_INDEX_V0_FILE = OUTPUT;
export const CONTEXT_INDEX_V1_FILE = path.join(ROOT, 'specs', 'context-index.v1.json');
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'state', '.qoder', '.idea', '.vscode', 'coverage']);
const EXCLUDED_FILES = new Set([
  'M1-VALIDATION.json',
  'M2-VALIDATION.json',
  'M3-VALIDATION.json',
  'M1-EXECUTION-REPORT.md',
  'M2-EXECUTION-REPORT.md',
  'M3-EXECUTION-REPORT.md',
]);
const INCLUDED_EXT = new Set(['.md', '.json', '.mjs', '.js', '.yaml', '.yml', '.csv', '.txt', '.html', '.css']);
const MAX_BYTES = 300000;

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function tokenize(text) {
  const lower = text.toLowerCase();
  const words = lower.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const chinese = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const grams = [];
  for (const chunk of chinese) {
    for (let index = 0; index < chunk.length - 1; index += 1) grams.push(chunk.slice(index, index + 2));
  }
  return [...new Set([...words, ...chinese, ...grams])].slice(0, 120);
}

function titleOf(text, relative) {
  const heading = text.split(/\r?\n/).find((line) => /^#{1,3}\s+/.test(line));
  if (heading) return heading.replace(/^#{1,3}\s+/, '').trim().slice(0, 120);
  const first = text.split(/\r?\n/).find((line) => line.trim().length > 0);
  return (first ?? relative).trim().slice(0, 120);
}

function walk(dir, prefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (EXCLUDED_FILES.has(relative.replaceAll('\\', '/'))) continue;
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      files.push(...walk(path.join(dir, entry.name), relative));
      continue;
    }
    if (!INCLUDED_EXT.has(path.extname(entry.name).toLowerCase())) continue;
    const stat = fs.statSync(path.join(dir, entry.name));
    if (stat.size > MAX_BYTES) continue;
    files.push(relative);
  }
  return files;
}

export function buildContextIndex(options = {}) {
  const root = options.root ?? ROOT;
  const files = walk(root).sort();
  const entries = [];
  for (const relative of files) {
    if (/^specs\/(?:m4\/)?context-index(?:\.v\d+)?\.json$/.test(relative.replaceAll('\\', '/'))) continue;
    const absolute = path.join(root, relative);
    const buffer = fs.readFileSync(absolute);
    const text = buffer.toString('utf8');
    entries.push({
      path: relative.replaceAll('\\', '/'),
      bytes: buffer.length,
      sha256: sha256(buffer),
      title: titleOf(text, relative),
      excerpt: text.replace(/\s+/g, ' ').slice(0, 240),
      terms: tokenize(`${relative}\n${text.slice(0, 8000)}`),
    });
  }
  const schema = options.schema ?? 'codeforge.context-index/v0';
  const output = options.output ?? (schema === 'codeforge.context-index/v0' ? OUTPUT : null);
  const index = {
    schema,
    version: options.version ?? '0.1.0',
    generated_at: new Date().toISOString(),
    root: path.relative(path.dirname(ROOT), root).replaceAll('\\', '/') || '.',
    file_count: entries.length,
    total_bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
    files: entries,
  };
  if (options.write !== false && output) {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  }
  return index;
}

export function loadContextIndex(file = OUTPUT) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function searchContext(index, query, options = {}) {
  const limit = options.limit ?? 8;
  const terms = query
    .toLowerCase()
    .split(/[\s,，;；/|]+/)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
  const phrase = query.toLowerCase().trim();
  const scored = [];
  for (const file of index.files) {
    if (options.exclude?.some((prefix) => file.path.startsWith(prefix))) continue;
    let score = 0;
    const reasons = [];
    const lowerPath = file.path.toLowerCase();
    const lowerTitle = file.title.toLowerCase();
    const lowerExcerpt = file.excerpt.toLowerCase();
    for (const term of terms) {
      if (lowerPath.includes(term)) {
        score += 4;
        reasons.push(`path:${term}`);
      }
      if (lowerTitle.includes(term)) {
        score += 3;
        reasons.push(`title:${term}`);
      }
      if (file.terms.includes(term)) {
        score += 2;
        reasons.push(`term:${term}`);
      }
      if (lowerExcerpt.includes(term)) {
        score += 1;
        reasons.push(`excerpt:${term}`);
      }
    }
    if (phrase.length >= 3 && (lowerTitle.includes(phrase) || lowerExcerpt.includes(phrase))) {
      score += 5;
      reasons.push('phrase');
    }
    if (score > 0) {
      scored.push({ path: file.path, title: file.title, bytes: file.bytes, score, reason: reasons.slice(0, 6).join(', ') });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

export function estimateSavings(index, selected) {
  const selectedBytes = selected.reduce((sum, item) => sum + item.bytes, 0);
  const total = index.total_bytes || 1;
  const savedPct = Math.max(0, Math.min(100, ((total - selectedBytes) / total) * 100));
  return {
    total_bytes: index.total_bytes,
    selected_bytes: selectedBytes,
    selected_files: selected.length,
    total_files: index.file_count,
    saved_pct: Number(savedPct.toFixed(2)),
    tokens_total_estimate: Math.ceil(index.total_bytes / 4),
    tokens_selected_estimate: Math.ceil(selectedBytes / 4),
  };
}

export function selectContext(index, node, options = {}) {
  const query = `${node.owner_role} ${node.stage} ${node.title} ${node.outputs.join(' ')}`;
  const search = searchContext(index, query, {
    limit: options.limit ?? 5,
    exclude: ['pilots/', 'M0-', 'M1-', 'adapters/', 'specs/context-index', ...(options.exclude ?? [])],
  });
  const byPath = new Map(index.files.map((file) => [file.path, file]));
  const mandatory = [...new Set(options.mandatory ?? [])];
  const selected = [];
  const seen = new Set();
  for (const filePath of mandatory) {
    const file = byPath.get(filePath);
    if (!file) continue;
    if (!seen.has(file.path)) {
      selected.push({
        path: file.path,
        title: file.title,
        bytes: file.bytes,
        score: 0,
        reason: 'mandatory:stage',
        mandatory: true,
      });
      seen.add(file.path);
    }
  }
  for (const hit of search) {
    if (seen.has(hit.path)) continue;
    selected.push(hit);
    seen.add(hit.path);
    if (selected.length >= (options.maxSelected ?? 10)) break;
  }
  const missed = mandatory.filter((filePath) => !seen.has(filePath));
  return {
    query,
    selected,
    mandatory,
    missed,
    savings: estimateSavings(index, selected),
  };
}

export function contextForNode(index, node, options = {}) {
  return selectContext(index, node, options);
}

export const CONTEXT_INDEX_FILE = OUTPUT;