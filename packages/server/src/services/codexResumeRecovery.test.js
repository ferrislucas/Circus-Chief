import { describe, expect, it, vi } from 'vitest';
import { executeWithCodexResumeRecovery } from './codexResumeRecovery.js';

describe('Codex resume recovery', () => {
  it('clears, notifies and retries once with replay context', async () => {
    const calls = [];
    const query = { prompt: 'next', options: { resume: 'thread', model: 'model' } };
    const execute = vi.fn(async params => {
      calls.push(params.options.resume ? 'resume' : 'retry');
      if (params.options.resume) throw Object.assign(new Error('missing'), { code: 'CODEX_RESUME_NOT_FOUND' });
      expect(params).toEqual({ prompt: 'history next', options: { model: 'model' } });
      return 'ok';
    });
    const result = await executeWithCodexResumeRecovery({ query, controller: new AbortController(), execute,
      clear: () => calls.push('clear'), notify: () => calls.push('notify'), replay: () => 'history ' });
    expect(result).toBe('ok');
    expect(calls).toEqual(['resume', 'clear', 'notify', 'retry']);
  });
});

it('never retries unrelated failures or a cancelled miss', async () => {
  for (const [code, aborted] of [['CODEX_CLI_EXIT', false], ['CODEX_CLI_TOO_OLD', false], ['CODEX_RESUME_NOT_FOUND', true]]) {
    const controller = new AbortController();
    if (aborted) controller.abort();
    const error = Object.assign(new Error(code), { code });
    const execute = vi.fn().mockRejectedValue(error);
    const clear = vi.fn(); const notify = vi.fn();
    await expect(executeWithCodexResumeRecovery({ query: { prompt: 'next', options: { resume: 'thread' } }, controller, execute, clear, notify, replay: () => '' })).rejects.toBe(error);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
  }
});

it('surfaces a failed retry without retrying again', async () => {
  const miss = Object.assign(new Error('missing'), { code: 'CODEX_RESUME_NOT_FOUND' });
  const execute = vi.fn().mockRejectedValue(miss);
  await expect(executeWithCodexResumeRecovery({ query: { prompt: 'next', options: { resume: 'thread' } }, controller: new AbortController(), execute, clear: () => {}, notify: () => {}, replay: () => 'history ' })).rejects.toBe(miss);
  expect(execute).toHaveBeenCalledTimes(2);
});
