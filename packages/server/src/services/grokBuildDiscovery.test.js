import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';

const remembered = vi.hoisted(() => []);

vi.mock('../database.js', () => ({
  modelProviders: {
    getById: () => ({ id: 'xai-default', models: [] }),
    addModel: (_id, d) => remembered.push(d.modelId),
  },
}));

import {
  _resetGrokDiscoveryCacheForTests,
  isGrokModelId,
  parseGrokModelsOutput,
  probeGrokModels,
  refreshGrokCatalogIfEmpty,
  rememberGrokModels,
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

  it('upserts only new ids onto the built-in provider', () => {
    const added = [];
    const providers = {
      getById: () => ({ id: XAI_PROVIDER_ID, models: [{ modelId: 'grok-build' }] }),
      addModel: (_id, data) => added.push(data.modelId),
    };
    expect(upsertGrokModels(providers, ['grok-build', 'grok-4'])).toEqual(['grok-4']);
    expect(added).toEqual(['grok-4']);
    added.length = 0;
    expect(upsertGrokModels(providers, ['grok-4.7', 'claude-opus-5', 'gpt-6-sol'])).toEqual(['grok-4.7']);
    expect(added).toEqual(['grok-4.7']);
  });

  it('rememberGrokModels persists only grok-* ids', async () => {
    remembered.length = 0;
    expect(await rememberGrokModels(['grok-4.7', 'gemini-4-neon'])).toEqual(['grok-4.7']);
    expect(remembered).toEqual(['grok-4.7']);
  });
});

describe('grok model probe', () => {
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
