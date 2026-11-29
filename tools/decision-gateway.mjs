import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'orchestration-v4-policy.json');
const DEFAULT_LEDGER = path.join(ROOT, 'state', 'm4', 'decisions.jsonl');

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

function loadPolicy(file) {
  return JSON.parse(fs.readFileSync(file ?? DEFAULT_POLICY, 'utf8'));
}

export function decisionAllows(decision, policy = loadPolicy()) {
  if (!decision || !policy.decision.types.includes(decision.type)) return false;
  if (!Number.isFinite(decision.confidence) || decision.confidence < 0 || decision.confidence > 1) return false;
  if (decision.type === 'score' && (!Number.isFinite(decision.result) || decision.result < policy.decision.score_range[0] || decision.result > policy.decision.score_range[1])) return false;
  if (decision.type === 'noul' && typeof decision.result !== 'boolean') return false;
  if (decision.type === 'choice' && (typeof decision.result !== 'string' || !decision.result)) return false;
  if (decision.type === 'noul' && decision.risk === true && decision.result === true && decision.confidence >= policy.decision.high_risk_noul && !['ask', 'deny'].includes(decision.action)) return false;
  if (decision.type === 'choice' && decision.confidence < policy.decision.low_confidence && !['ask', 'escalate'].includes(decision.action)) return false;
  return ['allow', 'ask', 'deny', 'escalate'].includes(decision.action);
}

export function recordDecision(options = {}) {
  const policy = options.policy ?? loadPolicy(options.policyFile);
  const at = options.at ?? new Date().toISOString();
  const core = {
    task_id: options.task_id,
    node_id: options.node_id,
    role_id: options.role_id,
    type: options.type,
    question: options.question,
    input_sha256: sha256(stableStringify(options.state ?? {})),
    result: options.result,
    confidence: options.confidence,
    action: options.action,
    risk: options.risk === true,
    policy_version: options.policyVersion ?? policy.version,
    evidence: options.evidence ?? [],
  };
  const record = {
    schema: 'codeforge.decision-record/v1',
    decision_id: sha256(stableStringify(core)),
    recorded_at: at,
    ...core,
    allowed: decisionAllows(core, policy),
  };
  const ledger = path.resolve(options.root ?? ROOT, options.ledgerPath ?? 'state/m4/decisions.jsonl');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const existing = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
  const duplicate = existing.find((item) => item.decision_id === record.decision_id);
  if (duplicate) {
    if (stableStringify(duplicate) !== stableStringify(record)) throw new Error('conflicting decision record id');
    return { record: duplicate, appended: false };
  }
  fs.appendFileSync(ledger, `${JSON.stringify(record)}\n`, 'utf8');
  return { record, appended: true };
}

export function summarizeDecisions(options = {}) {
  const ledger = path.resolve(options.root ?? ROOT, options.ledgerPath ?? 'state/m4/decisions.jsonl');
  const records = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
  return {
    total: records.length,
    allowed: records.filter((record) => record.allowed).length,
    blocked: records.filter((record) => !record.allowed).length,
    by_type: Object.fromEntries(['choice', 'score', 'noul'].map((type) => [type, records.filter((record) => record.type === type).length])),
    low_confidence: records.filter((record) => record.confidence < 0.75).length,
  };
}
