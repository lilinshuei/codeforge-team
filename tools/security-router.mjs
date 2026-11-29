import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeRoleDynamic } from './model-router.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_POLICY = path.join(ROOT, 'specs', 'm4', 'orchestration-v4-policy.json');

function loadPolicy(file) {
  return JSON.parse(fs.readFileSync(file ?? DEFAULT_POLICY, 'utf8'));
}

function maxSensitivity(files, policy) {
  const rank = policy.security_routing.sensitivity_rank;
  return (files ?? []).reduce((highest, file) => {
    const current = file.sensitivity ?? file.classification ?? 'internal';
    return (rank[current] ?? 0) > (rank[highest] ?? 0) ? current : highest;
  }, 'public');
}

export function routeSecure(routing, roleId, taskTier = 'standard', options = {}) {
  const policy = options.policy ?? loadPolicy(options.policyFile);
  const base = routeRoleDynamic(routing, roleId, taskTier, options);
  const sensitivity = maxSensitivity(options.files, policy);
  const provider = options.provider ?? 'vetted';
  const allowedProviders = policy.security_routing.provider_policy[sensitivity] ?? ['first-party'];
  const providerAllowed = allowedProviders.includes('any') || allowedProviders.includes(provider);
  const prices = options.prices?.[provider] ?? { input_per_million: 0, output_per_million: 0, rebuild_per_million: 0 };
  const inputTokens = options.inputTokens ?? policy.security_routing.cost_model.default_input_tokens;
  const outputTokens = options.outputTokens ?? policy.security_routing.cost_model.default_output_tokens;
  const rebuildTokens = policy.security_routing.cost_model.include_context_rebuild ? (options.rebuildTokens ?? inputTokens) : 0;
  const estimatedCost = Number(((inputTokens * prices.input_per_million + outputTokens * prices.output_per_million + rebuildTokens * prices.rebuild_per_million) / 1_000_000).toFixed(6));
  return {
    ...base,
    schema: 'codeforge.secure-route-decision/v1',
    sensitivity,
    provider,
    allowed_providers: allowedProviders,
    provider_allowed: providerAllowed,
    blocked: base.blocked || !providerAllowed,
    status: !providerAllowed ? 'blocked-sensitive-route' : base.status,
    reason: !providerAllowed ? `provider ${provider} is not eligible for ${sensitivity} files` : base.fallback_reason,
    cost_estimate: {
      currency: 'USD',
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      rebuild_tokens: rebuildTokens,
      estimated_cost_usd: estimatedCost,
      source: options.prices ? 'operator-supplied-price-card' : 'unpriced-local-estimate'
    }
  };
}
