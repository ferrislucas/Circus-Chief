import { spawn } from 'child_process';
import { createRequire } from 'module';
import { createRobustEnv } from './nodeSpawnHelper.js';
import { describeRuntimeResolution } from './executableResolution.js';

/** stdout/stderr buffers are bounded and discarded — output never enters the report. */
const MAX_CAPTURED_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Resolve the Claude Code executable the integration actually launches.
 *
 * Mirrors the SDK's own default resolution (`pathToClaudeCodeExecutable`):
 * the per-platform native binary shipped as an optional dependency of
 * `@anthropic-ai/claude-agent-sdk` — e.g.
 * `@anthropic-ai/claude-agent-sdk-darwin-x64/claude` — resolved with
 * createRequire from this module so the same install tree as the running
 * adapter is inspected. Older SDK layouts exposing a JS entry (`cli.js`,
 * run under the current node) are honored as a fallback. Returns null when
 * no SDK executable can be resolved (an SDK-level install problem — an
 * `indeterminate` outcome, never `missing`).
 *
 * @param {Object} [params]
 * @param {string} [params.platform]
 * @param {string} [params.arch]
 * @returns {string|null} Absolute executable path (js entry when legacy layout).
 */
export function resolveClaudeSdkExecutable({ platform = process.platform, arch = process.arch } = {}) {
  let requireResolve;
  try {
    requireResolve = createRequire(import.meta.url).resolve;
  } catch {
    return null;
  }
  const ext = platform === 'win32' ? '.exe' : '';
  const isMusl = platform === 'linux' && isMuslRuntime();
  const packages = platform === 'linux'
    ? (isMusl
      ? [`@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`, `@anthropic-ai/claude-agent-sdk-linux-${arch}`]
      : [`@anthropic-ai/claude-agent-sdk-linux-${arch}`, `@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`])
    : [`@anthropic-ai/claude-agent-sdk-${platform}-${arch}`];
  const candidates = [
    ...packages.map((pkg) => `${pkg}/claude${ext}`),
    // Legacy JS entry layout (run under the current node executable).
    '@anthropic-ai/claude-agent-sdk/cli.js',
  ];
  for (const candidate of candidates) {
    try {
      const resolved = requireResolve(candidate);
      if (resolved) return resolved;
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

function isMuslRuntime() {
  try {
    const report = typeof process.report?.getReport === 'function' ? process.report.getReport() : null;
    return report != null && report.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

/**
 * Bounded, independent first-install detection of the four built-in agent
 * runtimes. Each probe is a `--version` check using the SAME executable
 * resolution and the SAME effective environment as real agent launches:
 *
 * - `anthropic-default`: the Claude Agent SDK's own executable (see
 *   {@link resolveClaudeSdkExecutable}) — the integration never resolves a
 *   `claude` PATH binary.
 * - `openai-default`: `codex` (CodexAdapter launches the bare CLI).
 * - `meta-default`: `MUSE_BIN` or `muse` (museExecArgs resolution).
 * - `xai-default`: `grok` (grokAcpClient launches the bare CLI; the network
 *   model discovery in grokBuildDiscovery is deliberately NOT probed).
 *
 * Probes run under `Promise.allSettled`, each bounded by its own timeout,
 * with `shell: false` and bounded output capture. Interactive-shell aliases
 * are not environment variables, so resolution against the agent-launch env
 * alone cannot produce alias false positives.
 *
 * The report carries only outcomes and reasons — never env values, tokens,
 * or command output — in exactly the shape `commitFirstInstallDetection`
 * validates.
 *
 * @param {Object} [params]
 * @param {Object} [params.env] - The effective agent-launch environment
 *   (defaults to createRobustEnv(process.env), i.e. the warmed snapshot).
 * @param {string} [params.platform]
 * @param {string} [params.execPath] - Node executable used for JS SDK entries.
 * @param {() => Promise<string|null>} [params.resolveSdkCliPath]
 * @param {Function} [params.spawnImpl]
 * @param {number} [params.timeoutMs]
 * @returns {Promise<Object>} Map of built-in provider id → detection result.
 */
export async function detectFirstInstallProviders({
  env = createRobustEnv(process.env),
  platform = process.platform,
  execPath = process.execPath,
  resolveSdkCliPath = resolveClaudeSdkExecutable,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const probes = [
    ['anthropic-default', () => probeClaude({ env, platform, execPath, resolveSdkCliPath, spawnImpl, timeoutMs })],
    ['openai-default', () => probePathCli({ env, platform, spawnImpl, timeoutMs, name: 'codex' })],
    ['meta-default', () => probePathCli({ env, platform, spawnImpl, timeoutMs, name: env?.MUSE_BIN || 'muse' })],
    ['xai-default', () => probePathCli({ env, platform, spawnImpl, timeoutMs, name: 'grok' })],
  ];
  const settled = await Promise.allSettled(probes.map(([, probe]) => probe()));
  return Object.fromEntries(probes.map(([id], index) => {
    const outcome = settled[index];
    if (outcome.status === 'fulfilled') return [id, outcome.value];
    // An unexpected probe crash is indeterminate — never a false "missing".
    return [id, { outcome: 'indeterminate', reason: 'failed' }];
  }));
}

/** The Claude probe resolves the SDK executable first; null → indeterminate. */
async function probeClaude({ env, platform, execPath, resolveSdkCliPath, spawnImpl, timeoutMs }) {
  let sdkExecutable;
  try {
    sdkExecutable = await resolveSdkCliPath({ platform, arch: process.arch });
  } catch {
    return { outcome: 'indeterminate', reason: 'failed' };
  }
  if (!sdkExecutable) return { outcome: 'indeterminate', reason: 'failed' };
  const resolution = describeRuntimeResolution({ env, name: sdkExecutable, platform });
  if (resolution.state === 'not_executable') return { outcome: 'not_detected', reason: 'not_executable' };
  if (resolution.state !== 'resolved') {
    // A resolved-but-vanished path is still an SDK problem, not evidence the
    // user lacks Claude Code.
    return { outcome: 'indeterminate', reason: 'failed' };
  }
  // A legacy JS entry runs under the current node; the native binary spawns directly.
  const jsEntry = sdkExecutable.endsWith('.js');
  return runVersionProbe({
    spawnImpl,
    timeoutMs,
    env,
    command: jsEntry ? execPath : sdkExecutable,
    args: jsEntry ? [sdkExecutable, '--version'] : ['--version'],
  });
}

/** codex / muse / grok: resolve the launcher exactly like the adapter does. */
async function probePathCli({ env, platform, spawnImpl, timeoutMs, name }) {
  const resolution = describeRuntimeResolution({ env, name, platform });
  if (resolution.state === 'not_executable') return { outcome: 'not_detected', reason: 'not_executable' };
  if (resolution.state !== 'resolved') return { outcome: 'not_detected', reason: 'missing' };
  return runVersionProbe({ spawnImpl, timeoutMs, env, command: resolution.path, args: ['--version'] });
}

/**
 * Run one bounded `--version` probe. Never throws; never surfaces output.
 * Classification: exit 0 → detected; ENOENT → missing; EACCES →
 * not_executable; other spawn errors and non-zero exits → failed; over the
 * bound → timeout (the child is killed).
 */
function runVersionProbe({ spawnImpl, timeoutMs, env, command, args }) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill('SIGKILL'); } catch { /* already gone */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ outcome: 'indeterminate', reason: 'timeout' }), timeoutMs);
    try {
      child = spawnImpl(command, args, {
        shell: false,
        windowsHide: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(classifySpawnError(error));
      return;
    }
    capStream(child.stdout);
    capStream(child.stderr);
    child.on('error', (error) => finish(classifySpawnError(error)));
    child.on('exit', (code) => {
      if (code === 0) finish({ outcome: 'detected' });
      else finish({ outcome: 'indeterminate', reason: 'failed' });
    });
  });
}

function classifySpawnError(error) {
  if (error?.code === 'ENOENT') return { outcome: 'not_detected', reason: 'missing' };
  if (error?.code === 'EACCES') return { outcome: 'not_detected', reason: 'not_executable' };
  return { outcome: 'indeterminate', reason: 'failed' };
}

/** Keep the child from blocking on a full pipe: discard beyond the cap. */
function capStream(stream) {
  if (!stream || typeof stream.on !== 'function') return;
  let seen = 0;
  stream.on('data', (chunk) => {
    seen += chunk.length;
    if (seen > MAX_CAPTURED_BYTES && typeof stream.destroy === 'function') stream.destroy();
  });
}
