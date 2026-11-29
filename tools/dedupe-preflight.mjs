import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { preflightDedupe } from './dedupe.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_OUTPUT = path.join(ROOT, 'pilots', 'm4', 'governance', 'dedupe-preflight.json');

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${crypto.randomUUID()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}

export function runPreflight({ root = ROOT, inputs = [], output = DEFAULT_OUTPUT, failOnBlock = false, generatedAt = new Date().toISOString(), evidenceClassification = 'synthetic' } = {}) {
  const resolvedRoot = path.resolve(root);
  const cards = [];
  const cardPaths = [];
  const cardHashes = [];
  const readErrors = [];
  for (const input of inputs) {
    const absolute = path.isAbsolute(input) ? input : path.join(resolvedRoot, input);
    let buffer;
    try {
      buffer = fs.readFileSync(absolute);
    } catch (error) {
      readErrors.push({ path: input, error: error.code ?? error.message });
      continue;
    }
    try {
      cards.push(JSON.parse(buffer.toString('utf8')));
      cardPaths.push(path.relative(resolvedRoot, absolute).replaceAll('\\', '/'));
      cardHashes.push(sha256(buffer));
    } catch (error) {
      readErrors.push({ path: input, error: `JSON parse: ${error.message}` });
    }
  }
  const report = preflightDedupe(cards, { cardPaths, cardHashes, at: generatedAt, evidenceClassification });
  report.input_files = cardPaths;
  report.input_sha256 = Object.fromEntries(cardPaths.map((item, index) => [item, cardHashes[index]]));
  report.read_errors = readErrors;
  report.dispatch_allowed = report.dispatch_allowed && readErrors.length === 0;
  if (readErrors.length) {
    report.errors.push(...readErrors.map((item) => ({ task_id: null, errors: [`unreadable input: ${item.error}`] })));
    report.blocked_count += readErrors.length;
  }
  report.cli = {
    tool: 'tools/dedupe-preflight.mjs',
    fail_on_block: failOnBlock,
    apply: false,
    note: 'Report-only preflight. No task card or historical M2/M3 file is written.',
  };
  const destination = path.isAbsolute(output) ? output : path.join(resolvedRoot, output);
  atomicWrite(destination, report);
  const exitCode = !report.dispatch_allowed && failOnBlock ? 2 : 0;
  return { report, output: destination, exitCode };
}

export function parseArgs(argv) {
  const options = { root: ROOT, inputs: [], output: DEFAULT_OUTPUT, failOnBlock: false, generatedAt: new Date().toISOString(), evidenceClassification: 'synthetic' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = argv[++index];
    else if (arg === '--input') options.inputs.push(argv[++index]);
    else if (arg === '--output') options.output = argv[++index];
    else if (arg === '--generated-at') options.generatedAt = argv[++index];
    else if (arg === '--classification') options.evidenceClassification = argv[++index];
    else if (arg === '--fail-on-block') options.failOnBlock = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.root || !options.output || !options.inputs.length) throw new Error('--input is required at least once');
  if (!['synthetic', 'local', 'real'].includes(options.evidenceClassification)) throw new Error('--classification must be synthetic, local or real');
  if (Number.isNaN(Date.parse(options.generatedAt))) throw new Error('--generated-at must be ISO');
  return options;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: node tools/dedupe-preflight.mjs --input <card.json> [--input <card.json> ...] [--output <report.json>] [--fail-on-block] [--classification synthetic|local|real]');
    } else {
      const result = runPreflight(options);
      console.log(JSON.stringify({ dispatch_allowed: result.report.dispatch_allowed, exit_code: result.exitCode, output: path.relative(options.root, result.output).replaceAll('\\', '/'), input_count: result.report.input_count, blocked_task_ids: result.report.blocked_task_ids, decisions: result.report.decisions.map((item) => ({ candidate: item.candidate_task_id, canonical: item.canonical_task_id, action: item.action, score: item.score, blocked: item.blocked })) }, null, 2));
      process.exitCode = result.exitCode;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
