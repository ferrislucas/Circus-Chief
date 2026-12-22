import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildStartupWork } from './startupBootstrap.js';
import { DatabaseManager } from './db/DatabaseManager.js';
import { readFirstInstallDetection } from './db/firstInstallState.js';

let manager;
beforeEach(() => {
  manager = new DatabaseManager();
  manager.init(':memory:');
});
afterEach(() => {
  manager.close();
});

describe('startup bootstrap wiring', () => {
  it('builds the production start options with a real (non-no-op) initialize step', () => {
    const options = buildStartupWork({
      db: manager.get(),
      warm: async () => {},
      isShuttingDown: () => false,
      startLaneWorker: () => {},
      startScheduler: () => {},
      listen: () => {},
    });
    expect(typeof options.initialize).toBe('function');
    expect(options.warm).toBeTypeOf('function');
    expect(options.isShuttingDown).toBeTypeOf('function');
    expect(options.startLaneWorker).toBeTypeOf('function');
    expect(options.startScheduler).toBeTypeOf('function');
    expect(options.listen).toBeTypeOf('function');
  });

  it('its initialize flips built-in provider flags and completes the marker on a fresh database', async () => {
    const detect = vi.fn(async () => ({
      'anthropic-default': { outcome: 'detected' },
      'openai-default': { outcome: 'not_detected', reason: 'missing' },
      'meta-default': { outcome: 'not_detected', reason: 'missing' },
      'xai-default': { outcome: 'not_detected', reason: 'missing' },
    }));
    const options = buildStartupWork({
      db: manager.get(),
      detect,
      warm: async () => {},
      isShuttingDown: () => false,
      startLaneWorker: () => {},
      startScheduler: () => {},
      listen: () => {},
    });
    await options.initialize();
    expect(detect).toHaveBeenCalledOnce();
    const db = manager.get();
    const flags = Object.fromEntries(
      db.prepare('SELECT id, enabled FROM providers').all().map((row) => [row.id, row.enabled])
    );
    expect(flags['anthropic-default']).toBe(1);
    expect(flags['openai-default']).toBe(0);
    expect(readFirstInstallDetection(db).state).toBe('complete');
  });

  it('its initialize rethrows so a failed detection aborts startup', async () => {
    const options = buildStartupWork({
      db: manager.get(),
      detect: vi.fn(async () => { throw new Error('detection hard failure'); }),
      warm: async () => {},
      isShuttingDown: () => false,
      startLaneWorker: () => {},
      startScheduler: () => {},
      listen: () => {},
    });
    await expect(options.initialize()).rejects.toThrow('detection hard failure');
  });
});
