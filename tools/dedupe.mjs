import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLICY_FILE = path.join(ROOT, 'specs', 'dedupe-policy.v1.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function nowIso() {
  return new Date().toISOString();
}

function tokenize(value) {
  const text = String(value ?? '').toLowerCase();
  const words = text.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const chinese = text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const grams = [];
  for (const chunk of chinese) {
    for (let index = 0; index < chunk.length - 1; index += 1) grams.push(chunk.slice(index, index + 2));
  }
  return new Set([...words, ...chinese, ...grams]);
}

function jaccard(a, b) {
  const left = a instanceof Set ? a : tokenize(a);
  const right = b instanceof Set ? b : tokenize(b);
  if (!left.size && !right.size) return 1;
  let intersection = 0;
  for (const item of left) if (right.has(item)) intersection += 1;
  return intersection / (left.size + right.size - intersection);
}

function ratio(a, b) {
  const left = String(a ?? '').trim();
  const right = String(b ?? '').trim();
  if (!left && !right) return 1;
  if (!left || !right) return 0;
  return left === right ? 1 : jaccard(left, right);
}

function scopeText(card) {
  const scope = card.scope ?? {};
  return `${(scope.in ?? []).join(' ')} ${(scope.out ?? []).join(' ')}`;
}

function compareCards(canonical, candidate, policy = loadDedupePolicy(), options = {}) {
  const weights = policy.weights;
  const components = {
    title: ratio(canonical.title, candidate.title),
    objective: ratio(canonical.objective, candidate.objective),
    scope: ratio(scopeText(canonical), scopeText(candidate)),
    deliverables: ratio((canonical.deliverables ?? []).join(' '), (candidate.deliverables ?? []).join(' ')),
    agents: ratio((canonical.routing?.agents ?? []).join(' '), (candidate.routing?.agents ?? []).join(' ')),
  };
  const score = Object.entries(weights).reduce((total, [key, weight]) => total + components[key] * weight, 0);
  const rounded = Number(score.toFixed(4));
  const action =
    rounded >= policy.thresholds.merge
      ? 'merge'
      : rounded >= policy.thresholds.split
        ? 'split'
        : 'independent';
  return {
    schema: 'codeforge.dedupe-result/v1',
    canonical_task_id: canonical.task_id,
    candidate_task_id: candidate.task_id,
    components: Object.fromEntries(
      Object.entries(components).map(([key, value]) => [key, Number(value.toFixed(4))]),
    ),
    weights,
    score: rounded,
    thresholds: policy.thresholds,
    action,
    at: options.at ?? nowIso(),
  };
}

function unique(list) {
  return [...new Set(list)];
}

export function mergeCards(canonical, candidate, options = {}) {
  const canonicalCopy = structuredClone(canonical);
  const candidateCopy = structuredClone(candidate);
  const at = options.at ?? nowIso();
  const allowed = (canonical.permissions?.allowed ?? []).filter((tool) =>
    (candidate.permissions?.allowed ?? []).includes(tool),
  );
  const denied = unique([...(canonical.permissions?.denied ?? []), ...(candidate.permissions?.denied ?? [])]);
  const requiresApproval = unique([
    ...(canonical.permissions?.requires_approval ?? []),
    ...(candidate.permissions?.requires_approval ?? []),
  ]);
  const mergedBudget = {
    total: Math.max(canonical.token_budget?.total ?? 0, candidate.token_budget?.total ?? 0),
    by_stage: Object.fromEntries(
      ['plan', 'build', 'gate', 'review', 'deliver'].map((stage) => [
        stage,
        Math.max(canonical.token_budget?.by_stage?.[stage] ?? 0, candidate.token_budget?.by_stage?.[stage] ?? 0),
      ]),
    ),
  };
  canonicalCopy.deliverables = unique([...(canonical.deliverables ?? []), ...(candidate.deliverables ?? [])]);
  canonicalCopy.routing.agents = unique([...(canonical.routing?.agents ?? []), ...(candidate.routing?.agents ?? [])]);
  canonicalCopy.scope.in = unique([...(canonical.scope?.in ?? []), ...(candidate.scope?.in ?? [])]);
  canonicalCopy.scope.out = unique([...(canonical.scope?.out ?? []), ...(candidate.scope?.out ?? [])]);
  canonicalCopy.permissions = { allowed, denied, requires_approval: requiresApproval };
  canonicalCopy.concurrency = {
    soft_limit: Math.min(canonical.concurrency?.soft_limit ?? 4, candidate.concurrency?.soft_limit ?? 4),
    hard_limit: Math.min(canonical.concurrency?.hard_limit ?? 8, candidate.concurrency?.hard_limit ?? 8),
  };
  canonicalCopy.token_budget = mergedBudget;
  canonicalCopy.dedupe = {
    canonical_task_id: canonical.task_id,
    merged_task_ids: unique([...(canonical.dedupe?.merged_task_ids ?? []), candidate.task_id]),
    source_cards: [
      ...(canonical.dedupe?.source_cards ?? [options.canonicalCardPath].filter(Boolean)),
      options.candidateCardPath,
    ].filter(Boolean),
    merged_at: at,
    budget_policy: 'max-not-sum',
    permission_policy: 'intersection-allowed-union-denied',
  };
  canonicalCopy.status = 'planned';
  canonicalCopy.updated_at = at;
  candidateCopy.status = 'cancelled';
  candidateCopy.dedupe = {
    canonical_task_id: canonical.task_id,
    duplicate_of: canonical.task_id,
    merged_at: at,
    preserved_evidence: options.candidateCardPath ?? null,
  };
  candidateCopy.updated_at = at;
  return {
    schema: 'codeforge.dedupe-merge/v1',
    canonical: canonicalCopy,
    cancelled: candidateCopy,
    summary: {
      canonical_task_id: canonical.task_id,
      duplicate_task_id: candidate.task_id,
      deliverables_added: candidateCopy.deliverables?.length ?? 0,
      agents_added: (candidate.routing?.agents ?? []).length,
      budget_total: mergedBudget.total,
      budget_policy: 'max-not-sum',
      permissions: canonicalCopy.permissions,
      preserved_evidence: [options.canonicalCardPath, options.candidateCardPath].filter(Boolean),
    },
    at: options.at ?? nowIso(),
  };
}

export function dedupePair(canonical, candidate, options = {}) {
  const policy = options.policy ?? loadDedupePolicy();
  const comparison = compareCards(canonical, candidate, policy, options);
  if (comparison.action !== 'merge') {
    return {
      ...comparison,
      merged: null,
      audit: {
        canonical_task_id: canonical.task_id,
        candidate_task_id: candidate.task_id,
        action: comparison.action,
        reason:
          comparison.action === 'split'
            ? 'overlapping scope but not enough for merge; split required'
            : 'independent tasks',
      },
    };
  }
  const merge = mergeCards(canonical, candidate, options);
  return {
    ...comparison,
    merged: merge.summary,
    canonical_card: merge.canonical,
    cancelled_card: merge.cancelled,
    audit: {
      canonical_task_id: canonical.task_id,
      candidate_task_id: candidate.task_id,
      action: 'merge',
      reason: `similarity ${comparison.score} >= ${policy.thresholds.merge}`,
      preserved_evidence: merge.summary.preserved_evidence,
    },
  };
}

export function loadDedupePolicy(file = POLICY_FILE) {
  return readJson(file);
}

const PREFLIGHT_HIGH_RISK = new Set([
  'deployment.production',
  'secret.read',
  'secret.write',
  'filesystem.bulk_delete',
  'database.admin',
  'database.migration',
  'script.unknown',
  'system.settings_change',
]);

function preflightCardErrors(card) {
  const errors = [];
  if (!card || typeof card !== 'object' || Array.isArray(card)) return ['card must be an object'];
  if (card.schema !== 'codeforge.task-card/v2') errors.push('schema must be codeforge.task-card/v2');
  if (!/^CF-\d{4}-\d{3}$/.test(card.task_id ?? '')) errors.push('task_id must match CF-YYYY-NNN');
  if (!['draft', 'planned'].includes(card.status)) errors.push('pre-dispatch status must be draft or planned');
  if (typeof card.title !== 'string' || card.title.length < 4) errors.push('title too short');
  if (typeof card.objective !== 'string' || card.objective.length < 20) errors.push('objective too short');
  if (!card.scope || !Array.isArray(card.scope.in) || !Array.isArray(card.scope.out)) errors.push('scope.in/out arrays required');
  if (!Array.isArray(card.deliverables)) errors.push('deliverables array required');
  if (!card.routing || !Array.isArray(card.routing.agents) || !card.routing.agents.length) errors.push('routing.agents required');
  for (const key of ['allowed', 'denied', 'requires_approval']) {
    if (!Array.isArray(card.permissions?.[key])) errors.push(`permissions.${key} array required`);
  }
  const allowed = new Set(card.permissions?.allowed ?? []);
  const denied = new Set(card.permissions?.denied ?? []);
  const approval = new Set(card.permissions?.requires_approval ?? []);
  for (const tool of allowed) {
    if (denied.has(tool) || approval.has(tool)) errors.push(`permission overlap: ${tool}`);
    if (PREFLIGHT_HIGH_RISK.has(tool)) errors.push(`high-risk tool directly allowed: ${tool}`);
  }
  for (const tool of denied) if (approval.has(tool)) errors.push(`permission overlap: ${tool}`);
  if (!card.concurrency || !Number.isInteger(card.concurrency.soft_limit) || !Number.isInteger(card.concurrency.hard_limit)
    || card.concurrency.soft_limit < 1 || card.concurrency.hard_limit > 8
    || card.concurrency.soft_limit > card.concurrency.hard_limit) errors.push('invalid concurrency limits');
  if (!card.token_budget || !Number.isInteger(card.token_budget.total) || card.token_budget.total < 1000) errors.push('invalid token budget');
  if (!card.approval || typeof card.approval.required !== 'boolean') errors.push('approval.required boolean required');
  return errors;
}

/**
 * Explicit pre-dispatch gate. It never mutates input cards and never writes files.
 * Callers must stop dispatch when `dispatch_allowed` is false. `split` and all
 * validation errors fail closed; only `independent` cards are dispatchable.
 */
export function preflightDedupe(cards, options = {}) {
  const policy = options.policy ?? loadDedupePolicy();
  const at = options.at ?? nowIso();
  const input = Array.isArray(cards) ? cards : [];
  const errors = [];
  const decisions = [];
  const accepted = [];
  const blocked = [];
  const seenIds = new Set();
  const normalized = input.map((card, index) => {
    const cardErrors = preflightCardErrors(card);
    if (cardErrors.length) errors.push({ task_id: card?.task_id ?? null, index, errors: cardErrors });
    if (card?.task_id && seenIds.has(card.task_id)) errors.push({ task_id: card.task_id, index, errors: ['duplicate task_id in input'] });
    if (card?.task_id) seenIds.add(card.task_id);
    return {
      card,
      index,
      path: options.cardPaths?.[index] ?? null,
      sha256: options.cardHashes?.[index] ?? null,
      valid: cardErrors.length === 0,
    };
  });
  const candidates = normalized
    .filter((item) => item.valid)
    .sort((left, right) => String(left.card.created_at ?? '').localeCompare(String(right.card.created_at ?? ''))
      || left.card.task_id.localeCompare(right.card.task_id)
      || left.index - right.index);

  for (const candidate of candidates) {
    let best = null;
    for (const canonical of accepted) {
      const comparison = compareCards(canonical.card, candidate.card, policy);
      comparison.at = at;
      if (!best || comparison.score > best.comparison.score) best = { canonical, comparison };
    }
    if (!best) {
      accepted.push(candidate);
      decisions.push({
        candidate_task_id: candidate.card.task_id,
        canonical_task_id: null,
        action: 'independent',
        score: 1,
        blocked: false,
        dispatchable: true,
        reason: 'no earlier accepted card matched',
        source: { path: candidate.path, sha256: candidate.sha256 },
        at,
      });
      continue;
    }

    const { canonical, comparison } = best;
    if (comparison.action === 'independent') {
      accepted.push(candidate);
      decisions.push({
        candidate_task_id: candidate.card.task_id,
        canonical_task_id: canonical.card.task_id,
        action: 'independent',
        score: comparison.score,
        components: comparison.components,
        thresholds: comparison.thresholds,
        blocked: false,
        dispatchable: true,
        reason: `below independent threshold relative to ${canonical.card.task_id}`,
        source: { path: candidate.path, sha256: candidate.sha256 },
        at,
      });
      continue;
    }
    if (comparison.action === 'merge') {
      const merge = mergeCards(canonical.card, candidate.card, {
        canonicalCardPath: canonical.path,
        candidateCardPath: candidate.path,
        at,
      });
      const mergeErrors = preflightCardErrors(merge.canonical);
      const approved = merge.canonical.approval?.required !== true || merge.canonical.approval?.status === 'approved';
      if (!approved) mergeErrors.push('merged card requires approval before dispatch');
      if (mergeErrors.length) {
        errors.push({ task_id: candidate.card.task_id, errors: mergeErrors.map((error) => `unsafe merge: ${error}`) });
      }
      const blockedCandidate = mergeErrors.length > 0;
      decisions.push({
        candidate_task_id: candidate.card.task_id,
        canonical_task_id: canonical.card.task_id,
        action: 'merge',
        score: comparison.score,
        components: comparison.components,
        thresholds: comparison.thresholds,
        blocked: true,
        dispatchable: false,
        reason: blockedCandidate ? 'duplicate merge proposed but merged card failed safety validation' : `duplicate of ${canonical.card.task_id}; candidate dispatch blocked pending explicit merge application`,
        proposed_merge: {
          canonical_card: merge.canonical,
          cancelled_card: merge.cancelled,
          summary: merge.summary,
        },
        source: { path: candidate.path, sha256: candidate.sha256 },
        at,
      });
      blocked.push(candidate.card.task_id);
      if (!blockedCandidate) {
        canonical.card = merge.canonical;
        canonical.proposed = true;
      }
      continue;
    }

    const isSplit = comparison.action === 'split';
    decisions.push({
      candidate_task_id: candidate.card.task_id,
      canonical_task_id: canonical.card.task_id,
      action: comparison.action,
      score: comparison.score,
      components: comparison.components,
      thresholds: comparison.thresholds,
      blocked: true,
      dispatchable: false,
      reason: isSplit ? 'overlapping scope requires explicit split before dispatch' : 'invalid dedupe action',
      source: { path: candidate.path, sha256: candidate.sha256 },
      at,
    });
    blocked.push(candidate.card.task_id);
  }

  for (const item of normalized.filter((entry) => !entry.valid)) {
    blocked.push(item.card?.task_id ?? `input-${item.index + 1}`);
    decisions.push({
      candidate_task_id: item.card?.task_id ?? null,
      canonical_task_id: null,
      action: 'invalid',
      score: null,
      blocked: true,
      dispatchable: false,
      reason: 'invalid task card; fail closed',
      source: { path: item.path, sha256: item.sha256 },
      at,
    });
  }

  const uniqueBlocked = [...new Set(blocked)];
  return {
    schema: 'codeforge.dedupe-preflight/v1',
    policy: 'specs/dedupe-policy.v1.json',
    generated_at: at,
    input_count: input.length,
    accepted_count: accepted.length,
    blocked_count: uniqueBlocked.length,
    dispatch_allowed: errors.length === 0 && uniqueBlocked.length === 0,
    dispatchable_task_ids: accepted.filter((item) => !item.proposed).map((item) => item.card.task_id),
    blocked_task_ids: uniqueBlocked,
    canonical_cards: accepted.map((item) => ({ task_id: item.card.task_id, proposed_merge: Boolean(item.proposed), card: item.card })),
    decisions,
    errors,
    integration: {
      status: 'standalone-preflight-only',
      main_process_modified: false,
      historical_m2_m3_modified: false,
      rule: 'Dispatcher must call preflightDedupe and refuse the whole batch unless dispatch_allowed=true; this CLI does not mutate historical pilots.',
    },
    evidence_classification: options.evidenceClassification ?? 'synthetic',
    at,
  };
}

export function validateDedupeResult(result) {
  const errors = [];
  if (!result || result.schema !== 'codeforge.dedupe-result/v1') errors.push('dedupe result schema invalid');
  if (!['merge', 'split', 'independent'].includes(result?.action)) errors.push('dedupe action invalid');
  if (result?.action === 'merge' && result.score < result.thresholds.merge) errors.push('merge below threshold');
  if (result?.action === 'independent' && result.score >= result.thresholds.independent_below) {
    errors.push('independent above threshold');
  }
  return { ok: errors.length === 0, errors };
}

export const DEDUPE_POLICY_FILE = POLICY_FILE;