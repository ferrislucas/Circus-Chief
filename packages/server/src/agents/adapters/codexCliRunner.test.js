import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough, Readable } from 'stream';
import { executeCodexCli } from './codexCliRunner.js';

function createMockChild() {
  const child = new EventEmitter();
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = vi.fn();
  child.stdin = { end: vi.fn() };
  return child;
}

/**
 * A mock child whose stdio are real duplex streams, so tests can write() and
 * end() them *after* the process has exited — mirroring Node's contract that
 * stdio may outlive the 'exit' event.
 */
function createPassThroughChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = vi.fn();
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
    // The exit handler drains stdio before classifying; close the mock streams
    // the way a real child's stdio closes when the process completes.
    child.stdout.push(null);
    child.stderr.push(null);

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
    child.stdout.push(null);
    child.stderr.push(null);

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
    child.stdout.push(null);
    child.stderr.push(null);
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
    child.stdout.push(null);
    child.stderr.push(null);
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
    child.stdout.push(null);
    child.stderr.push(null);
    await assertion;
  });

  it.each([false, true])('rejects a mismatching thread, including after exit: %s', async (exitFirst) => {
    const child = createMockChild();
    const other = 'abcdefab-e89b-42d3-a456-426614174000';
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { resume: THREAD_ID, startupTimeoutMs: 0 }));
    const assertion = expect(result).rejects.toMatchObject({ code: 'CODEX_RESUME_MISMATCH', message: expect.stringContaining(other) });
    if (exitFirst) child.emit('exit', 0);
    emitLine(child, { type: 'thread.started', thread_id: other });
    if (!exitFirst) child.emit('exit', 0);
    child.stdout.push(null); child.stderr.push(null);
    await assertion;
    const error = await result.catch(e => e);
    expect(error.message).toContain(THREAD_ID);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('accepts a matching thread id case-insensitively', async () => {
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { resume: THREAD_ID, startupTimeoutMs: 0 }));
    emitLine(child, { type: 'thread.started', thread_id: THREAD_ID.toUpperCase() });
    child.emit('exit', 0); child.stdout.push(null); child.stderr.push(null);
    await expect(result).resolves.toBeDefined();
  });

  it('classifies a resume miss after a typeless JSON line', async () => {
    const child = createMockChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, { resume: THREAD_ID, startupTimeoutMs: 0 }));
    const assertion = expect(result).rejects.toMatchObject({ code: 'CODEX_RESUME_NOT_FOUND' });
    emitLine(child, { msg: 'warn: deprecated option' });
    child.stderr.push('no rollout found for thread id 123e4567');
    child.emit('exit', 1); child.stdout.push(null); child.stderr.push(null);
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
    child.stdout.push(null);
    child.stderr.push(null);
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
    child.stdout.push(null);
    child.stderr.push(null);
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
    child.stdout.push(null);
    child.stderr.push(null);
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
    child.stdout.push(null);
    child.stderr.push(null);
    const error = await result.catch(e => e);
    expect(error.code).toBe('CODEX_CLI_EXIT');
    expect(error.code).not.toBe('CODEX_RESUME_NOT_FOUND');
  });
});

describe('stream drain before classification', () => {
  // Deterministic late-stream coverage (ported from the deleted
  // codexNativeResume.test.js): the process exits before its final stdout /
  // stderr bytes arrive, exactly as Node's child-process lifecycle permits.

  it('yields a final answer and usage that arrive after process exit on a resume', async () => {
    const child = createPassThroughChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, {
      model: 'gpt',
      resume: 'thread-1',
      startupTimeoutMs: 0,
    }));
    child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' })}\n`);
    child.emit('exit', 0);
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: 'late answer' } })}\n`);
      // Unterminated final line: flushes only when the stream ends.
      child.stdout.end(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }));
      child.stderr.end();
    });
    const events = await result;
    const assistants = events.filter((e) => e.type === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].message.content[0].text).toBe('late answer');
    expect(events.filter((e) => e.type === 'result')).toEqual([
      { type: 'result', subtype: 'success', usage: { input_tokens: 12, output_tokens: 4 } },
    ]);
  });

  it('yields a final answer that arrives after process exit on a fresh thread', async () => {
    const child = createPassThroughChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, {
      model: 'gpt',
      startupTimeoutMs: 0,
    }));
    child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' })}\n`);
    child.emit('exit', 0);
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: 'late fresh answer' } })}\n`);
      child.stdout.end(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }));
      child.stderr.end();
    });
    const events = await result;
    const assistants = events.filter((e) => e.type === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].message.content[0].text).toBe('late fresh answer');
    expect(events.filter((e) => e.type === 'result')).toEqual([
      { type: 'result', subtype: 'success', usage: { input_tokens: 5, output_tokens: 2 } },
    ]);
  });

  it('classifies a missing-thread diagnostic that lands after exit as CODEX_RESUME_NOT_FOUND', async () => {
    const child = createPassThroughChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, {
      model: 'gpt',
      resume: 'thread-1',
      startupTimeoutMs: 0,
    }));
    child.emit('exit', 1);
    setImmediate(() => {
      child.stderr.end('no rollout found for thread id thread-1');
      child.stdout.end();
    });
    await expect(result).rejects.toMatchObject({ code: 'CODEX_RESUME_NOT_FOUND' });
  });

  it('does not treat a late stdout event after an early stderr match as a resume miss', async () => {
    const child = createPassThroughChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, {
      model: 'gpt',
      resume: 'thread-1',
      startupTimeoutMs: 0,
    }));
    child.stderr.end('thread not found');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('exit', 1);
    setImmediate(() => {
      child.stdout.end(`${JSON.stringify({ type: 'unknown.event' })}\n`);
    });
    await expect(result).rejects.toMatchObject({ code: 'CODEX_CLI_EXIT' });
  });

  it('classifies a failed resume with late stderr and a late event', async () => {
    const child = createPassThroughChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, {
      model: 'gpt',
      resume: 'thread-1',
      startupTimeoutMs: 0,
    }));
    child.emit('exit', 1);
    setImmediate(() => {
      child.stdout.end(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' })}\n`);
      child.stderr.end('thread not found: late diagnostic');
    });
    await expect(result).rejects.toMatchObject({
      code: 'CODEX_CLI_EXIT',
      message: expect.stringContaining('thread not found: late diagnostic'),
    });
  });

  it('does not hang when a stream stays open after exit', async () => {
    const child = createPassThroughChild();
    const result = collectEvents(executeCodexCli(child, { prompt: 'Hi' }, {
      model: 'gpt',
      startupTimeoutMs: 0,
      streamDrainGraceMs: 50,
    }));
    child.emit('exit', 0);
    setTimeout(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: 'grace answer' } })}\n`);
    }, 5);
    // Neither stream is ever ended: the grace period must end the generator.
    const events = await result;
    expect(events.some((e) => e.type === 'system')).toBe(true);
    const assistants = events.filter((e) => e.type === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0].message.content[0].text).toBe('grace answer');
  });
});

describe('resume prompt composition (FR-27)', () => {
  const RESUME_ID = '123e4567-e89b-42d3-a456-426614174000';

  // Complete a successful run the way a real child completes: thread.started,
  // process exit, then stdio closes.
  function completeSuccessfully(child) {
    child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: RESUME_ID })}\n`);
    child.emit('exit', 0);
    child.stdout.end();
    child.stderr.end();
  }

  function captureStdin(child) {
    const captured = { stdin: '' };
    child.stdin.on('data', (chunk) => { captured.stdin += chunk.toString(); });
    return captured;
  }

  it('a native resume writes the compact resume instructions and the turn to stdin, never the full preamble', async () => {
    const child = createPassThroughChild();
    const captured = captureStdin(child);
    const result = collectEvents(executeCodexCli(child, { prompt: 'next turn' }, {
      model: 'gpt',
      resume: RESUME_ID,
      startupTimeoutMs: 0,
      systemPrompt: 'FULL PREAMBLE: POST /canvas and /sessions instructions',
      resumeInstructions: 'PROJECT INSTRUCTIONS',
    }));
    completeSuccessfully(child);
    await result;
    expect(captured.stdin).toContain('PROJECT INSTRUCTIONS');
    expect(captured.stdin).toContain('next turn');
    expect(captured.stdin).not.toContain('FULL PREAMBLE');
  });

  it('a native resume without resumeInstructions writes only the new message', async () => {
    const child = createPassThroughChild();
    const captured = captureStdin(child);
    const result = collectEvents(executeCodexCli(child, { prompt: 'next turn' }, {
      model: 'gpt',
      resume: RESUME_ID,
      startupTimeoutMs: 0,
      systemPrompt: 'must not be repeated',
    }));
    completeSuccessfully(child);
    await result;
    expect(captured.stdin).toBe('next turn');
  });

  it('a fresh-thread turn writes the full preamble', async () => {
    const child = createPassThroughChild();
    const captured = captureStdin(child);
    const result = collectEvents(executeCodexCli(child, { prompt: 'first turn' }, {
      model: 'gpt',
      startupTimeoutMs: 0,
      systemPrompt: 'THE PREAMBLE',
    }));
    completeSuccessfully(child);
    await result;
    expect(captured.stdin).toContain('SYSTEM PROMPT:');
    expect(captured.stdin).toContain('THE PREAMBLE');
    expect(captured.stdin).toContain('first turn');
  });
});
