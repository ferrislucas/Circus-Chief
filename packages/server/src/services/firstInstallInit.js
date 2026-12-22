import { readFirstInstallDetection, commitFirstInstallDetection } from '../db/firstInstallState.js';

/**
 * Build the production first-install initialization step.
 *
 * The returned initializer runs once per startup between environment warm-up
 * and the workers/scheduler/listen phase (`startWorkAfterEnvironment`).
 * Detection and its durable commit happen ONLY while the marker is
 * `pending`:
 *
 * - `complete` → a finished initialization (or a pre-existing install
 *   upgraded past the marker): never re-probe, never touch user settings.
 * - absent / `unknown` → a database that predates the first-install
 *   feature: no detection, no writes (the first-install scan is not an
 *   upgrade migration).
 * - `pending` → probe the four runtimes and commit through
 *   {@link commitFirstInstallDetection}, whose write-locked immediate
 *   transaction rechecks `pending` so concurrent startups converge on
 *   exactly one commit; an interrupted run leaves `pending` behind and the
 *   next start safely retries.
 *
 * Any throw propagates so startup never silently accepts work with a
 * half-initialized provider catalog.
 *
 * @param {Object} params
 * @param {Object} params.db - The application database handle.
 * @param {() => Promise<Object>} params.detect - The runtime detector.
 * @param {(db: Object, report: Object) => boolean} [params.commit]
 * @param {(...args: unknown[]) => void} [params.log]
 * @returns {() => Promise<void>}
 */
export function createFirstInstallInitializer({ db, detect, commit = commitFirstInstallDetection, log = (line) => console.log(line) } = {}) {
  if (typeof detect !== 'function') throw new TypeError('createFirstInstallInitializer requires a detect function');
  if (typeof commit !== 'function') throw new TypeError('createFirstInstallInitializer requires a commit function');
  return async function initialize() {
    try {
      const marker = readFirstInstallDetection(db);
      if (marker?.state !== 'pending') return;
      const report = await detect();
      const committed = commit(db, report);
      log(`[First install] runtime detection ${committed ? 'committed' : 'already settled'}: ${sanitizedSummary(report)}`);
    } catch (error) {
      log(`[First install] runtime detection failed: ${error?.message || error}`);
      throw error;
    }
  };
}

/** Outcome counts only — no env values, paths, output, or credentials. */
function sanitizedSummary(report) {
  const counts = { detected: 0, not_detected: 0, indeterminate: 0 };
  for (const result of Object.values(report || {})) {
    if (result?.outcome in counts) counts[result.outcome] += 1;
  }
  return `${counts.detected} detected, ${counts.not_detected} not detected, ${counts.indeterminate} indeterminate`;
}
