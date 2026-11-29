export const HANDOFF_FIELDS = ['decision', 'evidence', 'changed_files', 'risks', 'next_action'];

export function createHandoff(input) {
  return {
    schema: 'codeforge.handoff/v1',
    node_id: input.node_id,
    role_id: input.role_id,
    decision: input.decision,
    evidence: input.evidence ?? [],
    changed_files: input.changed_files ?? [],
    risks: input.risks ?? [],
    next_action: input.next_action,
    ...(Number.isInteger(input.tokens_used) ? { tokens_used: input.tokens_used } : {}),
  };
}

export function validateHandoff(handoff, options = {}) {
  const errors = [];
  if (!handoff || typeof handoff !== 'object') return { ok: false, errors: ['handoff 不是对象'] };
  if (handoff.schema !== 'codeforge.handoff/v1') errors.push('handoff.schema 非法');
  for (const field of ['node_id', 'role_id']) {
    if (typeof handoff[field] !== 'string' || handoff[field].length < 1) errors.push(`handoff.${field} 缺失`);
  }
  if (typeof handoff.decision !== 'string' || handoff.decision.length < 2) errors.push('handoff.decision 过短');
  if (typeof handoff.next_action !== 'string' || handoff.next_action.length < 2) errors.push('handoff.next_action 过短');
  for (const field of ['evidence', 'changed_files', 'risks']) {
    if (!Array.isArray(handoff[field])) errors.push(`handoff.${field} 必须是数组`);
  }
  if (handoff.tokens_used !== undefined && (!Number.isInteger(handoff.tokens_used) || handoff.tokens_used < 0)) {
    errors.push('handoff.tokens_used 必须是非负整数');
  }
  const required = options.requiredFields ?? HANDOFF_FIELDS;
  for (const field of required) {
    if (!HANDOFF_FIELDS.includes(field)) {
      errors.push(`unknown handoff field: ${field}`);
      continue;
    }
    const value = handoff[field];
    if (value === undefined || (typeof value === 'string' && value.length === 0)) {
      errors.push(`handoff.${field} 必填`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function handoffSummary(handoffs) {
  const list = handoffs.filter(Boolean);
  const changed = new Set(list.flatMap((item) => item.changed_files ?? []));
  return {
    count: list.length,
    missing: list.filter((item) => validateHandoff(item).ok === false).length,
    changed_files: changed.size,
    risks: list.flatMap((item) => item.risks ?? []),
  };
}