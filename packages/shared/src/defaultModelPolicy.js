/**
 * The single implicit-default policy shared by the workspace-creation
 * selector, the new-session form, and server-side session creation (FRD 8,
 * AC11–AC14). One deterministic answer to "which model/provider should a
 * fresh, unconfigured selection use", or an explicit `null` meaning "leave
 * the selection empty and show guidance".
 *
 * Input is the plain provider shape both runtimes already share:
 * `{ id, name, kind, isBuiltIn, enabled, models: [{ modelId, tier, enabled,
 * sortOrder, removedAt, unavailable? }] }`. Server rows lack `unavailable`;
 * web rows may carry it. The policy only ever reads — explicit project or
 * system defaults flow through their own cascade and are never this
 * function's concern.
 */

export const IMPLICIT_DEFAULT_PROVIDER_ORDER = Object.freeze(['anthropic', 'openai', 'meta', 'xai']);

function providerKind(provider) {
  // Legacy rows with no `kind` count as anthropic (same rule as
  // agentTypeForProvider / the selector's grouping).
  return provider?.kind || 'anthropic';
}

function isDisabled(entity) {
  return entity?.enabled === false || entity?.enabled === 0;
}

/** A selectable model: enabled, not removed, not marked unavailable, not a tier ref. */
export function isSelectableImplicitModel(model) {
  if (!model || typeof model.modelId !== 'string') return false;
  if (isDisabled(model)) return false;
  if (model.removedAt != null) return false;
  if (model.unavailable === true) return false;
  if (model.modelId.startsWith('tier::')) return false;
  return true;
}

function hasSelectableModel(provider) {
  return (provider?.models || []).some(isSelectableImplicitModel);
}

/** Same-kind tie-break: built-in first, then name, then id. */
function compareProviders(a, b) {
  const aBuiltIn = a.isBuiltIn === true ? 0 : 1;
  const bBuiltIn = b.isBuiltIn === true ? 0 : 1;
  if (aBuiltIn !== bBuiltIn) return aBuiltIn - bBuiltIn;
  const byName = String(a.name || '').localeCompare(String(b.name || ''));
  if (byName !== 0) return byName;
  return String(a.id || '').localeCompare(String(b.id || ''));
}

function compareModels(a, b) {
  const aOrder = a.sortOrder ?? null;
  const bOrder = b.sortOrder ?? null;
  // Lowest sortOrder wins; null sorts last.
  if (aOrder === null && bOrder !== null) return 1;
  if (bOrder === null && aOrder !== null) return -1;
  if (aOrder !== null && bOrder !== null && aOrder !== bOrder) return aOrder - bOrder;
  return String(a.modelId).localeCompare(String(b.modelId));
}

/**
 * The provider's established default, when selectable: the sonnet-tier model
 * on anthropic-kind providers; elsewhere the deterministic lowest-sortOrder
 * enabled model.
 */
function pickModel(provider) {
  const selectable = (provider.models || []).filter(isSelectableImplicitModel);
  if (providerKind(provider) === 'anthropic') {
    const sonnet = selectable.find((model) => model.tier === 'sonnet');
    if (sonnet) return sonnet.modelId;
  }
  return [...selectable].sort(compareModels)[0].modelId;
}

/**
 * Resolve the implicit default pair, or null when nothing qualifies.
 *
 * Provider order is anthropic → openai → meta → xai (FRD 8). Providers that
 * are disabled — or enabled with no selectable model, including a detected
 * xAI with an empty catalog (AC12, FRD 7) — are skipped. Duplicate model ids
 * across providers resolve to the first qualifying provider in that order.
 * The result is independent of input order (AC12 determinism).
 *
 * @param {Array<Object>} [providers]
 * @returns {{ modelId: string, providerId: string } | null}
 */
export function resolveImplicitDefault(providers = []) {
  for (const kind of IMPLICIT_DEFAULT_PROVIDER_ORDER) {
    const candidates = (providers || [])
      .filter((provider) => providerKind(provider) === kind && !isDisabled(provider) && hasSelectableModel(provider))
      .sort(compareProviders);
    if (candidates.length === 0) continue;
    const provider = candidates[0];
    return { modelId: pickModel(provider), providerId: provider.id };
  }
  return null;
}
