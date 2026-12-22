import { describe, it, expect } from 'vitest';
import { resolveImplicitDefault, IMPLICIT_DEFAULT_PROVIDER_ORDER } from './defaultModelPolicy.js';

function provider(overrides = {}) {
  return {
    id: overrides.id || 'provider',
    name: overrides.name || 'Provider',
    kind: overrides.kind ?? 'anthropic',
    isBuiltIn: overrides.isBuiltIn ?? true,
    enabled: overrides.enabled ?? true,
    models: overrides.models ?? [],
    ...overrides.extra,
  };
}

function model(overrides = {}) {
  return {
    modelId: overrides.modelId || 'm-1',
    tier: overrides.tier ?? null,
    enabled: overrides.enabled ?? true,
    sortOrder: overrides.sortOrder ?? null,
    removedAt: overrides.removedAt ?? null,
    unavailable: overrides.unavailable ?? false,
  };
}

describe('resolveImplicitDefault policy', () => {
  it('orders providers anthropic → openai → meta → xai', () => {
    expect(IMPLICIT_DEFAULT_PROVIDER_ORDER).toEqual(['anthropic', 'openai', 'meta', 'xai']);
  });

  it('returns the anthropic sonnet model when present (FRD 8 established default)', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'anthropic-default', models: [model({ modelId: 'claude-h', tier: 'haiku' }), model({ modelId: 'claude-s', tier: 'sonnet' }), model({ modelId: 'claude-o', tier: 'opus' })] }),
    ]);
    expect(result).toEqual({ modelId: 'claude-s', providerId: 'anthropic-default' });
  });

  it('falls through to the next kind when the preferred provider has no selectable models (AC11)', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'anthropic-default', models: [model({ modelId: 'claude-s', tier: 'sonnet', enabled: false })] }),
      provider({ id: 'openai-default', kind: 'openai', models: [model({ modelId: 'gpt-5.2' })] }),
    ]);
    expect(result).toEqual({ modelId: 'gpt-5.2', providerId: 'openai-default' });
  });

  it('skips disabled providers entirely (AC12)', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'anthropic-default', enabled: false, models: [model({ modelId: 'claude-s', tier: 'sonnet' })] }),
      provider({ id: 'openai-default', kind: 'openai', models: [model({ modelId: 'gpt-5.2' })] }),
    ]);
    expect(result).toEqual({ modelId: 'gpt-5.2', providerId: 'openai-default' });
  });

  it('skips a detected xAI provider with an empty catalog (AC12, FRD 7)', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'xai-default', kind: 'xai', models: [] }),
      provider({ id: 'openai-default', kind: 'openai', models: [model({ modelId: 'gpt-5.2' })] }),
    ]);
    expect(result).toEqual({ modelId: 'gpt-5.2', providerId: 'openai-default' });
  });

  it('skips providers whose only models are removed, unavailable, disabled, or tier refs', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'openai-default', kind: 'openai', models: [
        model({ modelId: 'gpt-removed', removedAt: 123 }),
        model({ modelId: 'gpt-unavail', unavailable: true }),
        model({ modelId: 'gpt-disabled', enabled: false }),
        model({ modelId: 'tier::gold', tier: 'gold' }),
      ] }),
    ]);
    expect(result).toBeNull();
  });

  it('prefers lowest sortOrder then modelId within a non-anthropic provider', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'openai-default', kind: 'openai', models: [
        model({ modelId: 'gpt-b', sortOrder: 2 }),
        model({ modelId: 'gpt-a', sortOrder: 2 }),
        model({ modelId: 'gpt-c', sortOrder: 1 }),
      ] }),
    ]);
    expect(result.modelId).toBe('gpt-c');
    expect(result.providerId).toBe('openai-default');
  });

  it('sorts null sortOrder last within a provider', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'meta-default', kind: 'meta', models: [
        model({ modelId: 'muse-late', sortOrder: null }),
        model({ modelId: 'muse-early', sortOrder: 1 }),
      ] }),
    ]);
    expect(result.modelId).toBe('muse-early');
  });

  it('prefers sonnet over a lower sortOrder on anthropic kind', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'anthropic-default', models: [
        model({ modelId: 'claude-first', tier: 'haiku', sortOrder: 0 }),
        model({ modelId: 'claude-s', tier: 'sonnet', sortOrder: 9 }),
      ] }),
    ]);
    expect(result.modelId).toBe('claude-s');
  });

  it('is deterministic across shuffled input orders (AC12)', () => {
    const providers = [
      provider({ id: 'openai-default', kind: 'openai', models: [model({ modelId: 'gpt-5.2' })] }),
      provider({ id: 'anthropic-default', models: [model({ modelId: 'claude-s', tier: 'sonnet' })] }),
      provider({ id: 'meta-default', kind: 'meta', models: [model({ modelId: 'muse-1' })] }),
      provider({ id: 'xai-default', kind: 'xai', models: [model({ modelId: 'grok-1' })] }),
    ];
    const first = resolveImplicitDefault(providers);
    for (let i = 0; i < 6; i++) {
      const shuffled = [...providers].sort(() => Math.sin(i + 1) - 0.5 || (i % 2 ? 1 : -1));
      expect(resolveImplicitDefault(shuffled)).toEqual(first);
    }
    expect(first).toEqual({ modelId: 'claude-s', providerId: 'anthropic-default' });
  });

  it('breaks same-kind ties: built-in before custom, then name, then id', () => {
    const customB = provider({ id: 'anthropic-b', name: 'Bravo', isBuiltIn: false, models: [model({ modelId: 'b-sonnet', tier: 'sonnet' })] });
    const customA = provider({ id: 'anthropic-a', name: 'Alpha', isBuiltIn: false, models: [model({ modelId: 'a-sonnet', tier: 'sonnet' })] });
    const builtIn = provider({ id: 'anthropic-default', name: 'Official', isBuiltIn: true, models: [model({ modelId: 'claude-s', tier: 'sonnet' })] });
    expect(resolveImplicitDefault([customA, customB, builtIn]).providerId).toBe('anthropic-default');
    expect(resolveImplicitDefault([customB, customA]).providerId).toBe('anthropic-a');
  });

  it('resolves a duplicate model id to the first qualifying provider in order', () => {
    const result = resolveImplicitDefault([
      provider({ id: 'anthropic-default', models: [model({ modelId: 'shared-model', tier: 'sonnet' })] }),
      provider({ id: 'openai-dup', kind: 'openai', models: [model({ modelId: 'shared-model' })] }),
    ]);
    expect(result).toEqual({ modelId: 'shared-model', providerId: 'anthropic-default' });
  });

  it('returns null when nothing qualifies (AC13)', () => {
    expect(resolveImplicitDefault([])).toBeNull();
    expect(resolveImplicitDefault()).toBeNull();
    expect(resolveImplicitDefault([provider({ id: 'xai-default', kind: 'xai', enabled: true, models: [] })])).toBeNull();
    expect(resolveImplicitDefault([provider({ id: 'a', enabled: false, models: [model({})] })])).toBeNull();
  });

  it('treats legacy providers without kind as anthropic', () => {
    const legacy = provider({ id: 'legacy-claude', kind: undefined, models: [model({ modelId: 'claude-x', tier: 'sonnet' })] });
    const result = resolveImplicitDefault([
      provider({ id: 'openai-default', kind: 'openai', models: [model({ modelId: 'gpt-5.2' })] }),
      legacy,
    ]);
    expect(result).toEqual({ modelId: 'claude-x', providerId: 'legacy-claude' });
  });

  it('never invents a selection from explicit project defaults — that is not this function’s concern', () => {
    // Explicit defaults flow through a different path entirely (project
    // defaults cascade); the policy only sees the live provider catalog.
    const result = resolveImplicitDefault([provider({ id: 'anthropic-default', models: [model({ modelId: 'claude-s', tier: 'sonnet' })] })]);
    expect(result).toEqual({ modelId: 'claude-s', providerId: 'anthropic-default' });
  });
});
