import { createFirstInstallInitializer } from './services/firstInstallInit.js';
import { detectFirstInstallProviders } from './services/firstInstallDetection.js';

/**
 * Assemble the production options for `startWorkAfterEnvironment`.
 *
 * Kept apart from `index.js` (which starts a real server and has no unit
 * test) so the load-bearing startup order — first-install detection BEFORE
 * the lane worker, scheduler, and listen — is assertable: the built
 * `initialize` is a real initializer (never a no-op default) backed by the
 * caller's database handle.
 *
 * The detector default evaluates the effective agent-launch environment at
 * call time, which lands after `warm()` in the startup order — i.e. against
 * the warmed login-shell snapshot, exactly what agent execution uses.
 *
 * @param {Object} params
 * @param {Object} params.db - The application database handle.
 * @param {Function} params.warm
 * @param {Function} params.isShuttingDown
 * @param {Function} params.startLaneWorker
 * @param {Function} params.startScheduler
 * @param {Function} params.listen
 * @param {() => Promise<Object>} [params.detect]
 * @returns {Object} Options object for startWorkAfterEnvironment.
 */
export function buildStartupWork({ db, warm, isShuttingDown, startLaneWorker, startScheduler, listen, detect = detectFirstInstallProviders }) {
  if (!db) throw new TypeError('buildStartupWork requires the application database handle');
  return {
    warm,
    isShuttingDown,
    startLaneWorker,
    startScheduler,
    listen,
    initialize: createFirstInstallInitializer({ db, detect }),
  };
}
