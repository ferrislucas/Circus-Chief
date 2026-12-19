import { describe, it, expect } from 'vitest';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { CodexAdapter } from './CodexAdapter.js';

const id = '550e8400-e29b-41d4-a716-446655440000';

describe('Codex native continuation', () => {
  it('spawns resume with the current sandbox and sends only the new message', async () => {
    let invocation;
    let stdin = '';
    const spawnCodexProcess = options => {
      invocation = options;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on('data', chunk => { stdin += chunk; });
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.end(`${JSON.stringify({ type: 'thread.started', thread_id: id })}\n`);
        child.stderr.end();
        setImmediate(() => child.emit('exit', 0));
      });
      return child;
    };
    const adapter = new CodexAdapter({ spawnCodexProcess, probeCodexVersion: async () => '0.124.0' });
    for await (const _event of adapter.execute({ prompt: 'new message', options: { model: 'gpt-test', resume: id, sandboxMode: 'read-only', systemPrompt: 'must not be repeated', effortLevel: 'high', env: { OPENAI_API_KEY: 'test-key' }, mcpServers: { local: { command: 'example', env: { TOKEN: 'secret' } } } } })) { /* drain */ }
    expect(invocation.args).toEqual(expect.arrayContaining(['resume', '-c', 'sandbox_mode=read-only', 'approval_policy=never', id, '-']));
    expect(invocation.args).not.toContain('--sandbox');
    expect(invocation.args).toContain('model_reasoning_effort=high');
    expect(invocation.args).toContain('mcp_servers.local.command="example"');
    expect(invocation.env.OPENAI_API_KEY).toBe('test-key');
    expect(Object.values(invocation.env)).toContain('secret');
    expect(stdin).toBe('new message');
  });
});

describe('Codex resume failure boundaries', () => {
  it.each(['no rollout found for thread id', 'thread/resume failed', 'thread not found'])(
    'classifies a pre-event missing thread: %s', async stderr => {
      const spawnCodexProcess = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.kill = () => {};
        setImmediate(() => {
          child.stdout.end();
          child.stderr.end(stderr);
          setImmediate(() => child.emit('exit', 1));
        });
        return child;
      };
      const adapter = new CodexAdapter({ spawnCodexProcess, probeCodexVersion: async () => '0.124.0' });
      const consume = async () => {
        for await (const _event of adapter.execute({ prompt: 'continue', options: { model: 'gpt-test', resume: id } })) { /* drain */ }
      };
      await expect(consume()).rejects.toMatchObject({ code: 'CODEX_RESUME_NOT_FOUND' });
    },
  );
});

describe('Codex resume version floor', () => {
  it.each(['0.123.9', '0.124.0', '0.160.0'])('checks version %s before resume', async version => {
    const adapter = new CodexAdapter({ probeCodexVersion: async () => version, spawnCodexProcess: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
      setImmediate(() => { child.stdout.end(`${JSON.stringify({ type: 'thread.started', thread_id: id })}\n`); child.stderr.end(); setImmediate(() => child.emit('exit', 0)); });
      return child;
    } });
    const consume = async () => { for await (const _event of adapter.execute({ prompt: 'next', options: { model: 'test', resume: id } })) { /* drain */ } };
    if (version === '0.123.9') await expect(consume()).rejects.toThrow(/0\.124\.0.*npm i -g @openai\/codex@latest/);
    else await expect(consume()).resolves.toBeUndefined();
  });
});

describe('resume error isolation', () => {
  const run = async ({ resume = id, event, stderr = 'thread not found' }) => {
    const spawnCodexProcess = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
      setImmediate(() => {
        child.stdout.end(event ? `${JSON.stringify(event)}\n` : '');
        child.stderr.end(stderr); setImmediate(() => child.emit('exit', 1));
      });
      return child;
    };
    const adapter = new CodexAdapter({ spawnCodexProcess, probeCodexVersion: async () => '0.160.0' });
    for await (const _event of adapter.execute({ prompt: 'next', options: { model: 'test', resume } })) { /* drain */ }
  };
  it('does not treat an unmapped event followed by a miss as a resume miss', async () => {
    await expect(run({ event: { type: 'unknown.event' } })).rejects.toMatchObject({ code: 'CODEX_CLI_EXIT' });
  });
  it('does not treat a fresh failure as a resume miss', async () => {
    await expect(run({ resume: null })).rejects.toMatchObject({ code: 'CODEX_CLI_EXIT' });
  });
  it('includes the requested thread in an unknown pre-event error', async () => {
    await expect(run({ stderr: 'unexpected failure' })).rejects.toThrow(id);
  });
  it('rejects a different reported thread before yielding it', async () => {
    await expect(run({ event: { type: 'thread.started', thread_id: '550e8400-e29b-41d4-a716-446655440001' } })).rejects.toMatchObject({ code: 'CODEX_RESUME_MISMATCH' });
  });
});

describe('CLI upgrade', () => {
  it('resumes the same thread after the version becomes supported', async () => {
    let version = '0.123.9';
    const invocations = [];
    const adapter = new CodexAdapter({ probeCodexVersion: async () => version, spawnCodexProcess: options => {
      invocations.push(options.args);
      const child = new EventEmitter();
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
      setImmediate(() => { child.stdout.end(`${JSON.stringify({ type: 'thread.started', thread_id: id })}\n`); child.stderr.end(); setImmediate(() => child.emit('exit', 0)); });
      return child;
    } });
    const consume = async () => { for await (const _event of adapter.execute({ prompt: 'next', options: { model: 'test', resume: id } })) { /* drain */ } };
    await expect(consume()).rejects.toMatchObject({ code: 'CODEX_CLI_TOO_OLD' });
    expect(invocations).toHaveLength(0);
    version = '0.124.0';
    await consume();
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toContain(id);
  });
});

it('waits for stdout to drain before classifying an exit as a missing thread', async () => {
  const spawnCodexProcess = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    setImmediate(() => {
      child.stderr.end('thread not found');
      child.emit('exit', 1);
      setImmediate(() => child.stdout.end(`${JSON.stringify({ type: 'unknown.event' })}\n`));
    });
    return child;
  };
  const adapter = new CodexAdapter({ spawnCodexProcess, probeCodexVersion: async () => '0.160.0' });
  const consume = async () => { for await (const _event of adapter.execute({ prompt: 'next', options: { model: 'test', resume: id } })) { /* drain */ } };
  await expect(consume()).rejects.toMatchObject({ code: 'CODEX_CLI_EXIT' });
});

it('waits for a late mismatching thread after successful process exit', async () => {
  const adapter = new CodexAdapter({ probeCodexVersion: async () => '0.160.0', spawnCodexProcess: () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    setImmediate(() => {
      child.emit('exit', 0);
      setImmediate(() => { child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: '550e8400-e29b-41d4-a716-446655440001' })); child.stderr.end(); });
    });
    return child;
  } });
  const consume = async () => { for await (const _event of adapter.execute({ prompt: 'next', options: { model: 'test', resume: id } })) { /* drain */ } };
  await expect(consume()).rejects.toMatchObject({ code: 'CODEX_RESUME_MISMATCH' });
});

it('passes current resume instructions with the current turn', async () => {
  let invocation; let stdin = '';
  const adapter = new CodexAdapter({ probeCodexVersion: async () => '0.160.0', spawnCodexProcess: options => {
    invocation = options;
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    child.stdin.on('data', chunk => { stdin += chunk; });
    setImmediate(() => { child.stdout.end(`${JSON.stringify({ type: 'thread.started', thread_id: id })}\n`); child.stderr.end(); setImmediate(() => child.emit('exit', 0)); });
    return child;
  } });
  for await (const _event of adapter.execute({ prompt: 'arguments', options: { model: 'test', resume: id, resumeInstructions: 'skill body' } })) { /* drain */ }
  expect(invocation.args).toContain(id);
  expect(stdin).toContain('skill body');
  expect(stdin).toContain('arguments');
});

it('drains late assistant and terminal events after exit, including a final unterminated line', async () => {
  const adapter = new CodexAdapter({ probeCodexVersion: async () => '0.160.0', spawnCodexProcess: () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    setImmediate(() => {
      child.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: id })}\n`);
      child.emit('exit', 0);
      setImmediate(() => {
        child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: 'late answer' } })}\n`);
        child.stdout.end(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }));
        child.stderr.end();
      });
    });
    return child;
  } });
  const events = [];
  for await (const event of adapter.execute({ prompt: 'next', options: { model: 'test', resume: id } })) events.push(event);
  expect(events.filter(event => event.type === 'assistant')).toHaveLength(1);
  expect(events.find(event => event.type === 'assistant').message.content[0].text).toBe('late answer');
  expect(events.filter(event => event.type === 'result')).toEqual([{ type: 'result', subtype: 'success', usage: { input_tokens: 12, output_tokens: 4 } }]);
});

it('uses late stderr and a late event when classifying a failed resume', async () => {
  const adapter = new CodexAdapter({ probeCodexVersion: async () => '0.160.0', spawnCodexProcess: () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    setImmediate(() => {
      child.emit('exit', 1);
      setImmediate(() => {
        child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: id }));
        child.stderr.end('thread not found: late diagnostic');
      });
    });
    return child;
  } });
  const consume = async () => { for await (const _event of adapter.execute({ prompt: 'next', options: { model: 'test', resume: id } })) { /* drain */ } };
  await expect(consume()).rejects.toMatchObject({ code: 'CODEX_CLI_EXIT', message: 'thread not found: late diagnostic' });
});
