import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CodexAdapter } from '../agents/adapters/CodexAdapter.js';
import { callCodexSummary } from './summaryCodexClient.js';

const codexAvailable = spawnSync('codex', ['--version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!codexAvailable)('Codex CLI configuration compatibility', () => {
  it('reaches authentication for a session using reasoning options', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'circuschief-codex-test-'));
    try {
      const adapter = new CodexAdapter();
      const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: home };
      await expect(async () => {
        for await (const event of adapter.execute({
          prompt: 'Check',
          options: {
            cwd: home, env, model: 'gpt-5.4-mini', effortLevel: 'high',
            sandboxMode: 'read-only', abortController: { signal: AbortSignal.timeout(10000) },
          },
        })) void event;
      }).rejects.toThrow(/not logged in/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('reaches authentication for a summary', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'circuschief-codex-test-'));
    try {
      await expect(callCodexSummary({
        prompt: 'Check', model: 'gpt-5.4-mini', jsonSchema: { type: 'object' }, timeoutMs: 10000,
      }, {
        env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home },
      })).rejects.toMatchObject({ code: 'CODEX_SUMMARY_AUTHENTICATION' });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
