import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { CodexAdapter } from './CodexAdapter.js';
import { CodexAppServerMeter, _setActiveCodexAppServerMeterForTests } from '../../services/codexAppServerMeter.js';

describe('CodexAdapter rollout-tail watcher selection', () => {
  const observer = () => {};

  function adapterWith(observerFn = observer) {
    return new CodexAdapter({ allowanceObserver: observerFn, clock: { now: () => 1 } });
  }

  it('creates a rollout watcher for ChatGPT-plan CLI sessions', () => {
    const watcher = adapterWith()._maybeCreateRolloutWatcher({ providerId: 'openai-default', env: {} });
    expect(watcher).not.toBeNull();
  });

  it('skips the rollout tail when there is no observer', () => {
    expect(adapterWith(null)._maybeCreateRolloutWatcher({ providerId: 'openai-default', env: {} })).toBeNull();
  });

  it('skips the rollout tail without a providerId', () => {
    expect(adapterWith()._maybeCreateRolloutWatcher({ env: {} })).toBeNull();
  });

  it('skips the rollout tail for API-key spawns: API-key allowance is unknown', () => {
    expect(adapterWith()._maybeCreateRolloutWatcher({ providerId: 'openai-default', env: { OPENAI_API_KEY: 'sk-test' } })).toBeNull();
  });

  it('defers to a healthy app-server meter as the single writer', () => {
    _setActiveCodexAppServerMeterForTests({ healthy: true, stop: vi.fn() });
    try {
      expect(adapterWith()._maybeCreateRolloutWatcher({ providerId: 'openai-default', env: {} })).toBeNull();
    } finally {
      _setActiveCodexAppServerMeterForTests(null);
    }
  });

  it('runs the rollout tail while the active meter is alive but has never delivered', async () => {
    const meter = new CodexAppServerMeter({
      getObserver: () => null,
      modelProviders: { getEnabledForAllowances: () => [{ id: 'openai-default', isBuiltIn: true, kind: 'openai' }] },
      clock: { now: () => 1_789_855_000_000 },
      spawnProcess: vi.fn(() => Object.assign(new EventEmitter(), {
        stdin: { write: vi.fn(() => true) },
        stdout: Object.assign(new EventEmitter(), { resume: vi.fn() }),
        stderr: { resume: vi.fn() },
        kill: vi.fn(),
      })),
      execFileAsync: vi.fn((_cmd, _args, _opts, cb) => cb(null, 'codex-cli 0.145.0')),
    });
    await meter.start();
    _setActiveCodexAppServerMeterForTests(meter);
    try {
      expect(meter.state).toBe('running');
      expect(meter.healthy).toBe(false);
      expect(adapterWith()._maybeCreateRolloutWatcher({ providerId: 'openai-default', env: {} })).not.toBeNull();
    } finally {
      _setActiveCodexAppServerMeterForTests(null);
      await meter.stop();
    }
  });
});
