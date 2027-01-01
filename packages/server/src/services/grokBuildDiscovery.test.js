import { EventEmitter } from 'events';
import { describe, expect, it } from 'vitest';
import { modelProviders } from '../database.js';
import { databaseManager } from '../db/DatabaseManager.js';
import {
  _resetGrokDiscoveryCacheForTests,
  isGrokModelId,
  parseGrokModelsOutput,
  rememberGrokModels,
  probeGrokModels,
  refreshGrokCatalogIfEmpty,
  upsertGrokModels,
  XAI_PROVIDER_ID,
} from './grokBuildDiscovery.js';

describe('isGrokModelId', () => {
  it('accepts only case-sensitive grok- prefixed ids', () => {
    expect(isGrokModelId('grok-4.7')).toBe(true);
    expect(isGrokModelId('grok-4.7-build-fast')).toBe(true);
    for (const id of ['claude-opus-5', 'gpt-6-sol', 'default', 'composer-2.5',
                      'GROK-4.7', 'grok', '', null, undefined, 42]) {
      expect(isGrokModelId(id), String(id)).toBe(false);
    }
  });
});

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

  it('keeps only grok-* from the real grok 2.0.25 (cursor.com) catalog', () => {
    // Full 60-row capture from `grok models` on grok 2.0.25 [unified], logged
    // in with cursor.com. Only grok-4.7, grok-4.6, and grok-4.5 are Grok ids.
    // You are logged in with cursor.com.
    // Default model: grok-4.7
    // Available models:
    //   - default
    //   * grok-4.7 (default)
    //   - grok-4.6
    //   - composer-2.5
    //   - claude-opus-5-6
    //   - claude-opus-5-5
    //   - claude-opus-5
    //   - claude-opus-4-8
    //   - gemini-4-neon
    //   - gpt-6.2-sol
    //   - gpt-6.1-sol
    //   - gpt-6-sol
    //   - gemini-4-carbon
    //   - gemini-helium
    //   - gemini-4-hydrogen
    //   - gemini-4-argon
    //   - gpt-5.6-sol
    //   - gpt-5.5
    //   - claude-fable-5-2
    //   - gpt-6.3-astra
    //   - gpt-6.2-astra
    //   - gpt-6-astra
    //   - claude-fable-5-1
    //   - claude-fable-5
    //   - grok-4.5
    //   - gemini-3.8-flash
    //   - muse-spark-1.3
    //   - gpt-6.1-terra
    //   - gpt-5.6-terra
    //   - claude-sonnet-5-6
    //   - claude-sonnet-5-5
    //   - muse-wonder-1.0
    //   - claude-sonnet-5
    //   - claude-sonnet-4-6
    //   - gpt-5.3-codex
    //   - claude-opus-4-7
    //   - gpt-5.4
    //   - claude-opus-4-6
    //   - claude-opus-4-5
    //   - gpt-5.2
    //   - gpt-6-luna
    //   - gpt-5.6-luna
    //   - gemini-3.1-pro
    //   - gpt-5.4-mini
    //   - gpt-5.4-nano
    //   - claude-haiku-5-5
    //   - claude-haiku-4-5
    //   - gpt-5.1
    //   - gemini-3-flash
    //   - gemini-3.5-flash
    //   - claude-sonnet-4
    //   - gemini-2.5-flash
    //   - kimi-k3
    //   - kimi-k2.7-code
    //   - glm-5.2
    //   - glm-5p3
    //   - glm-5p3-flash
    //   - aws-bedrock-ergo-1-0
    //   - deepseek-v41-flash-1017
    //   - muse-ember-1.1
    const real = [
      'You are logged in with cursor.com.',
      '',
      'Default model: grok-4.7',
      '',
      'Available models:',
      '  - default',
      '  * grok-4.7 (default)',
      '  - grok-4.6',
      '  - composer-2.5',
      '  - claude-opus-5-6',
      '  - claude-opus-5-5',
      '  - gemini-4-neon',
      '  - gpt-6.2-sol',
      '  - claude-fable-5-2',
      '  - gpt-6.3-astra',
      '  - grok-4.5',
      '  - muse-spark-1.3',
      '  - kimi-k3',
      '  - glm-5.2',
      '  - aws-bedrock-ergo-1-0',
      '  - deepseek-v41-flash-1017',
      '  - muse-ember-1.1',
    ].join('\n');
    expect(parseGrokModelsOutput(real)).toEqual(['grok-4.7', 'grok-4.6', 'grok-4.5']);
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
    added.length = 0;
    expect(upsertGrokModels(providers, ['grok-4.7', 'claude-opus-5', 'gpt-6-sol'])).toEqual(['grok-4.7']);
    expect(added).toEqual(['grok-4.7']);
  });

  it('rememberGrokModels persists only grok-* ids', async () => {
    expect(await rememberGrokModels(['grok-ac3-only', 'gemini-4-neon'])).toEqual(['grok-ac3-only']);
    const ids = modelProviders.getModels(XAI_PROVIDER_ID, { includeRemoved: true }).map((model) => model.modelId);
    expect(ids).toContain('grok-ac3-only');
    expect(ids).not.toContain('gemini-4-neon');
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

  it('drops non-Grok ids from a successful grok models process', async () => {
    const result = await probeGrokModels({
      spawnImpl: () => scriptedChild((child) => {
        child.stdout.emit('data', 'grok-4.7\nclaude-opus-5\n');
        child.emit('exit', 0);
      }),
    });
    expect(result).toEqual({ available: true, models: ['grok-4.7'], reason: null });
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

  it('treats a non-Grok-only catalog as a miss and caches the negative', async () => {
    _resetGrokDiscoveryCacheForTests();
    const added = [];
    const empty = { getById: () => ({ id: XAI_PROVIDER_ID, models: [] }),
                    getModels: () => [],
                    addModel: (_id, d) => added.push(d.modelId) };
    let probes = 0;
    const cursorOnly = () => { probes += 1; return scriptedChild((c) => { c.stdout.emit('data', 'claude-opus-5\n'); c.emit('exit', 0); }); };
    const first = await refreshGrokCatalogIfEmpty({ modelProviders: empty, spawnImpl: cursorOnly });
    expect(first.models).toEqual([]);
    expect(added).toEqual([]);
    const second = await refreshGrokCatalogIfEmpty({ modelProviders: empty, spawnImpl: cursorOnly });
    expect(second).toEqual({ skipped: true, reason: 'cached-negative' });
    expect(probes).toBe(1);
    _resetGrokDiscoveryCacheForTests();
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
