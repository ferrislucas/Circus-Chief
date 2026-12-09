import { isTierRef } from '@circuschief/shared';

/**
 * Read the previous EXECUTED concrete (providerId, modelId) pair for resume
 * and context decisions. Prefers the durable last-executed identity (written
 * at every dispatch), which survives a provider-only PATCH that rewrites the
 * current binding; falls back to the tier snapshot, then to a concrete
 * binding. Returns null when no previous identity exists at all.
 *
 * @param {Object} session - Current session row.
 * @returns {{ model: string|null, providerId: string|null }|null}
 */
export function resolvePreviousExecutedPair(session) {
  if (session.lastExecutedModel || session.lastExecutedProviderId) {
    return {
      model: session.lastExecutedModel ?? null,
      providerId: session.lastExecutedProviderId ?? null,
    };
  }
  if (isTierRef(session.model)) {
    if (session.resolvedModel) {
      return { model: session.resolvedModel, providerId: session.resolvedProviderId ?? null };
    }
    return null;
  }
  if (!session.model) return null;
  return { model: session.model, providerId: session.providerId ?? null };
}

/**
 * Build the durable last-executed identity update for a dispatch about to
 * run, or `{}` when the stored identity already matches (so pure echo turns
 * perform no extra write). Never clears stored evidence: a null candidate
 * model writes nothing.
 *
 * @param {Object} session - Current session row.
 * @param {string|null} model - Dispatched concrete model.
 * @param {string|null} providerId - Dispatched concrete provider.
 * @returns {Object}
 */
export function buildLastExecutedUpdate(session, model, providerId) {
  if (!model) return {};
  if ((session.lastExecutedModel ?? null) !== model
    || (session.lastExecutedProviderId ?? null) !== (providerId ?? null)) {
    return { lastExecutedModel: model, lastExecutedProviderId: providerId ?? null };
  }
  return {};
}

