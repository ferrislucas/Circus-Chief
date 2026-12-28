import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import { modelProviders } from '../database.js';
import { databaseManager } from '../db/DatabaseManager.js';
import {
  _resetGrokDiscoveryCacheForTests,
  parseGrokModelsOutput,
  rememberGrokModels,
  probeGrokModels,
  refreshGrokCatalogIfEmpty,
  upsertGrokModels,
  XAI_PROVIDER_ID,
} from './grokBuildDiscovery.js';

describe('grok model discovery', () => {
  it('parses JSON and plain model lists and drops junk', () => {
    expect(parseGrokModelsOutput('{"models":[{"id":"grok-build"},{"id":"not an id"}]}')).toEqual(['grok-build']);
    // Prose header lines fail the row shape; bare ids parse.
    expect(parseGrokModelsOutput('Available models:\ngrok-build\n')).toEqual(['grok-build']);
    expect(parseGrokModelsOutput('')).toEqual([]);
  });

  it('parses the real grok 1.0.70 banner-and-bullets output without ingesting prose', () => {
    // Captured verbatim from `grok models` on grok 1.0.70. The old first-token
    // parser ingested "You" and "Default" from the banners and dropped every
    // real row behind its bullet.
    const real = [
      'You are logged in with grok.com.',
      '',
      'Default model: grok-4.7',
      '',
      'Available models:',
      '  * grok-4.7 (default)',
      '  - grok-4.7-build-fast',
      '  - grok-4.6',
      '  - grok-4.5',
    ].join('\n');
    expect(parseGrokModelsOutput(real)).toEqual([
      'grok-4.7',
      'grok-4.7-build-fast',
      'grok-4.6',
      'grok-4.5',
    ]);
  });

  it('preserves removed and customized rows while adding new ids idempotently', () => {
    const active = modelProviders.addModel(XAI_PROVIDER_ID, { modelId: 'grok-4.7', displayName: 'Mine' });
    modelProviders.updateModel(active.id, { enabled: false, description: 'custom' });
    const removed = modelProviders.addModel(XAI_PROVIDER_ID, { modelId: 'grok-4.5', displayName: 'Removed' });
    modelProviders.removeModel(removed.id);
    const before = modelProviders.getModels(XAI_PROVIDER_ID, { includeRemoved: true });
    expect(upsertGrokModels(modelProviders, ['grok-4.7', 'grok-4.5', 'grok-5'])).toEqual(['grok-5']);
    const after = modelProviders.getModels(XAI_PROVIDER_ID, { includeRemoved: true });
    for (const row of before) expect(after.find((item) => item.id === row.id)).toEqual(row);
    expect(after.find((item) => item.modelId === 'grok-5')).toMatchObject({ displayName: 'grok-5', description: 'Reported by the local Grok Build CLI', tier: 'custom', enabled: true, sortOrder: 2 });
    expect(upsertGrokModels(modelProviders, ['grok-4.7', 'grok-4.5', 'grok-5'])).toEqual([]);
    expect(modelProviders.getModels(XAI_PROVIDER_ID, { includeRemoved: true })).toEqual(after);
  });

  it('swallows repository lookup errors', async () => {
    const broken = { getById: () => { throw new Error('busy'); }, addModel: () => {} };
    expect(upsertGrokModels(broken, ['grok-4'])).toEqual([]);
    await expect(refreshGrokCatalogIfEmpty({ modelProviders: broken })).resolves.toEqual({ skipped: true });
    expect(upsertGrokModels({ ...broken, getById: () => ({}), getModels: () => { throw new Error('busy'); } }, ['grok-4'])).toEqual([]);
  });

  it('swallows insert failures during session discovery', async () => {
    const db = databaseManager.get();
    db.exec("CREATE TEMP TRIGGER grok_discovery_fail BEFORE INSERT ON provider_models BEGIN SELECT RAISE(ABORT, 'injected failure'); END;");
    try {
      await expect(rememberGrokModels(['grok-new'])).resolves.toEqual([]);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS grok_discovery_fail');
    }
  });

  it('parses banner variants, JSON shapes, and deduplicates valid ids', () => {
    expect(parseGrokModelsOutput('You are not authenticated.\nDefault model: grok-4.7\nAvailable models:\n * grok-4.7 (default)\n - grok-4.6\n - grok-4.7')).toEqual(['grok-4.7', 'grok-4.6']);
    expect(parseGrokModelsOutput('You are logged in with grok.com.\nAvailable models:\n - grok-4 beta')).toEqual([]);
    for (const key of ['models', 'availableModels', 'data']) expect(parseGrokModelsOutput(JSON.stringify({ [key]: ['grok-4', 'bad id', 'grok-4'] }))).toEqual(['grok-4']);
    expect(parseGrokModelsOutput(JSON.stringify(['grok-4', '-bad', 'x'.repeat(82)]))).toEqual(['grok-4']);
  });

  it('upserts only new ids onto the built-in provider', () => {
    const added = [];
    const providers = {
      getById: () => ({ id: XAI_PROVIDER_ID, models: [{ modelId: 'grok-build' }] }),
      getModels: () => [{ modelId: 'grok-build' }],
      addModel: (_id, data) => added.push(data.modelId),
    };
    expect(upsertGrokModels(providers, ['grok-build', 'grok-4'])).toEqual(['grok-4']);
    expect(added).toEqual(['grok-4']);
  });
});

describe('grok model probe', () => {
  it('caches a probe that reports only removed models using the injected clock', async () => {
    _resetGrokDiscoveryCacheForTests();
    const row = modelProviders.addModel(XAI_PROVIDER_ID, { modelId: 'grok-4', displayName: 'grok-4' });
    modelProviders.removeModel(row.id);
    let probes = 0;
    const spawnImpl = () => { probes += 1; return scriptedChild((child) => { child.stdout.emit('data', 'grok-4\n'); child.emit('exit', 0); }); };
    await refreshGrokCatalogIfEmpty({ modelProviders, spawnImpl, now: 1000000 });
    expect(await refreshGrokCatalogIfEmpty({ modelProviders, spawnImpl, now: 1059999 })).toEqual({ skipped: true, reason: 'cached-negative' });
    expect(probes).toBe(1);
    await refreshGrokCatalogIfEmpty({ modelProviders, spawnImpl, now: 1060000 });
    expect(probes).toBe(2);
    expect(modelProviders.getModelById(row.id).removedAt).toBeTypeOf('number');
    _resetGrokDiscoveryCacheForTests();
  });

  it('fills an empty catalog and skips further probes while models are present', async () => {
    _resetGrokDiscoveryCacheForTests();
    let probes = 0;
    const spawnImpl = () => { probes += 1; return scriptedChild((child) => { child.stdout.emit('data', 'grok-4.7\ngrok-4.6\n'); child.emit('exit', 0); }); };
    await refreshGrokCatalogIfEmpty({ modelProviders, spawnImpl });
    expect(modelProviders.getModels(XAI_PROVIDER_ID).map((model) => model.modelId)).toEqual(['grok-4.7', 'grok-4.6']);
    expect(await refreshGrokCatalogIfEmpty({ modelProviders, spawnImpl })).toEqual({ skipped: true, reason: 'catalog-present' });
    expect(probes).toBe(1);
    _resetGrokDiscoveryCacheForTests();
  });

  it('reads a successful grok models process', async () => {
    const result = await probeGrokModels({
      spawnImpl: () => scriptedChild((child) => {
        child.stdout.emit('data', 'grok-4\n');
        child.emit('exit', 0);
      }),
    });
    expect(result).toEqual({ available: true, models: ['grok-4'], reason: null });
  });

  it('reports a missing binary, a failed exit, and a timeout', async () => {
    const missing = await probeGrokModels({
      spawnImpl: () => {
        const error = new Error('spawn grok ENOENT');
        error.code = 'ENOENT';
        throw error;
      },
    });
    expect(missing).toEqual({ available: false, models: [], reason: 'not-found' });

    const failed = await probeGrokModels({
      spawnImpl: () => scriptedChild((child) => {
        child.stdout.emit('data', 'grok-4\n');
        child.emit('error', Object.assign(new Error('spawn grok ENOENT'), { code: 'ENOENT' }));
      }),
    });
    expect(failed.reason).toBe('not-found');

    const exited = await probeGrokModels({
      spawnImpl: () => scriptedChild((child) => child.emit('exit', 2)),
    });
    expect(exited).toEqual({ available: false, models: [], reason: 'exit' });

    const hung = scriptedChild(() => {});
    const timedOut = await probeGrokModels({ spawnImpl: () => hung, timeoutMs: 15 });
    expect(timedOut.reason).toBe('timeout');
    expect(hung.killed).toBe('SIGKILL');
  });

  it('fills an empty catalog once and remembers a miss', async () => {
    _resetGrokDiscoveryCacheForTests();
    const present = await refreshGrokCatalogIfEmpty({
      modelProviders: { getById: () => ({ id: XAI_PROVIDER_ID, models: [{ modelId: 'grok-4' }] }) },
      spawnImpl: () => { throw new Error('should not probe'); },
    });
    expect(present).toEqual({ skipped: true, reason: 'catalog-present' });

    const added = [];
    const empty = {
      getModels: () => [],
      getById: () => ({ id: XAI_PROVIDER_ID, models: [] }),
      addModel: (_id, data) => added.push(data.modelId),
    };
    let probes = 0;
    const failing = () => {
      probes += 1;
      return scriptedChild((child) => child.emit('exit', 1));
    };
    const missed = await refreshGrokCatalogIfEmpty({ modelProviders: empty, spawnImpl: failing });
    expect(missed.reason).toBe('exit');
    expect(probes).toBe(1);
    const cached = await refreshGrokCatalogIfEmpty({ modelProviders: empty, spawnImpl: failing });
    expect(cached).toEqual({ skipped: true, reason: 'cached-negative' });
    expect(probes).toBe(1);

    _resetGrokDiscoveryCacheForTests();
    const filled = await refreshGrokCatalogIfEmpty({
      modelProviders: empty,
      spawnImpl: () => scriptedChild((child) => {
        child.stdout.emit('data', '{"models":[{"id":"grok-4"}]}\n');
        child.emit('exit', 0);
      }),
    });
    expect(filled.models).toEqual(['grok-4']);
    expect(added).toEqual(['grok-4']);
    expect(await refreshGrokCatalogIfEmpty({ modelProviders: { getById: () => null } })).toEqual({ skipped: true });
  });
});

function scriptedChild(script) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (signal) => { child.killed = signal; };
  queueMicrotask(() => script(child));
  return child;
}
