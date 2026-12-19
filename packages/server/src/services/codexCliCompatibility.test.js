import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexAdapter } from '../agents/adapters/CodexAdapter.js';
import { createCodexSpawner } from './codexSpawnHelper.js';
import { callCodexSummary } from './summaryCodexClient.js';

const codexAvailable = spawnSync('codex', ['--version'], { stdio: 'ignore' }).status === 0;

// A thread.started event proves the real CLI accepted its arguments and config.
// Stop there: unauthenticated CLI versions differ in whether they fail locally
// or retry a remote request, neither of which is needed for this check.
function observeStartup() {
  let started = false;
  let output = '';
  const spawn = createCodexSpawner();
  return {
    spawn(options) {
      const child = spawn(options);
      child.stdout.on('data', (chunk) => {
        output += chunk.toString();
        if (output.includes('"type":"thread.started"')) {
          started = true;
          child.kill();
        }
      });
      return child;
    },
    get started() { return started; },
  };
}

async function startSession(home, env, spawn) {
  const adapter = new CodexAdapter({ spawnCodexProcess: spawn });
  try {
    for await (const event of adapter.execute({
      prompt: 'Check',
      options: {
        cwd: home, env, model: 'gpt-5.4-mini', effortLevel: 'high',
        sandboxMode: 'read-only', abortController: { signal: AbortSignal.timeout(8000) },
      },
    })) void event;
  } catch { /* The observer terminates the CLI after startup. */ }
}

describe.skipIf(!codexAvailable)('Codex CLI configuration compatibility', () => {
  it.each(['session', 'summary'])('accepts configuration for a %s', async (kind) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'circuschief-codex-test-'));
    const observer = observeStartup();
    const env = {
      PATH: process.env.PATH, HOME: home, CODEX_HOME: home,
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '',
    };
    try {
      if (kind === 'session') {
        await startSession(home, env, observer.spawn);
      } else {
        await callCodexSummary({
          prompt: 'Check', model: 'gpt-5.4-mini', jsonSchema: { type: 'object' }, timeoutMs: 8000,
        }, { env, spawn: observer.spawn }).catch(() => {});
      }
      expect(observer.started).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 12000);
});
