import readline from 'readline';
import { createCodexEventMapper } from './codexEventMapper.js';
import { composeCliPrompt } from './cliUtils.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 30000;
const DEFAULT_STREAM_DRAIN_GRACE_MS = 5000;
const KILL_ESCALATION_MS = 2000;

export async function *executeCodexCli(child, queryParams, options) {
  const state = new CliState(options.model, options.resume, options.abortController);
  state.assign({ child });
  const startupTimeoutMs = resolveStartupTimeoutMs(options);

  attachAbortHandling(child, options.abortController, state);
  // FR-27 prompt modes: a native resume continues Codex's own persistent
  // thread, so it receives the compact per-turn resumeInstructions (a full
  // preamble re-appended to the thread would consume context every turn).
  // A fresh thread — including the replay retry — carries the full preamble.
  writePromptToStdin(child, options.resume
    ? composeCliPrompt(options.resumeInstructions, queryParams.prompt)
    : composeCliPrompt(options.systemPrompt, queryParams.prompt));
  attachStdoutReader(child, state);
  attachStderrReader(child, state);
  attachProcessLifecycleHandlers(child, state, options);
  startStartupTimeoutTimer(child, state, startupTimeoutMs);

  try {
    yield* drainCliEvents(state);
  } finally {
    cleanupCli(options.abortController, state);
  }
}

/**
 * Resolve the startup (first-event) timeout, in ms.
 *
 * Precedence: explicit `options.startupTimeoutMs` > `CODEX_CLI_STARTUP_TIMEOUT_MS`
 * env var > default (30s). `0` disables the timeout entirely.
 */
function resolveStartupTimeoutMs(options) {
  if (options.startupTimeoutMs != null) return options.startupTimeoutMs;
  const envValue = process.env.CODEX_CLI_STARTUP_TIMEOUT_MS;
  if (envValue != null && envValue !== '') {
    const parsed = Number(envValue);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return DEFAULT_STARTUP_TIMEOUT_MS;
}

/**
 * Resolve the post-exit stream-drain grace, in ms.
 *
 * Precedence: explicit `options.streamDrainGraceMs` > `CODEX_CLI_STREAM_DRAIN_GRACE_MS`
 * env var > default (5s). `0` disables the guard and waits indefinitely.
 */
function resolveDrainGraceMs(options) {
  if (options.streamDrainGraceMs != null) return options.streamDrainGraceMs;
  const envValue = process.env.CODEX_CLI_STREAM_DRAIN_GRACE_MS;
  if (envValue != null && envValue !== '') {
    const parsed = Number(envValue);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return DEFAULT_STREAM_DRAIN_GRACE_MS;
}

class CliState {
  constructor(model, resume, abortController) {
    this.resume = resume;
    this.abortController = abortController;
    this.receivedJsonEvent = false;
    this.pending = [];
    this.error = null;
    this.ended = false;
    this.resolveNext = null;
    this.rejectAll = null;
    this.mapper = createCodexEventMapper({ model });
    this.rl = null;
    this.killTimer = null;
    this.onAbort = null;
    this.stderrBuffer = '';
    this.startupTimer = null;
    this.receivedFirstEvent = false;
    this.exitHandled = false;
    this.drainGraceTimer = null;
  }

  assign(patch) {
    Object.assign(this, patch);
  }

  pushEvents(events) {
    if (events.length > 0 && !this.receivedFirstEvent) {
      this.receivedFirstEvent = true;
      clearTimeout(this.startupTimer);
    }
    for (const event of events) this.pending.push(event);
    this.tickWaiter();
  }

  tickWaiter() {
    if (!this.resolveNext) return;
    const resolve = this.resolveNext;
    this.resolveNext = null;
    resolve();
  }

  failWith(error) {
    this.error = error;
    if (this.rejectAll) this.rejectAll(error);
  }

  markEnded() {
    this.ended = true;
  }
}

/**
 * Kill the child with SIGTERM, escalating to SIGKILL after a grace period.
 * Idempotent: a no-op if a kill escalation is already in progress.
 */
function killChildGradually(child, state) {
  if (state.killTimer) return;
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }, KILL_ESCALATION_MS);
  state.assign({ killTimer: timer });
}

function attachAbortHandling(child, abortController, state) {
  const onAbort = () => killChildGradually(child, state);
  state.assign({ onAbort });
  abortController?.signal?.addEventListener('abort', onAbort);
}

function writePromptToStdin(child, prompt) {
  try {
    if (child.stdin) child.stdin.end(prompt ?? '');
  } catch { /* ignore */ }
}

function attachStdoutReader(child, state) {
  const rl = readline.createInterface({ input: child.stdout });
  state.assign({ rl });
  rl.on('line', (line) => handleCliStdoutLine(line, state));
}

function handleCliStdoutLine(line, state) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  try {
    if (!parsed || typeof parsed.type !== 'string') return;
    state.assign({ receivedJsonEvent: true });
    if (state.resume && parsed?.type === 'thread.started' && String(parsed.thread_id).toLowerCase() !== state.resume.toLowerCase()) {
      const error = new Error(`Codex resumed unexpected thread ${parsed.thread_id}; requested ${state.resume}`);
      error.code = 'CODEX_RESUME_MISMATCH';
      try { state.child.kill('SIGKILL'); } catch { /* Child may have exited. */ }
      throw error;
    }
    const mapped = state.mapper.map(parsed);
    if (mapped.length > 0) state.pushEvents(mapped);
  } catch (error) {
    state.failWith(error);
  }
}

function attachStderrReader(child, state) {
  if (!child.stderr) return;
  child.stderr.on('data', (chunk) => {
    if (state.error || state.ended) return;
    state.assign({ stderrBuffer: state.stderrBuffer + chunk.toString() });
  });
}

function attachProcessLifecycleHandlers(child, state, options) {
  child.on('error', (error) => {
    if (error?.code === 'ENOENT') {
      state.failWith(makeCliNotFoundError());
      return;
    }
    state.failWith(error);
  });

  // Exit vs close contract (Node): 'exit' only means the process terminated —
  // its stdio streams may stay open afterwards (e.g. a grandchild that
  // inherited the pipe, or output that is still in flight). The completion
  // boundary is stream 'end'/'close', so classification and finalization must
  // wait for the streams to drain: a final answer or a resume-miss diagnostic
  // written after 'exit' is real output and must never be dropped or misread.
  child.on('exit', (code) => handleExitAfterDrain(code, state, child, options));
}

function handleExitAfterDrain(code, state, child, options) {
  if (state.exitHandled) return;
  state.assign({ exitHandled: true });
  if (state.error) return handleChildExit(code, state);
  const streams = [child.stdout, child.stderr].filter(
    (stream) => stream && !stream.readableEnded && !stream.destroyed,
  );
  if (streams.length === 0) return handleChildExit(code, state);
  const graceMs = resolveDrainGraceMs(options);
  const settle = () => {
    if (state.drainGraceTimer) {
      clearTimeout(state.drainGraceTimer);
      state.assign({ drainGraceTimer: null });
    }
    handleChildExit(code, state);
  };
  // Hang guard: bound the drain so a stream that never closes (a grandchild
  // holding the pipe) cannot wedge the generator past the grace period.
  if (graceMs > 0) {
    state.assign({ drainGraceTimer: setTimeout(settle, graceMs) });
  }
  Promise.all(streams.map(waitForEndOrClose)).then(settle);
}

function waitForEndOrClose(stream) {
  return new Promise((resolve) => {
    stream.once('end', resolve);
    stream.once('close', resolve);
  });
}

function makeCliNotFoundError() {
  const error = new Error('Codex CLI not found. Install it (`npm i -g @openai/codex@latest`), run `codex login`, and make sure `codex` is on PATH.');
  error.code = 'CODEX_CLI_NOT_FOUND';
  return error;
}

function handleChildExit(code, state) {
  state.markEnded();
  if (code !== 0 && !state.error) {
    state.failWith(makeExitErrorFor(code, state));
  } else if (!state.error) {
    finalizeMappedEvents(state);
  }
  state.tickWaiter();
}

function makeExitErrorFor(code, state) {
  const { resume, stderrBuffer } = state;
  if (resume && !state.abortController?.signal?.aborted && !state.receivedJsonEvent) {
    if (isUnsupportedResumeSubcommand(stderrBuffer)) return makeUnsupportedResumeError(stderrBuffer);
    if (isResumeMissStderr(stderrBuffer)) return makeResumeMissError(stderrBuffer);
  }
  return makeCliExitError(code, stderrBuffer, resume);
}

const RESUME_MISS_PATTERN = /no rollout found for thread id|thread\/resume failed|thread not found/i;
const UNSUPPORTED_RESUME_PATTERN = /unrecognized subcommand ['"]?resume|unexpected argument ['"]?resume/i;

function isResumeMissStderr(stderr) {
  return RESUME_MISS_PATTERN.test(stderr);
}

function isUnsupportedResumeSubcommand(stderr) {
  return UNSUPPORTED_RESUME_PATTERN.test(stderr);
}

function makeResumeMissError(stderrBuffer) {
  const error = new Error(stderrBuffer.trim() || 'Codex thread could not be restored (no rollout found)');
  error.code = 'CODEX_RESUME_NOT_FOUND';
  return error;
}

function makeUnsupportedResumeError(stderrBuffer) {
  const stderrSuffix = stderrBuffer.trim() ? `\n\n${stderrBuffer.trim()}` : '';
  const error = new Error(
    'The installed Codex CLI does not support `codex exec resume` (requires >= 0.124.0). '
    + `Upgrade with \`npm i -g @openai/codex@latest\`, run \`codex login\`, and try again.${stderrSuffix}`,
  );
  error.code = 'CODEX_CLI_EXIT';
  return error;
}

function makeCliExitError(code, stderrBuffer, resumeThreadId) {
  const stderrTrimmed = stderrBuffer.trim();
  const message = stderrTrimmed.length > 0
    ? annotateResumeThread(stderrTrimmed, resumeThreadId)
    : `Codex CLI exited with code ${code}${resumeThreadId ? ` (thread ${resumeThreadId})` : ''}`;
  const error = new Error(message);
  error.code = 'CODEX_CLI_EXIT';
  error.exitCode = code;
  return error;
}

// A permanent resume failure that misses the miss patterns must still be
// diagnosable, so the attempted thread id travels with the error message.
function annotateResumeThread(message, resumeThreadId) {
  if (!resumeThreadId || message.includes(resumeThreadId)) return message;
  return `${message} (thread ${resumeThreadId})`;
}

function finalizeMappedEvents(state) {
  try {
    const events = state.mapper.finalize();
    if (events.length > 0) state.pushEvents(events);
  } catch { /* ignore */ }
}

/**
 * Start the startup (first-event) timeout. A no-op when `startupTimeoutMs`
 * is 0 (escape hatch) or falsy.
 */
function startStartupTimeoutTimer(child, state, startupTimeoutMs) {
  if (!startupTimeoutMs) return;
  state.assign({
    startupTimer: setTimeout(() => onStartupTimeout(state, child, startupTimeoutMs), startupTimeoutMs),
  });
}

function onStartupTimeout(state, child, startupTimeoutMs) {
  if (state.receivedFirstEvent || state.ended || state.error) return;
  killChildGradually(child, state);
  state.failWith(makeStartupTimeoutError(startupTimeoutMs));
}

function makeStartupTimeoutError(startupTimeoutMs) {
  const seconds = Math.round(startupTimeoutMs / 1000);
  const error = new Error(
    `Codex CLI produced no output within ${seconds}s. Ensure the Codex CLI is installed `
    + '(`npm i -g @openai/codex@latest`), authenticated (`codex login`), and not blocked by the OS.',
  );
  error.code = 'CODEX_CLI_STARTUP_TIMEOUT';
  return error;
}

async function *drainCliEvents(state) {
  while (true) {
    if (state.error) throw state.error;
    if (state.pending.length > 0) {
      yield state.pending.shift();
      continue;
    }
    if (state.ended) break;
    await new Promise((resolve, reject) => {
      state.assign({ resolveNext: resolve, rejectAll: reject });
    });
  }
  if (state.error) throw state.error;
}

function cleanupCli(abortController, state) {
  if (state.onAbort) {
    abortController?.signal?.removeEventListener('abort', state.onAbort);
  }
  if (state.killTimer) clearTimeout(state.killTimer);
  if (state.startupTimer) clearTimeout(state.startupTimer);
  if (state.drainGraceTimer) clearTimeout(state.drainGraceTimer);
  try { state.rl?.close(); } catch { /* ignore */ }
}
