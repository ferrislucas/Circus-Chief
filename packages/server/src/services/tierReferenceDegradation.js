import { buildTierRef, isTierRef, parseTierRef } from '@circuschief/shared';

const SUMMARY_SETTINGS_KEY = 'summary_settings';

// A historical session snapshot stays runnable when its exact model row is
// retained (including a soft-removed row), but not after the model is renamed
// or the provider is deleted. This matches getHistoricalModel's lookup shape.
const ADDRESSABLE_SESSION_SNAPSHOT_PREDICATE = `
  resolved_model IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM provider_models pm
    WHERE pm.provider_id = sessions.resolved_provider_id
      AND pm.model_id = sessions.resolved_model
  )`;

/**
 * Return the first member that remains executable at deletion time. This is
 * deliberately cooldown-blind: a cooldown is a transient retry hint, whereas
 * deleting a tier must leave durable configuration pointing at a real model.
 */
export function getActiveFallbackMember(db, tierId) {
  return db.prepare(
    `SELECT m.provider_id AS providerId, m.model_id AS modelId, p.kind AS providerKind
     FROM model_tier_members m
     JOIN providers p ON p.id = m.provider_id
     JOIN provider_models pm
       ON pm.provider_id = m.provider_id
      AND pm.model_id = m.model_id
      AND pm.removed_at IS NULL
     WHERE m.tier_id = ?
       AND p.enabled = 1
       AND pm.enabled = 1
     ORDER BY m.position ASC, m.created_at ASC
     LIMIT 1`
  ).get(tierId) || null;
}

/**
 * Existential form of the executable-member predicate (same eligibility rules
 * as {@link getActiveFallbackMember} and `getTierMembersResolved`): the
 * provider exists and is enabled, and it owns a registered, enabled,
 * non-removed model row for the member.
 */
export function hasExecutableMember(db, tierId) {
  return Boolean(db.prepare(
    `SELECT 1
     FROM model_tier_members m
     JOIN providers p ON p.id = m.provider_id
     JOIN provider_models pm
       ON pm.provider_id = m.provider_id
      AND pm.model_id = m.model_id
      AND pm.removed_at IS NULL
     WHERE m.tier_id = ?
       AND p.enabled = 1
       AND pm.enabled = 1
     LIMIT 1`
  ).get(tierId));
}

function rewriteSummarySettings(db, tierRef, fallback, now) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SUMMARY_SETTINGS_KEY);
  if (!row) return false;

  let parsed;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    // A malformed value cannot reliably contain a usable tier reference; keep
    // the repository's normal safe-default read behavior intact.
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.summaryModel !== tierRef) return false;

  // Summary dispatch supports every executable provider kind that can appear
  // in a tier, so any active member is a routable fallback. Only clear when
  // the tier has no active member at all.
  parsed.summaryModel = fallback ? fallback.modelId : '';
  parsed.summaryProviderId = fallback ? fallback.providerId : null;
  db.prepare('UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ?')
    .run(JSON.stringify(parsed), now, SUMMARY_SETTINGS_KEY);
  return true;
}

/**
 * Atomically rewrite every forward-looking persisted tier reference from
 * `tierRef` to `fallback` (a concrete member), or clear them when `fallback`
 * is null — the product's existing "use the configured/default model"
 * behavior for each surface. Callers must run this inside a transaction so no
 * reader can observe the tier gone while any configuration still points at
 * its sentinel.
 *
 * Existing sessions keep their own last-resolved concrete member only when
 * that exact provider/model pair remains addressable. This deliberately
 * includes soft-removed model rows for historical continuity, but excludes a
 * renamed/nonexistent model even when its former provider still exists.
 *
 * Returns a structured change set describing every client-visible mutation so
 * callers can publish canonical post-degradation state to connected clients
 * AFTER the transaction commits. The service itself stays transport-free.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} tierRef
 * @param {{ providerId: string, modelId: string } | null} fallback
 * @param {number} now
 * @returns {{
 *   degradedFrom: string,
 *   affectedSessions: Array<{ id: string, projectId: string }>,
 *   affectedTemplateIds: string[],
 *   projectDefaultProjectIds: string[],
 *   laneProjectIds: string[],
 *   summarySettingsChanged: boolean,
 * }}
 */
export function degradeTierReferences(db, tierRef, fallback, now) {
  const fallbackModel = fallback?.modelId ?? null;
  const fallbackProviderId = fallback?.providerId ?? null;

  // Collect the rows that are about to change (same transaction, so this is
  // race-free) BEFORE the blanket UPDATEs — the rows are the change set.
  const affectedSessions = dedupeSessionsById([
    ...db.prepare('SELECT id, project_id AS projectId FROM sessions WHERE model = ?').all(tierRef),
    ...db.prepare('SELECT id, project_id AS projectId FROM sessions WHERE pending_model = ?').all(tierRef),
  ]);
  const affectedTemplateIds = db.prepare(
    'SELECT id FROM session_templates WHERE model = ?'
  ).all(tierRef).map((row) => row.id);
  const projectDefaultProjectIds = db.prepare(
    'SELECT project_id AS projectId FROM project_session_defaults WHERE model = ?'
  ).all(tierRef).map((row) => row.projectId);
  const laneProjectIds = db.prepare(
    `SELECT DISTINCT b.project_id AS projectId
     FROM kanban_lanes l
     JOIN kanban_boards b ON b.id = l.board_id
     WHERE l.on_enter_model = ?`
  ).all(tierRef).map((row) => row.projectId);

  db.prepare(
    `UPDATE session_templates
     SET model = ?, provider_id = ?, updated_at = ?
     WHERE model = ?`
  ).run(fallbackModel, fallbackProviderId, now, tierRef);

  db.prepare(
    `UPDATE kanban_lanes
     SET on_enter_model = ?, on_enter_provider_id = ?, updated_at = ?
     WHERE on_enter_model = ?`
  ).run(fallbackModel, fallbackProviderId, now, tierRef);

  db.prepare(
    `UPDATE project_session_defaults
     SET model = ?, provider_id = ?, updated_at = ?
     WHERE model = ?`
  ).run(fallbackModel, fallbackProviderId, now, tierRef);

  // Current and pending selections are deliberately independent pairs.
  // In particular, a pending-only tier ref must never overwrite the current
  // provider or its resolved snapshot.
  // A session may have failed over beyond the tier's first active member.
  // Pin it to its own last-resolved concrete model so losing the tier does
  // not silently move an established conversation back to another provider —
  // but only while that exact member remains addressable (see docstring).
  // SQLite evaluates every RHS against the pre-update row, so the snapshot
  // can be consumed and then cleared atomically as the tier ref becomes a
  // concrete binding.
  db.prepare(
    `UPDATE sessions
     SET model = CASE
           WHEN ${ADDRESSABLE_SESSION_SNAPSHOT_PREDICATE}
           THEN resolved_model
           ELSE ?
         END,
         provider_id = CASE
           WHEN ${ADDRESSABLE_SESSION_SNAPSHOT_PREDICATE}
           THEN resolved_provider_id
           ELSE ?
         END,
         resolved_model = NULL,
         resolved_provider_id = NULL,
         updated_at = ?
     WHERE model = ?`
  ).run(fallbackModel, fallbackProviderId, now, tierRef);

  db.prepare(
    `UPDATE sessions
     SET pending_model = ?, pending_provider_id = ?, updated_at = ?
     WHERE pending_model = ?`
  ).run(fallbackModel, fallbackProviderId, now, tierRef);

  const summarySettingsChanged = rewriteSummarySettings(db, tierRef, fallback, now);

  return {
    degradedFrom: tierRef,
    affectedSessions,
    affectedTemplateIds,
    projectDefaultProjectIds,
    laneProjectIds,
    summarySettingsChanged,
  };
}

function dedupeSessionsById(rows) {
  const byId = new Map();
  for (const row of rows) byId.set(row.id, { id: row.id, projectId: row.projectId });
  return [...byId.values()];
}

/**
 * Collect every tier id that at least one persisted consumer still references
 * via its `tier::<id>` sentinel (sessions, templates, lanes, project defaults,
 * and summary settings).
 */
export function findReferencedTierIds(db) {
  const tierIds = new Set();
  const scan = (sql) => {
    for (const row of db.prepare(sql).all()) {
      const tierId = parseTierRef(Object.values(row)[0]);
      if (tierId) tierIds.add(tierId);
    }
  };

  scan(`SELECT model FROM session_templates WHERE model LIKE 'tier::%'`);
  scan(`SELECT on_enter_model FROM kanban_lanes WHERE on_enter_model LIKE 'tier::%'`);
  scan(`SELECT model FROM project_session_defaults WHERE model LIKE 'tier::%'`);
  scan(`SELECT model FROM sessions WHERE model LIKE 'tier::%'`);
  scan(`SELECT pending_model FROM sessions WHERE pending_model LIKE 'tier::%'`);

  const summaryRow = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(SUMMARY_SETTINGS_KEY);
  if (summaryRow) {
    try {
      const summaryModel = JSON.parse(summaryRow.value)?.summaryModel;
      const tierId = isTierRef(summaryModel) ? parseTierRef(summaryModel) : null;
      if (tierId) tierIds.add(tierId);
    } catch {
      // Malformed settings cannot contain a usable tier reference.
    }
  }

  return [...tierIds];
}

/**
 * db-handle form of `isExactTierMemberValid` (tierIdentity.js) so migrations can
 * repair snapshots without importing DatabaseManager. Same eligibility rules as
 * the repository version — provider exists and is enabled, and it owns an
 * enabled, non-removed row for the model id — with ONE deliberate addition: a
 * `tier::`-prefixed model id is never a valid concrete member. The sweep runs
 * before `provider-models-reserve-tier-reference-prefix` normalizes any such
 * row, and a model id that collides with the tier reference sentinel must not
 * validate (same guard as `getProvidersByIds` in providerModelOperations.js).
 *
 * Keep the two predicates in sync when eligibility rules change.
 */
function isExactTierMemberValidIn(db, providerId, modelId) {
  if (!providerId || !modelId) return false;
  const provider = db.prepare('SELECT enabled FROM providers WHERE id = ?').get(providerId);
  if (!provider || provider.enabled === 0) return false;
  const model = db.prepare(
    `SELECT enabled FROM provider_models
     WHERE provider_id = ? AND model_id = ? AND removed_at IS NULL
       AND substr(model_id, 1, 6) <> 'tier::'`
  ).get(providerId, modelId);
  return Boolean(model) && model.enabled !== 0;
}

/**
 * Repair every persisted consumer of any tier that no longer resolves to an
 * executable member, plus any consumer still pointing at a tier that does
 * not exist at all. Callers must already be inside a transaction.
 *
 * @param {import('better-sqlite3').Database} db
 * @returns {Array<Object>} One change set per tier whose references were degraded.
 */
export function degradeReferencesToEmptiedTiersIn(db) {
  const now = Date.now();
  const degraded = [];

  for (const tierId of findReferencedTierIds(db)) {
    if (hasExecutableMember(db, tierId)) continue;
    const changeSet = degradeTierReferences(db, buildTierRef(tierId), null, now);
    degraded.push({ tierId, ...changeSet });
  }

  degraded.push(...repairStaleSnapshots(db, now));
  return degraded;
}

/**
 * Repair tier-bound sessions whose resolved snapshot no longer validates as an
 * exact `{ providerId, modelId }` identity while their tier binding still has
 * executable members.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} now
 * @returns {Array<Object>} One change set per tier with repaired snapshots.
 */
export function repairStaleSnapshots(db, now) {
  const rows = db.prepare(
    `SELECT id, project_id AS projectId, model, resolved_model AS resolvedModel,
            resolved_provider_id AS resolvedProviderId
     FROM sessions
     WHERE model LIKE 'tier::%' AND resolved_model IS NOT NULL`
  ).all();

  const byTierRef = new Map();
  for (const row of rows) {
    const tierId = parseTierRef(row.model);
    if (!tierId || !hasExecutableMember(db, tierId)) continue;
    if (isExactTierMemberValidIn(db, row.resolvedProviderId, row.resolvedModel)) continue;
    db.prepare(
      `UPDATE sessions
       SET resolved_model = NULL, resolved_provider_id = NULL, updated_at = ?
       WHERE id = ?`
    ).run(now, row.id);
    const tierRef = buildTierRef(tierId);
    let changeSet = byTierRef.get(tierRef);
    if (!changeSet) {
      changeSet = {
        tierId,
        degradedFrom: tierRef,
        affectedSessions: [],
        affectedTemplateIds: [],
        projectDefaultProjectIds: [],
        laneProjectIds: [],
        summarySettingsChanged: false,
      };
      byTierRef.set(tierRef, changeSet);
    }
    changeSet.affectedSessions.push({ id: row.id, projectId: row.projectId });
  }

  return [...byTierRef.values()];
}
