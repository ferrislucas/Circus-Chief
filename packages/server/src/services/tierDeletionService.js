import { databaseManager } from '../db/DatabaseManager.js';
import { buildTierRef } from '@circuschief/shared';
import {
  degradeReferencesToEmptiedTiersIn,
  degradeTierReferences,
  getActiveFallbackMember,
  repairStaleSnapshots,
} from './tierReferenceDegradation.js';

export { repairStaleSnapshots };

/**
 * Repair every persisted consumer of any tier that no longer resolves to an
 * executable member (a tier "emptied" by provider deletion, model removal, or
 * a member-model rename), plus any consumer still pointing at a tier that does
 * not exist at all. The tier rows themselves are KEPT (PRD §7 S7 / §8 E2: an
 * emptied tier stops appearing in selectors until repopulated) — only the
 * dangling references are cleared, so new/automated session creation and the
 * other consumers fall back to their default model instead of failing tier
 * validation.
 *
 * Runs atomically. Idempotent: already-repaired (or never-referenced) tiers
 * are untouched. Designed to be called in the same transaction as the
 * mutation that emptied the tier — better-sqlite3 nests transactions via
 * savepoints, so embedding this in an outer transaction keeps the whole
 * removal + repair atomic.
 *
 * @returns {Array<{
 *   tierId: string,
 *   degradedFrom: string,
 *   affectedSessions: Array<{ id: string, projectId: string }>,
 *   affectedTemplateIds: string[],
 *   projectDefaultProjectIds: string[],
 *   laneProjectIds: string[],
 *   summarySettingsChanged: boolean,
 * }>} One change set per tier whose references were degraded, for post-commit
 *   client notification.
 */
export function degradeReferencesToEmptiedTiers() {
  return databaseManager.transaction(() => degradeReferencesToEmptiedTiersIn(databaseManager.get()));
}

/**
 * Delete a tier and atomically degrade every forward-looking persisted tier
 * reference. No reader can observe the tier gone while any configuration
 * still points to its sentinel.
 *
 * When an active member exists, forward-looking references become that
 * concrete member (and the paired provider field is persisted where the
 * schema has one). Existing sessions instead keep their own last-resolved
 * concrete member when they have one. When neither a per-session snapshot nor
 * an active member exists, the selection is cleared, which is the product's
 * existing "use the configured/default model" behavior for each surface.
 *
 * @param {string} tierId
 * @returns {{
 *   fallback: { providerId: string, modelId: string } | null,
 *   degradation: {
 *     degradedFrom: string,
 *     affectedSessions: Array<{ id: string, projectId: string }>,
 *     affectedTemplateIds: string[],
 *     projectDefaultProjectIds: string[],
 *     laneProjectIds: string[],
 *     summarySettingsChanged: boolean,
 *   },
 * } | null} null when the tier was already absent. `degradation` is the
 *   structured change set for post-commit client notification.
 */
export function deleteTierAndDegradeReferences(tierId) {
  return databaseManager.transaction(() => {
    const db = databaseManager.get();
    const tier = db.prepare('SELECT id FROM model_tiers WHERE id = ?').get(tierId);
    if (!tier) return null;

    const tierRef = buildTierRef(tierId);
    const fallback = getActiveFallbackMember(db, tierId);
    const degradation = degradeTierReferences(db, tierRef, fallback, Date.now());
    db.prepare('DELETE FROM model_tiers WHERE id = ?').run(tierId);

    return {
      fallback: fallback
        ? { providerId: fallback.providerId, modelId: fallback.modelId }
        : null,
      degradation,
    };
  });
}
