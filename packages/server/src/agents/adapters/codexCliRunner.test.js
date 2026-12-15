import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { Readable } from 'stream';
import { executeCodexCli } from './codexCliRunner.js';

function createMockChild() {
  const child = new EventEmitter();
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = vi.fn();
  child.stdin = { end: vi.fn() };
  return child;
}

function emitLine(child, jsonObj) {
  child.stdout.push(`${JSON.stringify(jsonObj)}\n`);
}

async function collectEvents(generator) {
  const events = [];
  for await (const event of generator) {
    events.push(event);
  }
  return events;
}

describe('codexCliRunner startup timeout', () => {
  let child;
  let markCliUnavailable;

  beforeEach(() => {
    vi.useFakeTimers();
    child = createMockChild();
    markCliUnavailable = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('hang: throws CODEX_CLI_STARTUP_TIMEOUT and kills the child when no mapped event arrives', async () => {
    const gen = executeCodexCli(
      child,
      { prompt: 'Hi' },
      { model: 'gpt-5-codex', startupTimeoutMs: 50 },
      markCliUnavailable,
    );

    const resultPromise = collectEvents(gen);
    // Attach the rejection expectation before advancing timers so the
    // rejection is never briefly "unhandled" from Node's perspective.
    const assertion = expect(resultPromise).rejects.toMatchObject({ code: 'CODEX_CLI_STARTUP_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(50);

    await assertion;
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('healthy: no timeout fires once a mapped event is received before the window elapses', async () => {
    const gen = executeCodexCli(
      child,
      { prompt: 'Hi' },
      { model: 'gpt-5-codex', startupTimeoutMs: 50 },
      markCliUnavailable,
    );

    const resultPromise = collectEvents(gen);
    // Emit the first mapped event before the startup timer fires.
    await vi.advanceTimersByTimeAsync(10);
    emitLine(child, { type: 'thread.started', thread_id: 'thread-1' });
    await vi.advanceTimersByTimeAsync(5);
    child.emit('exit', 0);

    // Let the remainder of the startup window elapse with no timeout thrown.
    await vi.advanceTimersByTimeAsync(100);

    const events = await resultPromise;
    expect(child.kill).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'system')).toBe(true);
  });

  it('abort wins: aborting before the startup timer fires does not surface CODEX_CLI_STARTUP_TIMEOUT', async () => {
    const controller = new AbortController();
    const gen = executeCodexCli(
      child,
      { prompt: 'Hi' },
      { model: 'gpt-5-codex', startupTimeoutMs: 50, abortController: controller },
      markCliUnavailable,
    );

    const resultPromise = collectEvents(gen);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    // Simulate the child exiting in response to the SIGTERM from the abort handler.
    child.emit('exit', 0);

    // Advance well past the startup window; the timer must have been cleared.
    await vi.advanceTimersByTimeAsync(100);

    await expect(resultPromise).resolves.toBeDefined();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('abort escalation: SIGTERM first, SIGKILL after the grace period, silence after exit', async () => {
    const controller = new AbortController();
    const gen = executeCodexCli(
      child,
      { prompt: 'Hi' },
      { model: 'gpt-5-codex', startupTimeoutMs: 0, abortController: controller },
      markCliUnavailable,
    );

    const resultPromise = collectEvents(gen);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');

    // The grace period elapsing with no child exit escalates exactly once.
    await vi.advanceTimersByTimeAsync(2000);
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(child.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');

    // Settling the child ends the generator and clears timers/listeners.
    child.emit('exit', 0);
    await expect(resultPromise).resolves.toBeDefined();
    await vi.advanceTimersByTimeAsync(10000);
    expect(child.kill).toHaveBeenCalledTimes(2);
  });

  it('disabled: startupTimeoutMs 0 never schedules a timeout', async () => {
    const gen = executeCodexCli(
      child,
      { prompt: 'Hi' },
      { model: 'gpt-5-codex', startupTimeoutMs: 0 },
      markCliUnavailable,
    );

    const resultPromise = collectEvents(gen);
    // Advance far beyond the default 30s window with no mapped event or exit.
    await vi.advanceTimersByTimeAsync(60000);
    expect(child.kill).not.toHaveBeenCalled();

    // Clean up the still-pending generator by ending the child.
    child.emit('exit', 0);
    await expect(resultPromise).resolves.toBeDefined();
  });
});

describe('Codex resume misses', () => {
  const THREAD_ID = '123e4567-e89b-42d3-a456-426614174000';

  it.each([
    'no rollout found for thread id 123e4567',
    'thread/resume failed: connection closed unexpectedly',
    `thread not found: ${THREAD_ID}`,
  ])('classifies a pre-event resume miss from stderr alone: %s', async (stderr) => {
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { model: 'gpt', resume: THREAD_ID, startupTimeoutMs: 0 }));
    const assertion = expect(result).rejects.toMatchObject({ code: 'CODEX_RESUME_NOT_FOUND' });
    child.stderr.push(stderr);
    await new Promise(resolve => setImmediate(resolve));
    child.emit('exit', 1);
    await assertion;
  });

  it('reports CODEX_CLI_EXIT with the attempted thread id for an unmapped resume exit failure', async () => {
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { model: 'gpt', resume: THREAD_ID, startupTimeoutMs: 0 }));
    const assertion = expect(result).rejects.toMatchObject({
      code: 'CODEX_CLI_EXIT',
      message: expect.stringContaining(THREAD_ID),
    });
    child.stderr.push('fatal: something else went wrong');
    await new Promise(resolve => setImmediate(resolve));
    child.emit('exit', 1);
    await assertion;
  });

  it.each([
    "error: unrecognized subcommand 'resume'",
    "error: unexpected argument 'resume' found",
  ])('instructs a CLI upgrade when the CLI lacks exec resume: %s', async (stderr) => {
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { model: 'gpt', resume: THREAD_ID, startupTimeoutMs: 0 }));
    child.stderr.push(stderr);
    await new Promise(resolve => setImmediate(resolve));
    child.emit('exit', 1);
    const error = await result.catch(e => e);
    expect(error.code).toBe('CODEX_CLI_EXIT');
    expect(error.message).toContain('>= 0.124.0');
    expect(error.message).toContain('npm i -g @openai/codex@latest');
  });

  it('keeps CODEX_CLI_EXIT when a JSON event already arrived before the non-zero exit', async () => {
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { model: 'gpt', resume: THREAD_ID, startupTimeoutMs: 0 }));
    const assertion = expect(result).rejects.toMatchObject({ code: 'CODEX_CLI_EXIT' });
    emitLine(child, { type: 'thread.started', thread_id: THREAD_ID });
    child.stderr.push('no rollout found for thread id 123e4567');
    await new Promise(resolve => setImmediate(resolve));
    child.emit('exit', 1);
    await assertion;
  });

  it('does not classify an aborted run as a resume miss', async () => {
    const controller = new AbortController();
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { model: 'gpt', resume: THREAD_ID, startupTimeoutMs: 0, abortController: controller }));
    controller.abort();
    child.stderr.push('no rollout found for thread id 123e4567');
    await new Promise(resolve => setImmediate(resolve));
    child.emit('exit', 143);
    const error = await result.catch(e => e);
    expect(error.code).toBe('CODEX_CLI_EXIT');
    expect(error.code).not.toBe('CODEX_RESUME_NOT_FOUND');
  });
});
