import { resolveImplicitDefault, isTierRef } from '@circuschief/shared';

/**
 * The single shared "is this tier a submittable selection" predicate. The
 * selector's visible set (`tiersWithMembers`) and the save-path guard
 * (`describeSelectionProblem` via `useSelectionGuard`) both judge tier refs
 * through this function, so the two cannot drift apart again: a tier is
 * selectable when it exists AND has ≥1 usable (`available`) member, honoring
 * the picker's provider-kind restriction.
 *
 * `providers` is a plain array of `{ id, kind }` (an id absent from the live
 * catalog fails a kind filter closed; a known provider with a legacy missing
 * `kind` still groups as anthropic, matching ModelSelector);
 * `allowedProviderKinds` is null for unrestricted pickers.
 */
export function isTierSelectable(tier, { providers = [], allowedProviderKinds = null } = {}) {
  const usable = (tier?.members || []).filter((member) => member.available === true);
  if (usable.length === 0) return false;
  if (!allowedProviderKinds) return true;
  // A tier is selectable when ANY member fits the restricted picker — every()
  // would hide mixed-kind tiers whose other members belong elsewhere.
  return usable.some((member) => {
    const provider = providers.find((entry) => entry?.id === member.providerId);
    // Unknown provider id → fail closed (the server-computed `available`
    // flag already encodes existence; an id absent from the live catalog
    // cannot prove a kind fit). A known provider with a legacy missing
    // `kind` field still groups as anthropic, matching ModelSelector.
    if (!provider) return false;
    return allowedProviderKinds.includes(provider.kind || 'anthropic');
  });
}

export function tierSupportsProviderKinds(tier, providersStore, allowedProviderKinds) {
  return isTierSelectable(tier, {
    providers: providersStore.providers || [],
    allowedProviderKinds,
  });
}

/**
 * The single shared "(model, providerId) → normalized pair" helper. A tier
 * reference never carries a concrete provider hint — the active member (and
 * its provider) resolves at run time — so any stored or incoming pair whose
 * model is a tier ref normalizes to `providerId: null`. Every surface that
 * persists or initializes a pair (selectors, defaults application, save
 * payloads, session init) funnels through this function instead of
 * re-implementing the rule.
 */
export function normalizeModelProviderPair(model, providerId) {
  if (typeof model === 'string' && model.startsWith('tier::')) {
    return { model, providerId: null };
  }
  return { model, providerId: providerId ?? null };
}

/**
 * Mirror of ModelSelector's `agentTypeFor` mapping: the kind → agent label
 * mapping shared by the selector and default-resolution callers.
 */
export function agentTypeForProvider(provider) {
  if (provider?.kind === 'openai') return 'codex';
  if (provider?.kind === 'meta') return 'muse';
  if (provider?.kind === 'xai') return 'grok-build';
  return 'claude-code';
}

/** The human label for a provider's agent kind (optgroup headers, chips). */
export function agentLabelForProvider(provider) {
  const type = agentTypeForProvider(provider);
  if (type === 'codex') return 'Codex';
  if (type === 'muse') return 'Muse';
  if (type === 'grok-build') return 'Grok Build';
  return 'Claude Code';
}

/**
 * The single "does this provider expose a submittable concrete model"
 * predicate (ModelSelector's setup-help guidance): enabled, not marked
 * unavailable (web display-layer only), and not a serialized tier binding.
 * @param {Object} provider
 * @returns {boolean}
 */
export function providerHasSelectableModels(provider) {
  return (provider.models || []).some(
    (model) => model.enabled !== false && model.unavailable !== true && !model.modelId?.startsWith('tier::')
  );
}

/**
 * The implicit default as an atomic (modelId, providerId) pair, delegated to
 * the shared policy in @circuschief/shared so the selector, the new-session
 * form, and server-side session creation resolve the SAME usable choice
 * (FRD 8: Anthropic → OpenAI → Meta → xAI, skipping disabled providers and
 * providers without selectable models — including detected xAI with an
 * empty catalog). Returns null when nothing qualifies.
 * @param {Array<Object>} [providers]
 * @returns {{ modelId: string, providerId: string } | null}
 */
export function resolveDefaultModelPair(providers = []) {
  return resolveImplicitDefault(providers);
}

/**
 * Convenience wrapper: just the default model id, or null.
 * @param {Array<Object>} [providers]
 * @returns {string|null}
 */
export function resolveDefaultModelId(providers = []) {
  return resolveImplicitDefault(providers)?.modelId ?? null;
}

export function tierDisplayName(modelValue, tiersStore) {
  const tierId = modelValue.slice('tier::'.length);
  return tiersStore.getById(tierId)?.name || tierId;
}

export function tierIsStale(modelValue, tiersStore, visibleTiers) {
  // `loaded` is false only for the real store's initial/failure state. Treat
  // lightweight callers that predate the flag as ready, preserving the helper
  // contract for callers that provide an explicit tier list.
  if (tiersStore.loaded === false) return false;
  const tierId = modelValue.slice('tier::'.length);
  return !visibleTiers.some((tier) => tier.id === tierId);
}

export function tierDisplayTitle(modelValue, tiersStore, stale) {
  const tierId = modelValue.slice('tier::'.length);
  const tier = tiersStore.getById(tierId);
  if (!tier) {
    return stale
      ? `Model tier "${tierId}" is no longer available — choose a replacement to update it.`
      : `Tier: ${tierId}`;
  }
  const memberCount = tier.members?.length ?? 0;
  return `Model tier "${tier.name}" — ${memberCount} member${memberCount !== 1 ? 's' : ''}`;
}

/**
 * Hide a custom provider's models that already appear on a built-in provider
 * (duplicate-model-id dedup for built-in optgroups).
 * @param {Object} provider
 * @param {Set<string>} customModelIds
 * @returns {Object}
 */
export function withCustomModelsHidden(provider, customModelIds) {
  return {
    ...provider,
    models: (provider.models || []).filter((model) => !customModelIds.has(model.modelId)),
  };
}

/**
 * Disabled choices stay valid for historical sessions, but are hidden from
 * new selections. Explicit preservation either keeps a session usable or
 * renders a configuration form's stored choice as read-only.
 * @param {Object} provider
 * @param {Set<string>} keepModelIds
 * @param {boolean} [markPreservedUnavailable]
 * @returns {Object}
 */
export function withDisabledModelsHidden(provider, keepModelIds, markPreservedUnavailable = false) {
  return {
    ...provider,
    models: (provider.models || [])
      // Defense in depth for an old/corrupt provider catalog: this value is a
      // serialized tier binding, never a selectable concrete model id.
      .filter((model) => !isTierRef(model.modelId))
      .filter((model) => model.enabled !== false || keepModelIds.has(model.modelId))
      .map((model) => (
        markPreservedUnavailable && model.enabled === false && keepModelIds.has(model.modelId)
          ? { ...model, unavailable: true }
          : model
      )),
  };
}
