import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODEL_CLASSES = ['reasoning', 'coding', 'high-accuracy', 'fast', 'multimodal'];

export function loadRouting(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function routeRole(routing, roleId, taskTier = 'standard') {
  const role = routing.role_routes?.[roleId];
  if (!role) {
    return {
      role_id: roleId,
      primary: routing.default_route?.primary ?? 'reasoning',
      fallbacks: routing.default_route?.fallbacks ?? ['fast'],
      reason: 'role route missing; use default',
      tier: taskTier,
    };
  }

  const tierRule = routing.tier_rules?.[taskTier] ?? {};
  const extra = tierRule.extra_fallbacks ?? [];
  const fallbacks = [...new Set([...(role.fallbacks ?? []), ...extra])].filter(
    (model) => model !== role.primary && MODEL_CLASSES.includes(model),
  );

  return {
    role_id: roleId,
    primary: role.primary,
    fallbacks,
    reason: `static role route: ${role.model_class_zh ?? role.primary}; tier=${taskTier}`,
    tier: taskTier,
    downgrade_allowed: false,
  };
}

export function routeGraph(routing, graph, taskTier = 'standard') {
  return Object.fromEntries(
    graph.nodes.map((node) => [node.id, routeRole(routing, node.owner_role, taskTier)]),
  );
}

function healthStatus(health, model, threshold) {
  const item = health?.[model];
  if (!item) return { available: true, failures: 0 };
  const failures = Number.isInteger(item.failures) ? item.failures : 0;
  return {
    available: item.available !== false && failures < threshold,
    failures,
  };
}

export function routeRoleDynamic(routing, roleId, taskTier = 'standard', options = {}) {
  const base = routeRole(routing, roleId, taskTier);
  const dynamic = routing.dynamic ?? {};
  const rank = dynamic.rank ?? { fast: 1, multimodal: 2, coding: 3, 'high-accuracy': 4, reasoning: 5 };
  const threshold = options.healthFailureThreshold ?? dynamic.health_failure_threshold ?? 2;
  const health = options.health ?? {};
  const forcedUnavailable = new Set(options.forcedUnavailable ?? []);
  const candidates = [base.primary, ...base.fallbacks].filter(
    (model, index, list) => MODEL_CLASSES.includes(model) && list.indexOf(model) === index,
  );
  const availability = Object.fromEntries(
    candidates.map((model) => [
      model,
      {
        ...healthStatus(health, model, threshold),
        available: !forcedUnavailable.has(model) && healthStatus(health, model, threshold).available,
      },
    ]),
  );
  const primaryRank = rank[base.primary] ?? 0;
  const selected = candidates.find((model) => availability[model].available) ?? null;

  if (!selected) {
    return {
      ...base,
      schema: 'codeforge.model-route-decision/v1',
      selected: null,
      attempts: candidates.length,
      status: 'blocked',
      blocked: true,
      requires_approval: false,
      downgrade: false,
      fallback_reason: 'all candidate models unavailable',
      availability,
      dynamic: true,
    };
  }

  const selectedRank = rank[selected] ?? 0;
  const downgrade = selected !== base.primary && selectedRank < primaryRank;
  const critical = (dynamic.never_downgrade_roles ?? routing.no_downgrade_roles ?? []).includes(roleId);
  const requiresApproval = Boolean(dynamic.critical_requires_approval && downgrade && critical);
  const approved = Boolean(options.approved);
  const blocked = requiresApproval && !approved;
  return {
    ...base,
    schema: 'codeforge.model-route-decision/v1',
    primary: base.primary,
    selected,
    attempts: candidates.indexOf(selected) + 1,
    status: selected === base.primary ? 'healthy' : blocked ? 'needs_approval' : 'fallback',
    blocked,
    requires_approval: requiresApproval,
    approved,
    downgrade,
    critical_role: critical,
    fallback_reason:
      selected === base.primary
        ? null
        : `primary ${base.primary} unavailable (health threshold ${threshold}); selected ${selected}`,
    availability,
    dynamic: true,
  };
}

export function routeGraphDynamic(routing, graph, taskTier = 'standard', options = {}) {
  return Object.fromEntries(
    graph.nodes.map((node) => [
      node.id,
      routeRoleDynamic(routing, node.owner_role, taskTier, {
        ...options,
        ...(options.byRole?.[node.owner_role] ?? {}),
      }),
    ]),
  );
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const [, , roleId, tier = 'standard'] = process.argv;
  if (!roleId) {
    console.error('usage: node tools/model-router.mjs <role-id> [lite|standard|full]');
    process.exit(1);
  }
  const routing = loadRouting(new URL('../specs/model-routing.v1.json', import.meta.url));
  console.log(JSON.stringify(routeRole(routing, roleId, tier), null, 2));
}