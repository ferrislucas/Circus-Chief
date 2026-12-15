import { BaseAgent } from '../BaseAgent.js';
import { executeCodexCli } from './codexCliRunner.js';
import { createCodexSpawner } from '../../services/codexSpawnHelper.js';
import { serializeMcpServersToArgs } from './codexMcpSerialization.js';
import { createCodexRolloutWatcher } from '../../services/codexRolloutWatcher.js';
import { isCodexAppServerMeterHealthy } from '../../services/codexAppServerMeter.js';
import { getStreamStaleAfterMs } from '../../config/providerAllowances.js';

/** Adapter for Codex CLI execution. */
export class CodexAdapter extends BaseAgent {
  static capabilities = Object.freeze({
    streaming: true,
    thinking: false,
    reasoningEffort: true,
    toolUse: true,
    resume: true,
  });

  /**
   * @param {Object} [opts]
   * @param {Function} [opts.spawnCodexProcess] - Optional DI for testing the
   *   CLI path. Shape matches {@link createCodexSpawner} output.
   * @param {Object} [opts.rest] - Passed to {@link BaseAgent}.
   */
  constructor({ spawnCodexProcess, allowanceObserver = null, clock = Date, ...rest } = {}) {
    super(rest);
    this._spawnCodex = spawnCodexProcess;
    this._allowance = { allowanceObserver, clock };
  }

  getCapabilities() {
    return { ...CodexAdapter.capabilities };
  }

  supportsResume() {
    return true;
  }

  /**
   * Execute a Codex query and yield SDK-shaped events.
   *
   * @param {import('../types.js').AgentQueryParams} queryParams
   * @yields {Object} Normalized SDK events
   */
  async *execute(queryParams, _meta) {
    const options = queryParams.options || {};
    yield* this._executeCli(queryParams, options);
  }

  /**
   * CLI path — spawn the Codex CLI and stream JSON events.
   *
   * Real invocations (minimum CLI 0.124.0):
   *   codex exec --json --skip-git-repo-check --sandbox <mode> -m <model> [options...]
   *   codex exec resume --json --skip-git-repo-check -c sandbox_mode=<mode> \
   *     -m <model> [options...] <thread-id> -
   *
   * Notes:
   *   - The `exec` subcommand is required (bare `codex --json` does not work).
   *   - Native resume appends the stored thread id and a trailing `-` AFTER
   *     all options: `codex exec resume` reads its prompt from stdin only
   *     through that trailing `-`.
   *   - There is no `--system` flag; system prompts are prepended to the
   *     stdin prompt via {@link composeCliPrompt}.
   *   - Sandbox mode is driven by {@code options.sandboxMode} (defaults to
   *     `workspace-write`) which is set by
   *     {@code buildCodexQueryParams} from {@code session.mode}.
   */
  async *_executeCli(queryParams, options) {
    const child = this._spawnCodexChild(queryParams, options);
    const rolloutWatcher = this._maybeCreateRolloutWatcher(options);
    if (!rolloutWatcher) {
      yield* executeCodexCli(child, queryParams, options);
      return;
    }
    try {
      rolloutWatcher.start();
      for await (const event of executeCodexCli(child, queryParams, options)) {
        if (typeof event?.session_id === 'string') rolloutWatcher.pin(event.session_id);
        yield event;
      }
    } finally {
      await rolloutWatcher.stop();
    }
  }

  /**
   * ChatGPT-plan sessions report rate limits only through their rollout
   * files, so a qualifying CLI execution tails the active rollout for
   * `token_count` events (plan §7.1). Skipped when the global app-server
   * meter is healthy — it is the single writer for these providers (§7.2).
   */
  _maybeCreateRolloutWatcher(options) {
    if (!this._allowance.allowanceObserver) return null;
    if (!options.providerId) return null;
    if (options.env?.OPENAI_API_KEY) return null; // API-key allowance is unknown
    if (isCodexAppServerMeterHealthy()) return null;
    return createCodexRolloutWatcher({
      providerId: options.providerId,
      allowanceObserver: this._allowance.allowanceObserver,
      env: options.env,
      clock: this._allowance.clock,
      streamStaleMsProvider: getStreamStaleAfterMs,
    });
  }

  _spawnCodexChild(queryParams, options) {
    const spawnFn = this._spawnCodex ?? createCodexSpawner();
    const { cwd, env, abortController, model, sandboxMode, effortLevel, mcpServers } = options;
    assertResumableThreadId(options.resume);
    const effectiveSandbox = sandboxMode || 'workspace-write';
    const codexReasoningEffort = resolveCodexReasoningEffort(effortLevel);
    const args = buildCodexArgs({ resume: options.resume, model }, effectiveSandbox, codexReasoningEffort);

    // Serialize MCP config and collect credential env vars to inject.
    const mcpConfig = (mcpServers && typeof mcpServers === 'object')
      ? serializeMcpServersToArgs(mcpServers, { baseEnv: env })
      : { args: [], env: {} };
    args.push(...mcpConfig.args);

    // Defense in depth: when no API key is in the env, force ChatGPT auth
    // so the CLI uses its own OAuth flow even if some env var leaks through.
    if (!env?.OPENAI_API_KEY) {
      args.push('-c', 'preferred_auth_method=chatgpt');
    }

    // `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]` — positionals come
    // last; the trailing `-` makes the CLI read the prompt from stdin.
    if (options.resume) args.push(options.resume, '-');

    console.log('[CodexAdapter] auth_mode_hint =', env?.OPENAI_API_KEY ? 'apikey' : 'chatgpt');

    try {
      return spawnFn({
        command: 'codex',
        args,
        cwd,
        env: { ...env, ...mcpConfig.env },
        signal: abortController?.signal,
      });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const notFound = new Error('Codex CLI not found. Install it (`npm i -g @openai/codex@latest`), run `codex login`, and make sure `codex` is on PATH.');
        notFound.code = 'CODEX_CLI_NOT_FOUND';
        throw notFound;
      }
      throw err;
    }
  }

}

const UUID_THREAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The CLI treats a non-UUID as a thread *name* and silently starts an empty
// thread, so legacy synthetic handles from the removed direct-API path must
// be rejected as a resume miss before anything is spawned.
function assertResumableThreadId(resume) {
  if (!resume || UUID_THREAD_ID_PATTERN.test(resume)) return;
  const error = new Error(`Codex thread could not be restored: '${resume}' is not a native Codex thread id.`);
  error.code = 'CODEX_RESUME_NOT_FOUND';
  throw error;
}

function buildCodexArgs({ resume, model }, effectiveSandbox, codexReasoningEffort) {
  const args = resume
    ? ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', `sandbox_mode=${effectiveSandbox}`]
    : ['exec', '--json', '--skip-git-repo-check', '--sandbox', effectiveSandbox];
  args.push('-m', model);
  if (codexReasoningEffort) {
    args.push(
      '-c', `model_reasoning_effort=${codexReasoningEffort}`,
      '-c', `plan_mode_reasoning_effort=${codexReasoningEffort}`
    );
  }
  return args;
}

function resolveCodexReasoningEffort(effortLevel) {
  if (!effortLevel || effortLevel === 'auto') return null;
  if (effortLevel === 'max') return 'xhigh';
  if (['low', 'medium', 'high'].includes(effortLevel)) return effortLevel;
  return null;
}
