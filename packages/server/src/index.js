import { createServer as createHttpServer } from 'http';
import { createServer as createHttpsServer } from 'https';
import { execSync } from 'child_process';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { createApp } from './app.js';
import { initDatabase, getDatabase, commandRuns, sessions, modelProviders } from './database.js';
import { processCommandRunOutputCleanup } from './services/commandRunOutputCleanup.js';
import { initWebSocket, webSocketManager, setCommandRunOutputAuthorizer } from './websocket.js';
import { parseCliOptions } from './cli.js';
import { resolveStartupAuth } from './middleware/basicAuth.js';
import { resolveTlsConfig } from './tls.js';
import { startServer, prepareBindFailureHandler } from './startup.js';
import { startWorkAfterEnvironment } from './startupWork.js';
import { buildStartupWork } from './startupBootstrap.js';
import { createShutdownHandler } from './shutdown.js';
import { DEFAULT_SERVER_HOST } from '@circuschief/shared';
import { settings } from './db/index.js';
import * as prStatusService from './services/prStatusService.js';
import * as systemMonitor from './services/systemMonitor.js';
import { schedulerService } from './services/schedulerService.js';
import * as sessionManager from './services/sessionManager.js';
import { clearScheduledTimers } from './services/summaryService.js';
import { commandRunner } from './services/commandRunner.js';
import { getDefaultDbPath } from './config.js';
import { recoverOrphanedStartingSessions, recoverOrphanedRunningSessions, clearStalePendingAgentInput } from './services/sessionStartupRecovery.js';
import { startLaneEntryRetryWorker, stopLaneEntryRetryWorker } from './services/kanbanService.js';
import { formatKanbanInvariantReport } from './services/kanbanRecoveryService.js';
import { runStartupPreflight } from './services/startupPreflight.js';
import { assertSingleProcessDeployment, DeploymentBoundaryError } from './services/deploymentBoundary.js';
import { warmLoginShellEnv, cancelLoginShellProbe, forceStopLoginShellProbe } from './services/loginShellEnv.js';
import { setAutomationPreflightStatus } from './services/automationStatusService.js';
import { startKanbanOperationRetention, stopKanbanOperationRetention } from './services/kanbanOperationRetention.js';
import { startStreamWatchdog, stopStreamWatchdog } from './services/streamWatchdog.js';
import { startCodexAppServerMeter, stopCodexAppServerMeter } from './services/codexAppServerMeter.js';
import { combineForcedCleanup, forceStopMuseUsageProbe, startMuseUsageProbe, stopMuseUsageProbe } from './services/museUsageProbeInstance.js';
import { getProviderAllowanceObserver } from './services/providerAllowanceServiceInstance.js';
import { startZaiQuotaPoller, stopZaiQuotaPoller } from './services/zaiQuotaPoller.js';

/**
 * Validate Node.js environment at startup.
 * Warns if 'node' is not in PATH (common with nvm/fnm version managers).
 */
function validateNodeEnvironment() {
  try {
    execSync('node --version', { stdio: 'ignore' });
  } catch {
    console.warn('');
    console.warn('[Warning] "node" is not found in PATH.');
    console.warn('If using nvm/fnm/volta, ensure your shell is properly configured.');
    console.warn(`Current Node binary: ${process.execPath}`);
    console.warn('This will be used for child processes (Claude Code sessions).');
    console.warn('');
  }
}

const { port, host, disableAnalytics, authEnabled, authFile, sslCert, sslKey, selfSigned, tlsDir } = parseCliOptions();

// Resolve Basic auth before binding or opening the database: a missing or
// malformed credential file with the flag set is a hard startup error, never
// a silent fallback to serving open.
let authConfig = null;
try {
  authConfig = resolveStartupAuth({ authEnabled, authFile });
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
if (authConfig) {
  console.log(`Basic auth enabled (file: ${authConfig.path})`);
}
process.env.PORT = String(port);
// Publish the effective bind address (--host flag or loopback default) so
// downstream consumers like getApiBaseUrl() construct agent-reachable URLs.
// This is set here from the parsed CLI options; it is never read from the
// user environment (host env vars are not supported).
process.env.CIRCUSCHIEF_HOST = host;

// Resolve TLS before binding or opening DB-dependent workers: a bad cert
// path or a missing openssl is a hard startup error, never a silent HTTP
// fallback.
let tlsConfig;
try {
  tlsConfig = await resolveTlsConfig({ sslCert, sslKey, selfSigned, tlsDir });
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
process.env.CIRCUSCHIEF_SECURE = tlsConfig.enabled ? '1' : '';
// Publish the self-signed certificate path (public material only, never the
// private key) so generated agent API commands and docs can pin --cacert
// trust to it. Agent child processes inherit this environment at spawn.
// Custom CA-trusted certs need no extra trust, so publish nothing for them.
if (tlsConfig.enabled && tlsConfig.source === 'self-signed') {
  process.env.CIRCUSCHIEF_CA_CERT = tlsConfig.certPath;
} else {
  delete process.env.CIRCUSCHIEF_CA_CERT;
}
if (tlsConfig.enabled && tlsConfig.source === 'custom') {
  console.log(`TLS enabled (custom cert: ${tlsConfig.certPath}, key: ${tlsConfig.keyPath})`);
} else if (tlsConfig.enabled) {
  console.log(
    `TLS enabled (self-signed cert ${tlsConfig.reused ? 'reused' : 'generated'}: ${tlsConfig.certPath}, key: ${tlsConfig.keyPath})`
  );
  console.log('Note: self-signed certificates are encrypted but untrusted — browsers will warn until the cert is trusted.');
}
const production = process.env.NODE_ENV === 'production';
const dbPath = process.env.DB_PATH || getDefaultDbPath();

// Catch uncaught exceptions
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Validate Node.js environment
validateNodeEnvironment();

// Tier failover coordinates through process-local state (cooldown, stale-echo
// registry, catalog revisions): a second server process would silently split
// that state. Fail fast here — before touching the database — when the
// runtime requests an unsupported multi-process topology.
try {
  assertSingleProcessDeployment();
} catch (err) {
  if (err instanceof DeploymentBoundaryError) {
    console.error(`Unsupported deployment: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

// Ensure the database directory exists
mkdirSync(dirname(dbPath), { recursive: true });

// Initialize database
initDatabase(dbPath);
processCommandRunOutputCleanup().catch((error) => console.error('[Command output cleanup] startup pass failed', error));
const commandOutputCleanupInterval = setInterval(() => {
  processCommandRunOutputCleanup().catch((error) => console.error('[Command output cleanup] periodic pass failed', error));
}, 30_000);
commandOutputCleanupInterval.unref();
setCommandRunOutputAuthorizer((runId, requestedSessionId) => {
  const run = commandRuns.getById(runId);
  const rootSessionId = sessions.getRootSessionId(requestedSessionId);
  return { allowed: Boolean(run && rootSessionId && run.sessionId === rootSessionId), highWater: run ? commandRuns.getHighWater(runId) : 0 };
});
console.log(`Database initialized: ${dbPath}`);
console.log(`VCR_MODE: ${process.env.VCR_MODE || '(unset)'}`);

// Boot order is load-bearing and must stay: recovery → preflight → workers.
recoverOrphanedStartingSessions();
// Agent processes never outlive the server, so any surviving 'running' row is
// an orphan — from a kill, or from a turn that unwound without recording an
// outcome. Recovery closes still-open roots as failed/cancelled (never
// 'succeeded') before preflight runs, so reconcileStuckOpenRuns() inside
// preflight sees terminal roots and can apply a declared exit — or complete
// any otherwise-stuck run — instead of skipping an open root. Recovery
// therefore cannot move a card or create a successor run ahead of the audit —
// see sessionStartupRecovery.js.
recoverOrphanedRunningSessions();
// promptStore.js's in-memory prompt queue is empty at this point in boot (no
// session code has run yet to repopulate it), so any pending_agent_input=1
// row left over from the previous process is unrecoverable and must be
// cleared now, before preflight or any client can read the stale flag.
clearStalePendingAgentInput();
// The broadcasts queued by the two recovery calls above are no-ops here:
// initWebSocket(server) has not run yet, so no clients exist to receive them.
// Do not start workers or drain the entry outbox until durable ownership has
// been normalized and independently audited. A bad lane configuration is a
// hard stop: selecting a fallback executor would reintroduce the retired mode.
const preflight = runStartupPreflight();
setAutomationPreflightStatus(preflight);
startKanbanOperationRetention();
startStreamWatchdog();
if (!preflight.workersEnabled) {
  console.error(formatKanbanInvariantReport(preflight.report));
  console.error('Kanban preflight failed; HTTP serving and unrelated scheduling remain available, but Kanban entry delivery is disabled');
}

// Apply --no-analytics flag to persisted settings
if (disableAnalytics) {
  settings.setGeneralSettings({ disableAnalytics: true });
  console.log('Analytics disabled via --no-analytics flag');
}

// Create Express app
const app = createApp({ production, auth: authConfig });

// Create HTTP or HTTPS server (HTTPS-only when TLS is configured — no
// redirect listener, no second port). The WebSocket layer attaches unchanged.
const server = tlsConfig.enabled
  ? createHttpsServer({ key: tlsConfig.key, cert: tlsConfig.cert }, app)
  : createHttpServer(app);

// Install the listen-phase bind-failure handler BEFORE the WebSocket layer
// attaches. `ws` forwards the HTTP server's 'error' event onto itself, and a
// bind failure re-emitted there has no listener — an Unhandled 'error' crash
// that beats our handler to process.exit. Registered first, failBind runs
// first and exits cleanly with a diagnosis.
const { onListenFailure } = prepareBindFailureHandler(server, { port, host });

// Initialize WebSocket for app
initWebSocket(server, { auth: authConfig });


// Start PR status polling service
prStatusService.start();

// Start system metrics broadcast service
systemMonitor.start();

// Start the global Codex ChatGPT-plan usage meter. Repeated failures
// disable it without affecting indicators.
startCodexAppServerMeter({ modelProviders, getObserver: getProviderAllowanceObserver })
  .catch((error) => console.error('[CodexAppServerMeter] startup failed', error));

// Start the z.ai GLM Coding Plan quota poller. The poll set follows
// provider edits without a restart.
startZaiQuotaPoller();

// Start the Muse subscription-usage probe. It stays fully idle until Muse
// agent turns complete or the activity-gated heartbeat fires; repeated
// failures disable it without affecting indicators or sessions.
startMuseUsageProbe();

// Graceful shutdown. The first signal drains (the entry worker gets its
// documented five-second drain bound before process exit is forced); a
// repeated Ctrl-C / SIGTERM during the drain forces an immediate exit so the
// server can never ignore the operator.
const { install: installShutdownHandlers, isShuttingDown } = createShutdownHandler({
  server,
  stopPeriodicServices: async () => {
    cancelLoginShellProbe();
    // Stop periodic services
    schedulerService.stop();
    await stopLaneEntryRetryWorker();
    stopKanbanOperationRetention();
    stopStreamWatchdog();
    prStatusService.stop();
    systemMonitor.stop();
    stopCodexAppServerMeter();
    stopZaiQuotaPoller();
    // Await the probe's cleanup: exiting first would orphan a
    // SIGTERM-ignoring detached group (Issue 19). Bounded by the shutdown
    // force timeout like every other drain step.
    await stopMuseUsageProbe();

    // Clear dangling timers from summary service
    clearScheduledTimers();

    // Stop the periodic command-output cleanup pass started above
    clearInterval(commandOutputCleanupInterval);
  },
  // Kill child processes spawned by commandRunner
  terminateAgentChildren: () => commandRunner.shutdownAll(),
  // Immediately SIGKILL detached process groups before a forced exit
  // (repeated signal or force timeout), where the graceful SIGTERM path
  // above is still stuck or its escalation timer could never run. The Muse
  // probe spawns directly (not via commandRunner), so its owned groups are
  // killed alongside the command children with independent error handling.
  forceTerminateAgentChildren: combineForcedCleanup(
    () => commandRunner.shutdownAll({ force: true }),
    () => forceStopMuseUsageProbe(),
    () => forceStopLoginShellProbe(),
  ),
  // Close all WebSocket connections (must happen before server.close())
  closeRealtimeConnections: () => webSocketManager.close(),
});

installShutdownHandlers();

// Warm the login-shell env probe once at startup so the first Muse turn
// doesn't pay the ~2s shell-spawn cost. Failures fall back to the server
// snapshot env (FR-13) and are logged by the probe itself.
//
// buildStartupWork inserts the first-install initialization between the
// warm-up and the delivery steps: on a fresh database the built-in provider
// catalog is decided (bounded CLI probes + commitFirstInstallDetection)
// before the lane worker, scheduler, or HTTP listener accept any work. The
// order is load-bearing — do not inline the options again.
await startWorkAfterEnvironment(buildStartupWork({
  db: getDatabase(),
  warm: warmLoginShellEnv,
  isShuttingDown,
  startLaneWorker: () => { if (preflight.workersEnabled) startLaneEntryRetryWorker(); },
  // Scheduler readiness is independent of Kanban preflight.
  startScheduler: () => schedulerService.startIfEnabled(sessionManager),
  listen: () => startServer(server, {
    port,
    host,
    isDefaultHost: host === DEFAULT_SERVER_HOST,
    onListenFailure,
    secure: tlsConfig.enabled,
    selfSigned: tlsConfig.enabled && tlsConfig.source === 'self-signed',
    authEnabled: Boolean(authConfig),
  }),
}));
