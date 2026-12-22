/** Wait for the environment and first-install initialization before enabling any delivery of session work. */
export async function startWorkAfterEnvironment({ warm, initialize, isShuttingDown, startLaneWorker, startScheduler, listen }) {
  // Required on purpose: an optional hook defaulted to a no-op let production
  // ship without first-install detection running at all. Omission must be a
  // loud startup failure, never a silently skipped readiness step.
  if (typeof initialize !== 'function') {
    throw new TypeError('startWorkAfterEnvironment requires an initialize function (first-install initialization must run before work is accepted)');
  }
  await warm();
  if (isShuttingDown()) return;
  await initialize();
  if (isShuttingDown()) return;
  startLaneWorker();
  startScheduler();
  if (!isShuttingDown()) listen();
}
