/**
 * Leaf module for Grok model identity: no imports on purpose.
 *
 * Both the discovery paths (`grokBuildDiscovery.js`, the ACP adapter) and the
 * one-time startup sweep in `db/migrations/providerMigrationHelpers.js` need
 * these two values. Keeping them here lets the migration layer depend on a
 * constants-only module instead of pulling the probe machinery (`child_process`,
 * the ACP event mapper) into migration loading.
 */

/**
 * FRD FR-1: the single Grok-model predicate. Case-sensitive by design (FRD §8).
 * The id must carry at least one alphanumeric character after the prefix, so a
 * bare `grok-` is not a model id.
 */
export const isGrokModelId = (id) => typeof id === 'string' && /^grok-[A-Za-z0-9]/.test(id);

/**
 * Description stamped on every provider_models row written by Grok Build
 * discovery. The startup sweep uses it to tell discovery rows apart from
 * user-added rows on the same provider; it is not user-facing copy.
 */
export const GROK_DISCOVERY_DESCRIPTION = 'Reported by the local Grok Build CLI';
