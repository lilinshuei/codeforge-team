import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'orchestration-v4-policy.json');

function loadPolicy(file) {
  return JSON.parse(fs.readFileSync(file ?? DEFAULT_POLICY, 'utf8'));
}

function tokenize(value) {
  return new Set(String(value ?? '').toLowerCase().match(/[a-z0-9][a-z0-9._-]*/g) ?? []);
}

function roleText(agent) {
  return `${agent.id} ${agent.profession_zh ?? ''} ${agent.name_zh ?? ''} ${agent.group ?? ''}`.toLowerCase();
}

function relevance(agent, queryTokens) {
  const tokens = tokenize(roleText(agent));
  let score = 0;
  for (const token of queryTokens) {
    if (tokens.has(token)) score += 2;
    else if ([...tokens].some((item) => item.includes(token) || token.includes(item))) score += 1;
  }
  return score;
}

function lifecycleMap(lifecycle) {
  const roles = lifecycle?.roles ?? lifecycle?.agents ?? [];
  return new Map(roles.map((role) => [role.role_id ?? role.id, role.state ?? role.status]));
}

/**
 * Build a 4-12 role execution cell without spawning processes.
 * Eligibility is fail-closed: only trial/active roles may be activated.
 */
export function formDynamicCell(options = {}) {
  const policy = options.policy ?? loadPolicy(options.policyFile);
  const config = policy.dynamic_cells;
  const team = options.team ?? JSON.parse(fs.readFileSync(path.join(ROOT, 'team.json'), 'utf8'));
  const registry = options.registry ?? JSON.parse(fs.readFileSync(path.join(ROOT, 'specs', 'agent-registry.v2.json'), 'utf8'));
  const lifecycle = options.lifecycle;
  const tier = options.tier ?? 'standard';
  const targetSize = Math.max(config.min_size, Math.min(options.maxSize ?? config.tier_sizes[tier] ?? config.tier_sizes.standard, config.max_size));
  const states = lifecycleMap(lifecycle);
  const agents = new Map(registry.agents.map((agent) => [agent.id, agent]));
  const requestedGroups = [...new Set(options.groups ?? [])];
  const risks = [...new Set(options.risks ?? [])];
  const requestedRoles = [...new Set(options.requestedRoles ?? [])];
  const errors = [];
  const selected = new Map();
  const activationReasons = new Map();

  const add = (roleId, reason) => {
    const agent = agents.get(roleId);
    if (!agent) {
      errors.push(`unknown role: ${roleId}`);
      return false;
    }
    const state = states.get(roleId);
    if (!config.eligible_states.includes(state)) {
      errors.push(`role not eligible: ${roleId} (${state ?? 'missing-lifecycle-state'})`);
      return false;
    }
    if (!selected.has(roleId)) {
      selected.set(roleId, agent);
      activationReasons.set(roleId, reason);
    } else if (!activationReasons.get(roleId).includes(reason)) {
      activationReasons.set(roleId, `${activationReasons.get(roleId)}; ${reason}`);
    }
    return true;
  };

  add(config.required_lead, 'required project lead');
  for (const group of requestedGroups) {
    const lead = config.group_leads[group];
    if (!lead) errors.push(`unknown group: ${group}`);
    else add(lead, `lead for requested group ${group}`);
  }
  for (const risk of risks) {
    for (const roleId of config.risk_roles[risk] ?? []) add(roleId, `required by risk ${risk}`);
  }
  for (const roleId of requestedRoles) add(roleId, 'explicitly requested role');

  const queryTokens = tokenize(`${options.query ?? ''} ${requestedGroups.join(' ')} ${risks.join(' ')} ${requestedRoles.join(' ')}`);
  const candidates = registry.agents
    .filter((agent) => !selected.has(agent.id))
    .filter((agent) => config.eligible_states.includes(states.get(agent.id)))
    .map((agent) => ({
      agent,
      score: relevance(agent, queryTokens),
      stateRank: states.get(agent.id) === 'active' ? 1 : 0,
      groupRank: requestedGroups.includes(agent.group) ? 1 : 0,
    }))
    .sort((left, right) => right.score - left.score
      || right.stateRank - left.stateRank
      || right.groupRank - left.groupRank
      || left.agent.id.localeCompare(right.agent.id));

  for (const candidate of candidates) {
    if (selected.size >= targetSize) break;
    add(candidate.agent.id, candidate.score > 0 ? `query relevance ${candidate.score}` : 'fill cell to tier target');
  }

  if (selected.size < config.min_size) errors.push(`only ${selected.size} eligible roles; minimum is ${config.min_size}`);
  if (selected.size > config.max_size) errors.push(`cell exceeds maximum size ${config.max_size}`);

  const roles = [...selected.keys()];
  const leads = roles.filter((roleId) => Object.values(config.group_leads).includes(roleId) || roleId === config.required_lead);
  const specialists = roles.filter((roleId) => !leads.includes(roleId));
  const excluded = registry.agents
    .filter((agent) => !selected.has(agent.id))
    .map((agent) => ({ role_id: agent.id, state: states.get(agent.id) ?? null, reason: config.eligible_states.includes(states.get(agent.id)) ? 'not selected for this cell' : 'lifecycle state not eligible' }));

  return {
    schema: 'codeforge.dynamic-cell/v1',
    policy_version: policy.version,
    task_id: options.taskId ?? null,
    tier,
    target_size: targetSize,
    size: roles.length,
    ok: errors.length === 0,
    blocked: errors.length > 0,
    roles,
    leads,
    specialists,
    groups: [...new Set(roles.map((roleId) => agents.get(roleId)?.group).filter(Boolean))],
    activation_reasons: Object.fromEntries(activationReasons),
    excluded,
    errors,
    rule: 'Planning only: no process is spawned and no role permission is changed.',
  };
}
