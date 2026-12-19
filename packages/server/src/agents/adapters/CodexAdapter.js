import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BaseAgent } from '../BaseAgent.js';
import { executeCodexCli } from './codexCliRunner.js';
import { createCodexSpawner } from '../../services/codexSpawnHelper.js';
import { createRobustEnv } from '../../services/nodeSpawnHelper.js';
import { isE2ESpawnCaptureEnabled } from '../../services/e2eSpawnCapture.js';
import { createOpenAIStream } from './openaiDirectApi.js';
import { serializeMcpServersToArgs } from './codexMcpSerialization.js';
import { createCodexRolloutWatcher } from '../../services/codexRolloutWatcher.js';
import { isCodexAppServerMeterHealthy } from '../../services/codexAppServerMeter.js';
import { getStreamStaleAfterMs } from '../../config/providerAllowances.js';

/**
 * Module-level flag: once an ENOENT is observed for the Codex CLI, remember
 * it so subsequent calls skip the spawn attempt and can short-circuit the
 * direct-API path selection.
 */
let codexCliUnavailable = false;

/**
 * Adapter for OpenAI Codex / any OpenAI-Chat-Completions-compatible model.
 *
 * Two execution paths:
 *
 *   1. CLI path (default) — spawns `codex exec --json ...` and parses its
 *      line-delimited JSON stdout. Uses {@link createCodexEventMapper} to
 *      normalize events into the SDK-shaped envelope the rest of the app
 *      already understands.
 *
 *   2. Direct-API path — activated by {@code USE_CODEX_DIRECT_API=1}. Uses
 *      the official {@code openai} SDK with Chat Completions streaming
 *      against the provider's configured baseURL/apiKey. It bypasses
 *      CLI-specific behavior such as sandbox enforcement and Codex
 *      commit-attribution config. Intended for
 *      environments where the Codex CLI isn't installable.
 *
 * Capabilities in v1:
 *   - streaming:   true
 *   - thinking:    false
 *   - reasoningEffort: true
 *   - toolUse:     true
 *   - resume:      true for CLI threads with UUID handles (CLI >= 0.124.0)
 */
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
   * @param {Function} [opts.openaiClientFactory] - Optional DI for testing
   *   the direct-API path: {@code ({ baseURL, apiKey, timeout }) => client}
   *   where {@code client.chat.completions.create} is OpenAI-SDK-compatible.
   * @param {Object} [opts.rest] - Passed to {@link BaseAgent}.
   */
  constructor({ spawnCodexProcess, openaiClientFactory, probeCodexVersion, allowanceObserver = null, clock = Date, ...rest } = {}) {
    super(rest);
    this._spawnCodex = spawnCodexProcess;
    this._probeCodexVersion = probeCodexVersion || probeVersion;
    this._openaiClientFactory = openaiClientFactory;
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
    if (options.resume && this._shouldUseDirectApi()) {
      const error = new Error('Codex native resume requires the Codex CLI');
      error.code = 'CODEX_CLI_NOT_FOUND';
      throw error;
    }
    if (this._shouldUseDirectApi()) {
      yield* this._executeDirectApi(queryParams, options);
      return;
    }
    yield* this._executeCli(queryParams, options);
  }

  _shouldUseDirectApi() {
    if (this._spawnCodex) return false;
    if (process.env.USE_CODEX_DIRECT_API === '1') return true;
    if (this._spawnCodex === null) return true;
    if (codexCliUnavailable) return true;
    return false;
  }

  /**
   * CLI path — spawn the Codex CLI and stream JSON events.
   *
   * Real invocation (v0.124.0):
   *   codex exec --json --skip-git-repo-check --sandbox <mode> -m <model>
   *
   * Notes:
   *   - The `exec` subcommand is required (bare `codex --json` does not work).
   *   - There is no `--system` flag; system prompts are prepended to the
   *     stdin prompt via {@link composeCliPrompt}.
   *   - Sandbox mode is driven by {@code options.sandboxMode} (defaults to
   *     `workspace-write`) which is set by
   *     {@code buildCodexQueryParams} from {@code session.mode}.
   */
  async *_executeCli(queryParams, options) {
    if (options.resume && !isE2ESpawnCaptureEnabled()) await assertResumeVersion(this._probeCodexVersion, options);
    const child = this._spawnCodexChild(queryParams, options);
    const rolloutWatcher = this._maybeCreateRolloutWatcher(options);
    if (!rolloutWatcher) {
      yield* executeCodexCli(child, queryParams, options, markCodexCliUnavailable);
      return;
    }
    try {
      rolloutWatcher.start();
      for await (const event of executeCodexCli(child, queryParams, options, markCodexCliUnavailable)) {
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
    if (options.env?.OPENAI_API_KEY) return null; // API-key path observes headers (AC 21)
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
    const effectiveSandbox = sandboxMode || 'workspace-write';
    const codexReasoningEffort = resolveCodexReasoningEffort(effortLevel);
    const args = buildCodexArgs(options.resume, effectiveSandbox, model);

    if (codexReasoningEffort) {
      args.push(
        '-c', `model_reasoning_effort=${codexReasoningEffort}`,
        '-c', `plan_mode_reasoning_effort=${codexReasoningEffort}`
      );
    }

    // Serialize MCP config and collect credential env vars to inject.
    const mcpConfig = (mcpServers && typeof mcpServers === 'object')
      ? serializeMcpServersToArgs(mcpServers, { baseEnv: env })
      : { args: [], env: {} };
    args.push(...mcpConfig.args);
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
        codexCliUnavailable = true;
        const notFound = new Error('Codex CLI not found');
        notFound.code = 'CODEX_CLI_NOT_FOUND';
        throw notFound;
      }
      throw err;
    }
  }

  /**
   * Direct-API path — stream Chat Completions via the OpenAI SDK.
   */
  async *_executeDirectApi(queryParams, options) {
    const { model, systemPrompt, abortController } = resolveDirectApiInputs(options);
    const client = await this._resolveOpenAiClient(options);

    yield {
      type: 'system',
      subtype: 'init',
      session_id: `codex-${Date.now()}`,
      model,
    };

    const request = {
      model,
      messages: buildChatMessages(queryParams.prompt, systemPrompt),
      stream: true,
    };
    const requestOptions = {
      ...(abortController?.signal && { signal: abortController.signal }),
    };
    const stream = await createOpenAIStream({ client, request, requestOptions, providerId: options.providerId, ...this._allowance });

    const onAbort = () => {
      try { stream?.controller?.abort?.(); } catch { /* ignore */ }
    };
    abortController?.signal?.addEventListener('abort', onAbort);

    let accumulated = '';
    let finalUsage = null;

    try {
      for await (const chunk of stream) {
        const text = chunk?.choices?.[0]?.delta?.content;
        if (text) {
          accumulated += text;
          yield makeTextDeltaEvent(text);
        }
        if (chunk?.usage) finalUsage = chunk.usage;
      }
    } finally {
      abortController?.signal?.removeEventListener('abort', onAbort);
    }

    yield { type: 'assistant', message: { content: [{ type: 'text', text: accumulated }] } };
    yield {
      type: 'result',
      subtype: 'success',
      usage: {
        input_tokens: finalUsage?.prompt_tokens ?? 0,
        output_tokens: finalUsage?.completion_tokens ?? 0,
      },
    };
  }

  async _resolveOpenAiClient(options) {
    const env = options.env || process.env;
    const baseURL = env.OPENAI_BASE_URL || env.OPENAI_API_BASE;
    const apiKey = env.OPENAI_API_KEY;
    const timeout = env.API_TIMEOUT_MS ? Number(env.API_TIMEOUT_MS) : undefined;

    if (this._openaiClientFactory) {
      return this._openaiClientFactory({ baseURL, apiKey, timeout });
    }
    if (!apiKey) {
      const err = new Error('OPENAI_API_KEY not set — cannot use Codex direct-API path');
      err.code = 'OPENAI_API_KEY_MISSING';
      throw err;
    }
    const { default: OpenAI } = await import('openai');
    return new OpenAI({ baseURL, apiKey, timeout });
  }

}

/**
 * Test-only: reset the module-level ENOENT cache so each test case starts
 * from a known state.
 * @private
 */
export function _resetCodexCliUnavailableForTests() {
  codexCliUnavailable = false;
}

// --- Direct-API helpers ----------------------------------------------------

function markCodexCliUnavailable() {
  codexCliUnavailable = true;
}

function resolveDirectApiInputs(options) {
  return {
    model: options.model || 'gpt-4o-mini',
    systemPrompt: typeof options.systemPrompt === 'string' ? options.systemPrompt : null,
    abortController: options.abortController,
  };
}

function resolveCodexReasoningEffort(effortLevel) {
  if (!effortLevel || effortLevel === 'auto') return null;
  if (effortLevel === 'max') return 'xhigh';
  if (['low', 'medium', 'high'].includes(effortLevel)) return effortLevel;
  return null;
}

function buildChatMessages(prompt, systemPrompt) {
  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: prompt ?? '' });
  return messages;
}

function makeTextDeltaEvent(text) {
  return {
    type: 'stream_event',
    event: {
      type: 'content_block_delta',
      delta: { type: 'text_delta', text },
    },
  };
}

async function probeVersion(options) {
  try {
    const { stdout } = await promisify(execFile)('codex', ['--version'], { cwd: options.cwd, env: createRobustEnv(options.env), timeout: 10000, signal: options.abortController?.signal });
    return stdout;
  } catch (cause) {
    if (cause.code === 'ENOENT') {
      const error = new Error('Codex CLI not found');
      error.code = 'CODEX_CLI_NOT_FOUND';
      throw error;
    }
    throw cause;
  }
}

async function assertResumeVersion(probe, options) {
  const output = await probe(options);
  const match = String(output).match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    const error = new Error('Unable to determine Codex CLI version');
    error.code = 'CODEX_CLI_VERSION_UNKNOWN';
    throw error;
  }
  const [major, minor] = match.slice(1).map(Number);
  if (major === 0 && minor < 124) {
    const error = new Error('Codex resume requires CLI 0.124.0 or newer. Upgrade with npm i -g @openai/codex@latest');
    error.code = 'CODEX_CLI_TOO_OLD';
    throw error;
  }
}

function buildCodexArgs(resume, sandbox, model) {
  return [
    'exec', ...(resume ? ['resume'] : []), '--json', '--skip-git-repo-check',
    ...(resume ? ['-c', `sandbox_mode=${sandbox}`, '-c', 'approval_policy=never'] : ['--sandbox', sandbox]), '-m', model,
  ];
}
