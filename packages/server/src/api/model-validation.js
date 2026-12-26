import { modelProviders } from '../database.js';
import { MODEL_TIER_ALIASES } from '../db/ProviderRepository.js';
import { isTierRef, parseTierRef } from '@circuschief/shared';
import { getTierMembersResolved } from '../services/tierResolutionService.js';
import { resolveConcreteOwner, concreteProblemMessage, CONCRETE_MODEL_ERROR_CODES } from '../services/concreteModelAvailability.js';

/**
 * Validate a requested model id against the live set of valid model ids
 * (the `provider_models` table unioned with the SDK tier aliases), OR a
 * Model Tier reference sentinel (`tier::<id>`).
 *
 * Mirrors how the resolver (`getProviderByModelId`) interprets ids: tier
 * aliases match case-insensitively, everything else must be an exact match
 * against a registered `provider_models` id. The provider `enabled` flag is
 * ignored (same as the resolver).
 *
 * A `tier::<id>` value is accepted only when it is well-formed (has a
 * non-empty id) AND currently resolves to at least one enabled tier member —
 * this is the write-time check called for by the Model Tiers remediation
 * plan (Work Item 1). An empty/malformed/unknown/emptied tier ref is
 * rejected with a 400-style error so a broken binding is never persisted.
 *
 * @param {*} value - The requested model id
 * @param {{ allowNull?: boolean, fieldName?: string }} [options]
 * @returns {{ error?: string, value?: * }}
 *   `{ value }` on success; `{ error }` (suitable for a 400) on failure.
 */
export function validateModelId(value, { allowNull = true, fieldName = 'model' } = {}) {
  // null / undefined → "clear" / "use default"
  if (value === null || value === undefined) {
    if (allowNull) return { value: value === undefined ? value : null };
    return { error: `${fieldName} is required` };
  }

  if (typeof value !== 'string') {
    return { error: `${fieldName} must be a string or null` };
  }

  // Empty string → treated as "not provided"; falls back to default.
  if (value === '') {
    return { value };
  }

  // Model Tier reference sentinel — validate separately from concrete model ids.
  if (isTierRef(value)) {
    const tierId = parseTierRef(value);
    if (!tierId) {
      return { error: `Invalid ${fieldName}: malformed tier reference "${value}"` };
    }
    const members = getTierMembersResolved(tierId);
    if (members.length === 0) {
      return {
        error: `Invalid ${fieldName}: tier "${tierId}" does not exist or has no enabled members`,
      };
    }
    return { value };
  }

  const validIds = modelProviders.getAllModelIds();

  // Tier aliases match case-insensitively (mirrors the resolver).
  if (MODEL_TIER_ALIASES.includes(value.toLowerCase())) {
    return { value };
  }

  // Everything else must be an exact match against a registered model id.
  if (validIds.includes(value)) {
    return { value };
  }

  return {
    error: `Invalid ${fieldName} id "${value}". Valid model ids are: ${validIds.join(', ')}`,
  };
}

/**
 * Validate a (model, providerId) pair together: runs {@link validateModelId}
 * on `model`, then — when `model` is a tier reference — normalizes/validates
 * the companion `providerId` field to `null` (Work Item 1). A tier binding
 * has no single owning provider; the concrete provider is determined per-run
 * by the active tier member, so a stray concrete `providerId` alongside a
 * tier ref would be stale/misleading and must be cleared.
 *
 * Concrete selections retain legacy null-provider readability, but any newly
 * supplied provider must be enabled and own an enabled, non-removed model.
 *
 * @param {*} model
 * @param {*} providerId
 * @param {{ allowNull?: boolean, fieldName?: string }} [options]
 * @returns {{ error?: string, model?: *, providerId?: * }}
 */
function isSdkAlias(value) {
  return typeof value === 'string' && MODEL_TIER_ALIASES.includes(value.toLowerCase());
}

/** Availability-check a concrete model against its REAL unhinted owner. */
function validateUnhintedConcreteModel(model) {
  if (model === null || model === undefined || model === '') return null;
  const { provider, problem } = resolveConcreteOwner(model, null);
  if (problem) return concreteProblemMessage(problem, model, provider?.id ?? null);
  return null;
}

/** An explicitly supplied provider: enabled, and (when a model is set) owning an enabled model. */
function validateExplicitProviderPair(model, providerId) {
  // Non-Zod PATCH/message paths pass raw body values here — a non-string
  // must be a 400, never a database binding (objects throw inside
  // better-sqlite3 and would surface as a 500).
  if (typeof providerId !== 'string') return 'providerId must be a string or null';
  const provider = modelProviders.getById(providerId);
  if (!provider) return `Invalid providerId "${providerId}"`;
  if (provider.enabled === false) {
    return concreteProblemMessage(CONCRETE_MODEL_ERROR_CODES.PROVIDER_DISABLED, model, providerId);
  }
  const owned = provider.models?.find((entry) => entry.modelId === model);
  // No `unavailable` check: there is no such column on provider_models and
  // no server writer for the flag (it is web display-layer only) — `enabled`
  // alone decides executability.
  return !owned || owned.enabled === false
    ? `Model "${model}" is unavailable or is not owned by provider "${providerId}"`
    : null;
}

function validateConcreteProvider(model, providerId) {
  if (isSdkAlias(model) && (providerId == null || providerId === 'anthropic-default')) {
    const owner = modelProviders.getById('anthropic-default');
    if (!owner || owner.enabled === false) return 'Provider "anthropic-default" is unavailable or disabled';
    return null;
  }
  if (providerId === null || providerId === undefined) {
    // Finding #3: an unhinted registered model is no longer accepted on
    // name alone — resolve its REAL owner and require a dispatchable pair
    // (enabled provider owning an enabled model). The error names the
    // provider so the fix is actionable.
    return validateUnhintedConcreteModel(model);
  }
  return validateExplicitProviderPair(model, providerId);
}

export function validateModelAndProvider(model, providerId, options = {}) {
  const modelResult = validateModelId(model, options);
  if (modelResult.error) return { error: modelResult.error };

  if (isTierRef(modelResult.value)) {
    if (providerId !== null && providerId !== undefined) {
      return { error: 'providerId must be null when model is a tier reference' };
    }
    return { model: modelResult.value, providerId: null };
  }

  // Empty/null selections clear the pair. Undefined remains undefined so
  // PATCH callers can distinguish omitted from explicit clear.
  if (modelResult.value === null || modelResult.value === '') {
    return { model: modelResult.value, providerId: null };
  }

  const providerError = validateConcreteProvider(modelResult.value, providerId);
  if (providerError) return { error: providerError };

  return { model: modelResult.value, providerId: providerId ?? null };
}

/**
 * Validate a defaulted model paired with a provider. A defaulted model was
 * never chosen against the provider, so a default-cascade provider hint is
 * carried — but the RESOLVED pair (finding #3) must still be dispatchable:
 * an inherited concrete default is availability-checked on its real owner
 * even when `providerExplicit` is false, a present-but-mismatched inherited
 * hint is an actionable error (never a silent reroute), and an explicitly
 * supplied provider must be enabled and own an enabled model — existence
 * alone is not enough. Tier refs clear the provider as before.
 *
 * @param {*} model - Defaulted model id (may be null when no default exists)
 * @param {*} providerId - Provider id from the explicit/default cascade
 * @param {{ providerExplicit?: boolean }} [options]
 * @returns {{ error?: string, model?: *, providerId?: * }}
 */
/** Availability-check an inherited concrete default against its resolved owner. */
function validateInheritedConcreteDefault(model, providerId) {
  if (typeof model !== 'string' || model === '') return null;
  const { provider, problem } = resolveConcreteOwner(model, providerId ?? null);
  if (problem) return concreteProblemMessage(problem, model, provider?.id ?? providerId ?? null);
  return null;
}

/** An explicitly supplied provider on the default cascade: dispatchable, not merely existing. */
function validateExplicitDefaultProvider(model, providerId) {
  if (typeof providerId !== 'string') return { error: 'providerId must be a string or null' };
  const provider = modelProviders.getById(providerId);
  if (!provider) return { error: `Invalid providerId "${providerId}"` };
  // An explicit provider must be dispatchable, not merely exist (finding #3).
  if (provider.enabled === false) {
    return { error: concreteProblemMessage(CONCRETE_MODEL_ERROR_CODES.PROVIDER_DISABLED, model, providerId) };
  }
  if (typeof model === 'string' && model !== '') {
    const owned = provider.models?.find((entry) => entry.modelId === model);
    if (!owned) {
      return { error: concreteProblemMessage(CONCRETE_MODEL_ERROR_CODES.PROVIDER_MISMATCH, model, providerId) };
    }
    if (owned.enabled === false) {
      return { error: concreteProblemMessage(CONCRETE_MODEL_ERROR_CODES.MODEL_DISABLED, model, providerId) };
    }
  }
  return { model, providerId };
}

export function validateDefaultModelAndProvider(model, providerId, options = {}) {
  const { providerExplicit = false } = options;
  const modelResult = validateModelId(model);
  if (modelResult.error) return { error: modelResult.error };

  if (isTierRef(modelResult.value)) {
    return { model: modelResult.value, providerId: null };
  }

  if (isSdkAlias(modelResult.value)) {
    const providerError = validateConcreteProvider(modelResult.value, providerId);
    if (providerError) return { error: providerError };
  }
  if (!providerExplicit) {
    // An inherited concrete default resolves to its real owner: require an
    // enabled provider with an enabled owned model even without an explicit
    // provider hint (finding #3). An empty/null model stays provider-only.
    const error = validateInheritedConcreteDefault(modelResult.value, providerId);
    if (error) return { error };
    return { model: modelResult.value, providerId: providerId ?? null };
  }
  if (providerId === null || providerId === undefined) {
    const error = validateInheritedConcreteDefault(modelResult.value, null);
    if (error) return { error };
    return { model: modelResult.value, providerId: null };
  }
  return validateExplicitDefaultProvider(modelResult.value, providerId);
}

/**
 * Validate a Model Tier's member list at write time (create/update) — Work
 * Item 3. A member is valid when its provider exists AND owns a
 * executable `provider_models` row for that `modelId`, mirroring
 * `getTierMembersResolved`'s runtime eligibility filter. Existing members
 * that later become unavailable may be retained during a full-list update:
 * this lets a settings client preserve configuration while an operator has a
 * provider or model disabled, without allowing new unusable members.
 *
 * The member list is validated atomically: the first invalid pair fails the
 * whole request, so a tier is never partially persisted with a mix of valid
 * and invalid members.
 *
 * @param {Array<{providerId: string, modelId: string}>} members
 * @param {{ existingMembers?: Array<{providerId: string, modelId: string}> }} [options]
 * @returns {{ error?: string, value?: Array }}
 */
function validateTierMemberAvailability(member) {
    const provider = modelProviders.getById(member.providerId);
    if (!provider) return `Invalid tier member: unknown provider "${member.providerId}"`;
    if (provider.enabled === false) return `Invalid tier member: provider "${member.providerId}" is disabled`;
    const model = provider.models?.find((entry) => entry.modelId === member.modelId);
    if (!model) return `Invalid tier member: model "${member.modelId}" is unavailable or is not owned by provider "${member.providerId}"`;
    if (model.enabled === false) return `Invalid tier member: model "${member.modelId}" on provider "${member.providerId}" is disabled`;
    // No `unavailable` check: there is no such column on provider_models and
    // no server writer for the flag (it is web display-layer only).
    return null;
}

/**
 * Map a tier write failure to an HTTP response. Repository boundary
 * validation throws 400-coded errors (`statusCode`); anything else keeps the
 * existing mapping (409 for duplicate names, 500 otherwise) so callers never
 * see a raw SQLite constraint error as a 500.
 *
 * @param {Error} error
 * @returns {{ status: number, message: string }}
 */
export function resolveTierWriteError(error) {
  if (error?.statusCode) return { status: error.statusCode, message: error.message };
  if (error?.message?.includes('UNIQUE constraint failed')) {
    // SQLite names the table/columns in the message: only a model_tiers.name
    // violation is a name conflict. model_tier_members carries its own
    // UNIQUE(tier_id, provider_id, model_id) and UNIQUE(tier_id, position),
    // so those failures are concurrent member-add/reorder races, not
    // duplicate tier names.
    if (error.message.includes('model_tiers.name')) {
      return { status: 409, message: 'A tier with that name already exists' };
    }
    return { status: 500, message: 'Failed to update tier members due to a conflicting change; please retry' };
  }
  return { status: 500, message: error?.message };
}

export function validateTierMembers(members, { existingMembers = [] } = {}) {
  if (!Array.isArray(members)) return { error: 'members must be an array' };
  const pairs = new Set();
  for (const [index, member] of members.entries()) {
    const pair = `${member.providerId}\u0000${member.modelId}`;
    if (pairs.has(pair)) return { error: 'Duplicate tier member provider/model pair' };
    pairs.add(pair);
    if (!Number.isInteger(member.position) || member.position < 0 || member.position !== index) {
      return { error: 'Tier member positions must be contiguous starting at 0 and match array order' };
    }
    const availabilityError = validateTierMemberAvailability(member);
    const alreadyConfigured = existingMembers.some(
      (existing) => existing.providerId === member.providerId && existing.modelId === member.modelId
    );
    if (availabilityError && !alreadyConfigured) return { error: availabilityError };
  }

  return { value: members };
}
