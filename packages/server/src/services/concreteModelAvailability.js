import { modelProviders } from '../database.js';
import { MODEL_TIER_ALIASES } from '../db/ProviderRepository.js';
import { TIER_IDENTITY_ERROR_CODES } from './tierIdentity.js';
import { resolveUsableSystemDefault } from './defaultModelPolicy.js';

/**
 * The shared pair-availability rule (identical to tierIdentity's
 * `describePairProblem`, which this module re-states instead of importing:
 * vitest's module mocking binds that module's repository handle outside the
 * test mock scope, and an availability gate must read the SAME repo view as
 * its caller). Executability is decided by `enabled` alone — there is no
 * `unavailable` column on provider_models and no server writer for such a
 * flag; it exists only as a web display-layer marking.
 *
 * @param {string} providerId
 * @param {string} modelId
 * @returns {string|null} One of TIER_IDENTITY_ERROR_CODES, or null when valid.
 */
function describePairAvailabilityProblem(providerId, modelId) {
  const provider = modelProviders.getById(providerId);
  if (!provider) return TIER_IDENTITY_ERROR_CODES.PROVIDER_MISSING;
  if (provider.enabled === false) return TIER_IDENTITY_ERROR_CODES.PROVIDER_DISABLED;
  const model = provider.models?.find((entry) => entry.modelId === modelId);
  if (!model) return TIER_IDENTITY_ERROR_CODES.MODEL_MISSING;
  if (model.enabled === false) return TIER_IDENTITY_ERROR_CODES.MODEL_DISABLED;
  return null;
}

/**
 * Concrete (non-tier) provider/model availability at validation and final
 * dispatch (finding #3, FRD 7/9, AC3/AC9/AC14).
 *
 * Tier checks already have the strict rule (`tierIdentity.js`); this module
 * applies the same discipline to concrete pairs: resolve the REAL owner
 * first, then require an enabled provider with an enabled owned model.
 * Failures throw a typed `ConcreteModelError` with an actionable message —
 * never a silent reroute to another provider or SDK defaults, and never a
 * mutation of the stored session configuration (it is preserved for repair).
 */

export const CONCRETE_MODEL_ERROR_CODES = Object.freeze({
  ...TIER_IDENTITY_ERROR_CODES,
  PROVIDER_MISMATCH: 'provider_mismatch',
});

export class ConcreteModelError extends Error {
  constructor({ code, providerId, modelId, detail }) {
    super(detail || `Concrete model ${providerId ?? '(no provider)'}/${modelId} is not usable (${code})`);
    this.name = 'ConcreteModelError';
    this.code = code;
    this.providerId = providerId ?? null;
    this.modelId = modelId ?? null;
  }
}

/**
 * Resolve the provider that actually owns a concrete model id, plus the
 * availability `problem` for the pair (null when fully usable).
 *
 * - An explicit hint must exist AND own the model — otherwise
 *   `provider_mismatch`. A wrong hint never falls back to another owner.
 * - SDK aliases (`sonnet`/`opus`/`haiku`) resolve to `anthropic-default`;
 *   the SDK owns alias→model mapping, so only the provider's enablement is
 *   checked.
 * - Unhinted registered models resolve through `getProviderByModelId`
 *   (kept lookup-unfiltered on purpose — consumers here gate on
 *   availability; the repository stays a metadata source for disabled
 *   providers).
 *
 * @param {string|null|undefined} modelId
 * @param {string|null|undefined} [providerHint]
 * @returns {{ provider: Object|null, model: Object|null, problem: string|null }}
 */
export function resolveConcreteOwner(modelId, providerHint = null) {
  if (providerHint) return resolveHintedOwner(modelId, providerHint);
  const isAlias = typeof modelId === 'string' && MODEL_TIER_ALIASES.includes(modelId.toLowerCase());
  if (isAlias) return resolveAliasOwner();
  if (!modelId) {
    // Provider-only dispatch (model left to the adapter default): the hint
    // path above covered explicit providers; an unhinted null selection is
    // handled by the caller through the implicit-default policy.
    return { provider: null, model: null, problem: null };
  }
  return resolveDiscoveredOwner(modelId);
}

/** Availability of an unhinted SDK alias: the built-in Anthropic provider's enablement. */
function resolveAliasOwner() {
  const provider = modelProviders.getById('anthropic-default');
  if (!provider) {
    return { provider: null, model: null, problem: CONCRETE_MODEL_ERROR_CODES.PROVIDER_MISSING };
  }
  if (provider.enabled === false) {
    return { provider, model: null, problem: CONCRETE_MODEL_ERROR_CODES.PROVIDER_DISABLED };
  }
  return { provider, model: null, problem: null };
}

/** Availability of a hinted pair: ownership first, never a fallback owner. */
function resolveHintedOwner(modelId, providerHint) {
  const provider = modelProviders.getById(providerHint);
  if (!provider) {
    // A wrong hint never falls back to another owner.
    return { provider: null, model: null, problem: CONCRETE_MODEL_ERROR_CODES.PROVIDER_MISMATCH };
  }
  if (!modelId) {
    // Provider-only dispatch (the model is left to the adapter default):
    // availability is provider-level, no model ownership applies.
    return {
      provider,
      model: null,
      problem: provider.enabled === false ? CONCRETE_MODEL_ERROR_CODES.PROVIDER_DISABLED : null,
    };
  }
  const model = provider.models?.find((entry) => entry.modelId === modelId);
  if (model) return { provider, model, problem: describePairAvailabilityProblem(providerHint, modelId) };
  // SDK aliases are owned by the SDK itself, not by a catalog row: hinted at
  // the built-in Anthropic provider, only its enablement applies.
  const aliasAtBuiltInAnthropic = provider.isBuiltIn
    && (provider.kind || 'anthropic') === 'anthropic'
    && typeof modelId === 'string'
    && MODEL_TIER_ALIASES.includes(modelId.toLowerCase());
  if (aliasAtBuiltInAnthropic) {
    return {
      provider,
      model: null,
      problem: provider.enabled === false ? CONCRETE_MODEL_ERROR_CODES.PROVIDER_DISABLED : null,
    };
  }
  return { provider, model: null, problem: CONCRETE_MODEL_ERROR_CODES.PROVIDER_MISMATCH };
}

/** Availability of a discovered (unhinted, non-alias) concrete model. */
function resolveDiscoveredOwner(modelId) {
  const provider = modelProviders.getProviderByModelId(modelId);
  if (!provider) {
    // No owner row at all: keep the established null-provider convention —
    // the Claude SDK runs unregistered/legacy ids with its own defaults.
    // (Unregistered ids cannot enter through session creation; the API
    // validator rejects them. Only historical rows reach dispatch unowned.)
    // The availability gate fires when a model IS registered but its owner
    // or row is disabled — never on the SDK-default path.
    return { provider: null, model: null, problem: null };
  }
  const model = provider.models?.find((entry) => entry.modelId === modelId) ?? null;
  return { provider, model, problem: describePairAvailabilityProblem(provider.id, modelId) };
}

/**
 * The availability gate for a concrete pair about to be validated or
 * dispatched. Throws {@link ConcreteModelError} with an actionable message
 * when the pair is not dispatchable; returns the resolved provider when it
 * is.
 *
 * A fully implicit null selection (no model, no provider hint) routes
 * through the shared usable-system-default policy and fails without
 * dispatch when that policy yields nothing.
 *
 * @param {string|null|undefined} modelId
 * @param {string|null|undefined} [providerHint]
 * @returns {{ provider: Object|null, model: Object|null }} The usable pair.
 * @throws {ConcreteModelError}
 */
export function assertConcretePairUsable(modelId, providerHint = null) {
  if (!modelId && !providerHint) {
    if (!resolveUsableSystemDefault()) {
      throw new ConcreteModelError({
        code: CONCRETE_MODEL_ERROR_CODES.MODEL_MISSING,
        providerId: null,
        modelId: modelId ?? null,
        detail: 'No enabled provider has a selectable model — enable a provider or run model discovery in Provider settings',
      });
    }
    // Something usable exists; the adapter keeps its own default-model
    // semantics for a null selection (Anthropic SDK convention).
    return { provider: null, model: null };
  }

  const { provider, model, problem } = resolveConcreteOwner(modelId, providerHint);
  if (problem) {
    throw new ConcreteModelError({
      code: problem,
      providerId: provider?.id ?? (providerHint || null),
      modelId: modelId ?? null,
      detail: concreteProblemMessage(problem, modelId, provider?.id ?? providerHint ?? null),
    });
  }
  return { provider, model };
}

/**
 * Human-readable, actionable failure for a concrete-pair problem. Names the
 * provider and the model; never includes env values or credentials.
 * @param {string} code
 * @param {string|null} modelId
 * @param {string|null} providerId
 * @returns {string}
 */
export function concreteProblemMessage(code, modelId, providerId) {
  const model = modelId ?? '(no model)';
  const provider = providerId ?? '(no provider)';
  switch (code) {
    case CONCRETE_MODEL_ERROR_CODES.PROVIDER_DISABLED:
      return `Model "${model}" belongs to provider "${provider}", which is disabled — enable it or choose another model`;
    case CONCRETE_MODEL_ERROR_CODES.PROVIDER_MISMATCH:
      return `Provider "${provider}" does not own model "${model}" — choose the provider that owns it or clear the provider selection`;
    case CONCRETE_MODEL_ERROR_CODES.MODEL_DISABLED:
      return `Model "${model}" on provider "${provider}" is disabled — enable the model or choose another`;
    case CONCRETE_MODEL_ERROR_CODES.PROVIDER_MISSING:
      return `Provider "${provider}" for model "${model}" is unavailable or disabled — enable it in Provider settings or choose another model`;
    default:
      return `Model "${model}" is unavailable or is not owned by any enabled provider — enable a provider in Provider settings or choose another model`;
  }
}
