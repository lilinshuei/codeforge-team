import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'roi-policy.v1.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function nowIso() {
  return new Date().toISOString();
}

export function loadRoiPolicy(file = POLICY_FILE) {
  return readJson(file);
}

export function decideRoi(record, policy = loadRoiPolicy()) {
  const confidence = typeof record.confidence === 'number' ? record.confidence : 1;
  if (confidence < policy.min_confidence) return 'review';
  const tokenOk = record.actual_tokens <= record.estimated_tokens;
  const qualityOk = record.actual_quality_gain >= record.estimated_quality_gain;
  const timeOk = record.actual_minutes_saved >= record.estimated_minutes_saved;
  if (tokenOk && qualityOk && timeOk) return 'keep';
  const severe =
    record.actual_tokens > record.estimated_tokens * 1.5 ||
    record.actual_quality_gain + 20 < record.estimated_quality_gain;
  return severe ? 'reject' : 'review';
}

export function createRoiRecord(input, policy = loadRoiPolicy()) {
  const record = {
    schema: 'codeforge.roi-record/v1',
    id: input.id,
    task_id: input.task_id,
    agent_id: input.agent_id,
    estimated_tokens: input.estimated_tokens,
    actual_tokens: input.actual_tokens,
    estimated_quality_gain: input.estimated_quality_gain,
    actual_quality_gain: input.actual_quality_gain,
    estimated_minutes_saved: input.estimated_minutes_saved,
    actual_minutes_saved: input.actual_minutes_saved,
    decision: input.decision,
    basis: input.basis,
    synthetic: input.synthetic ?? true,
    confidence: input.confidence ?? 0.9,
    created_at: input.created_at ?? nowIso(),
  };
  record.decision = record.decision ?? decideRoi(record, policy);
  return record;
}

export function validateRoiRecord(record, policy = loadRoiPolicy()) {
  const errors = [];
  if (!record || typeof record !== 'object') return { ok: false, errors: ['record is not an object'] };
  if (record.schema !== 'codeforge.roi-record/v1') errors.push('schema invalid');
  for (const field of policy.required_fields) {
    if (record[field] === undefined || record[field] === null || record[field] === '') {
      errors.push(`missing field: ${field}`);
    }
  }
  if (!/^ROI-[A-Z0-9-]+$/.test(record.id ?? '')) errors.push('id must match ROI-*');
  if (!/^CF-\d{4}-\d{3}$/.test(record.task_id ?? '')) errors.push('task_id invalid');
  if (typeof record.agent_id !== 'string' || !record.agent_id) errors.push('agent_id invalid');
  for (const field of [
    'estimated_tokens',
    'actual_tokens',
    'estimated_quality_gain',
    'actual_quality_gain',
    'estimated_minutes_saved',
    'actual_minutes_saved',
  ]) {
    if (typeof record[field] !== 'number' || Number.isNaN(record[field]) || record[field] < 0) {
      errors.push(`${field} must be a non-negative number`);
    }
  }
  if (!policy.decision_values.includes(record.decision)) errors.push('decision invalid');
  if (typeof record.basis !== 'string' || record.basis.length < 8) errors.push('basis too short');
  if (typeof record.synthetic !== 'boolean') errors.push('synthetic must be boolean');
  if (typeof record.confidence !== 'number' || record.confidence < 0 || record.confidence > 1) {
    errors.push('confidence must be 0..1');
  }
  if (Number.isNaN(Date.parse(record.created_at))) errors.push('created_at invalid');
  if (record.decision === 'keep') {
    if (record.confidence < policy.min_confidence) errors.push('keep below min confidence');
    if (record.actual_tokens > record.estimated_tokens) errors.push('keep record exceeds estimated tokens');
    if (record.actual_quality_gain < record.estimated_quality_gain) errors.push('keep record misses quality gain');
  }
  return { ok: errors.length === 0, errors };
}

export function summarizeRoi(records, policy = loadRoiPolicy()) {
  const decisions = { keep: 0, review: 0, reject: 0 };
  for (const record of records) decisions[record.decision] = (decisions[record.decision] ?? 0) + 1;
  const estimated = records.reduce((sum, record) => sum + record.estimated_tokens, 0);
  const actual = records.reduce((sum, record) => sum + record.actual_tokens, 0);
  return {
    schema: 'codeforge.roi-summary/v1',
    total: records.length,
    decisions,
    estimated_tokens: estimated,
    actual_tokens: actual,
    token_delta: actual - estimated,
    min_records_m3: policy.min_records_m3,
    meets_m3_minimum: records.length >= policy.min_records_m3,
    all_synthetic: records.every((record) => record.synthetic === true),
    at: nowIso(),
  };
}

export function writeRoiLedger(file, records) {
  const absolute = path.isAbsolute(file) ? file : path.resolve(ROOT, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const content = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
  fs.writeFileSync(absolute, content, 'utf8');
  return {
    path: path.relative(ROOT, absolute).replaceAll('\\', '/'),
    count: records.length,
    sha256: crypto.createHash('sha256').update(content).digest('hex'),
  };
}

export const ROI_POLICY_FILE = POLICY_FILE;