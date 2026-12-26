import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../database.js', () => ({
  modelProviders: {
    getProviderByModelId: vi.fn(),
    getAgentTypeForProvider: vi.fn(),
    getById: vi.fn(),
    // The implicit system-default policy (null selections at dispatch)
    // reads the live catalog; the facade default keeps it empty.
    getAll: vi.fn(() => []),
  },
}));

vi.mock('./nodeSpawnHelper.js', () => ({
  // Forwards the login-shell overlay like the real helper so shellEnv
  // threading tests exercise the production merge order.
  createRobustEnv: vi.fn((env, opts = {}) => ({
    ...env,
    ...(opts.shellEnv || {}),
    PATH: `/mock-node-bin:${env.PATH || ''}`,
  })),
}));

import { modelProviders } from '../database.js';
import {
  resolveProviderFromModel,
  resolveDispatchProvider,
  resolveAgentTypeFromModel,
  buildProviderEnv,
  buildSessionEnv,
} from './sessionProvider.js';

describe('concrete dispatch availability (finding #3)', () => {
  const disabledProvider = {
    id: 'openai-custom',
    name: 'Custom OpenAI',
    kind: 'openai',
    isBuiltIn: false,
    enabled: false,
    models: [{ modelId: 'gpt-disabled', enabled: true }],
  };

  it('rejects dispatch through a since-disabled provider with a typed error', async () => {
    modelProviders.getById.mockReturnValue(disabledProvider);
    let caught;
    try {
      resolveDispatchProvider(null, null, 'gpt-disabled', 'openai-custom');
    } catch (error) {
      caught = error;
    }
    expect(caught?.name).toBe('ConcreteModelError');
    expect(caught?.code).toBe('provider_disabled');
    expect(caught?.message).toContain('openai-custom');
  });

  it('rejects dispatch through a disabled model row with a typed error', async () => {
    modelProviders.getById.mockReturnValue({
      ...disabledProvider,
      enabled: true,
      models: [{ modelId: 'gpt-disabled', enabled: false }],
    });
    let caught;
    try {
      resolveDispatchProvider(null, null, 'gpt-disabled', 'openai-custom');
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe('model_disabled');
  });

  it('rejects an explicit hint that does not own the model and never names a different provider', async () => {
    modelProviders.getById.mockReturnValue(null);
    let caught;
    try {
      resolveDispatchProvider(null, null, 'gpt-owned-elsewhere', 'not-the-owner');
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe('provider_mismatch');
    expect(caught?.message).toContain('not-the-owner');
  });

  it('preserves the SDK-default convention for a validated built-in Anthropic alias and rejects a disabled owner', async () => {
    modelProviders.getById.mockImplementation((id) => (
      id === 'anthropic-default'
        ? { id: 'anthropic-default', kind: 'anthropic', isBuiltIn: true, enabled: true, models: [] }
        : null
    ));
    modelProviders.getProviderByModelId.mockReturnValue(null);
    expect(resolveDispatchProvider(null, null, 'sonnet', null).provider).toBeNull();

    modelProviders.getById.mockImplementation((id) => (
      id === 'anthropic-default'
        ? { id: 'anthropic-default', kind: 'anthropic', isBuiltIn: true, enabled: false, models: [] }
        : null
    ));
    let caught;
    try {
      resolveDispatchProvider(null, null, 'sonnet', null);
    } catch (error) {
      caught = error;
    }
    expect(caught?.code).toBe('provider_disabled');
    expect(caught?.message).toContain('anthropic-default');
  });

  it('rejects a fully implicit null selection when no usable system default exists', async () => {
    modelProviders.getAll.mockReturnValue([]);
    let caught;
    try {
      resolveDispatchProvider(null, null, null, null);
    } catch (error) {
      caught = error;
    }
    expect(caught?.name).toBe('ConcreteModelError');
    expect(caught?.message).toMatch(/no enabled provider/i);
  });

  it('lets a fully implicit null selection dispatch when the policy finds a usable provider', async () => {
    // The policy sees an enabled OpenAI provider with a selectable model.
    modelProviders.getAll.mockReturnValue([{
      id: 'openai-default', name: 'OpenAI (Official)', kind: 'openai', isBuiltIn: true, enabled: true,
      models: [{ modelId: 'gpt-5.2', enabled: true, sortOrder: 0, removedAt: null }],
    }]);
    modelProviders.getById.mockImplementation((id) => (
      id === 'anthropic-default'
        ? { id: 'anthropic-default', kind: 'anthropic', isBuiltIn: true, enabled: true, models: [] }
        : null
    ));
    modelProviders.getProviderByModelId.mockReturnValue(null);
    expect(() => resolveDispatchProvider(null, null, null, null)).not.toThrow();
  });
});

describe('sessionProvider', () => {
  const savedMaxThinkingTokens = process.env.MAX_THINKING_TOKENS;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.MAX_THINKING_TOKENS;
    delete process.env.VCR_MODE;
  });

  afterEach(() => {
    // Restore original env state
    if (savedMaxThinkingTokens !== undefined) {
      process.env.MAX_THINKING_TOKENS = savedMaxThinkingTokens;
    } else {
      delete process.env.MAX_THINKING_TOKENS;
    }
    delete process.env.VCR_MODE;
  });

  // ── resolveProviderFromModel ──────────────────────────────────────────

  describe('resolveProviderFromModel', () => {
    it('delegates to modelProviders.getProviderByModelId', () => {
      const mockProvider = { id: 'p1', name: 'Custom Provider' };
      modelProviders.getProviderByModelId.mockReturnValue(mockProvider);

      const result = resolveProviderFromModel('my-model');
      expect(modelProviders.getProviderByModelId).toHaveBeenCalledWith('my-model');
      expect(result).toBe(mockProvider);
    });

    it('returns null when no provider found', () => {
      modelProviders.getProviderByModelId.mockReturnValue(null);
      expect(resolveProviderFromModel('unknown-model')).toBeNull();
    });

    it('handles null modelId', () => {
      modelProviders.getProviderByModelId.mockReturnValue(null);
      expect(resolveProviderFromModel(null)).toBeNull();
      expect(modelProviders.getProviderByModelId).toHaveBeenCalledWith(null);
    });
  });

  // ── buildProviderEnv ──────────────────────────────────────────────────

  describe('buildProviderEnv', () => {
    it('returns empty object when provider is null', () => {
      expect(buildProviderEnv(null)).toEqual({});
    });

    it('returns empty object when provider is undefined', () => {
      expect(buildProviderEnv(undefined)).toEqual({});
    });

    it('sets ANTHROPIC_BASE_URL from provider.baseUrl', () => {
      const provider = { name: 'P', baseUrl: 'https://my-proxy.example.com' };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://my-proxy.example.com');
    });

    it('sets ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN from provider.authToken', () => {
      const provider = { name: 'P', authToken: 'sk-secret-token' };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_API_KEY).toBe('sk-secret-token');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret-token');
    });

    it('does not set auth keys when authToken is absent', () => {
      const provider = { name: 'P' };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    });

    it('sets model tier env vars from provider.models array', () => {
      const provider = {
        name: 'P',
        models: [
          { modelId: 'my-fable', tier: 'fable' },
          { modelId: 'my-opus', tier: 'opus' },
          { modelId: 'my-sonnet', tier: 'sonnet' },
          { modelId: 'my-haiku', tier: 'haiku' },
        ],
      };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('my-fable');
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('my-opus');
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('my-sonnet');
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('my-haiku');
    });

    it('only sets env vars for tiers present in models array', () => {
      const provider = {
        name: 'P',
        models: [{ modelId: 'only-sonnet', tier: 'sonnet' }],
      };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('only-sonnet');
      expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    });

    it('handles provider with no models array', () => {
      const provider = { name: 'P' };
      const env = buildProviderEnv(provider);
      // Should not throw, and no model env vars set
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    });

    it('sets API_TIMEOUT_MS from provider.apiTimeoutMs', () => {
      const provider = { name: 'P', apiTimeoutMs: 60000 };
      const env = buildProviderEnv(provider);
      expect(env.API_TIMEOUT_MS).toBe('60000');
    });

    it('merges additionalEnvVars', () => {
      const provider = {
        name: 'P',
        additionalEnvVars: { CUSTOM_VAR: 'custom_value', ANOTHER: '123' },
      };
      const env = buildProviderEnv(provider);
      expect(env.CUSTOM_VAR).toBe('custom_value');
      expect(env.ANOTHER).toBe('123');
    });

    it('combines all fields together', () => {
      const provider = {
        name: 'Full Provider',
        baseUrl: 'https://proxy.example.com',
        authToken: 'sk-token',
        models: [{ modelId: 'test-sonnet', tier: 'sonnet' }],
        apiTimeoutMs: 30000,
        additionalEnvVars: { EXTRA: 'val' },
      };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.example.com');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-token');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-token');
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('test-sonnet');
      expect(env.API_TIMEOUT_MS).toBe('30000');
      expect(env.EXTRA).toBe('val');
    });
  });

  // ── buildSessionEnv ───────────────────────────────────────────────────

  describe('buildSessionEnv', () => {
    it('returns env from createRobustEnv when no provider', () => {
      const env = buildSessionEnv(null, false);
      // Should have PATH from the mock createRobustEnv
      expect(env.PATH).toContain('/mock-node-bin');
      // Should delete ANTHROPIC_ vars when no provider
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it('includes provider env vars when provider is given', () => {
      const provider = { name: 'P', baseUrl: 'https://test.com', authToken: 'sk-123' };
      const env = buildSessionEnv(provider, false);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://test.com');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-123');
    });

    it('sets MAX_THINKING_TOKENS when thinkingEnabled is true', () => {
      // Ensure VCR_MODE is not set
      delete process.env.VCR_MODE;
      const env = buildSessionEnv(null, true);
      expect(env.MAX_THINKING_TOKENS).toBe('10240');
    });

    it('does not set MAX_THINKING_TOKENS when thinkingEnabled is false', () => {
      const env = buildSessionEnv(null, false);
      expect(env.MAX_THINKING_TOKENS).toBeUndefined();
    });

    it('does not set MAX_THINKING_TOKENS when VCR_MODE is set', () => {
      process.env.VCR_MODE = '1';
      const env = buildSessionEnv(null, true);
      expect(env.MAX_THINKING_TOKENS).toBeUndefined();
      delete process.env.VCR_MODE;
    });

    it('defaults thinkingEnabled to false', () => {
      const env = buildSessionEnv(null);
      expect(env.MAX_THINKING_TOKENS).toBeUndefined();
    });

    it('sets CLAUDE_CODE_EFFORT_LEVEL when effortLevel is provided', () => {
      const env = buildSessionEnv(null, false, 'high');
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
    });

    it('sets CLAUDE_CODE_EFFORT_LEVEL for all valid effort levels', () => {
      for (const level of ['low', 'medium', 'high', 'max', 'auto']) {
        const env = buildSessionEnv(null, false, level);
        expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe(level);
      }
    });

    it('does not set CLAUDE_CODE_EFFORT_LEVEL when effortLevel is null', () => {
      const env = buildSessionEnv(null, false, null);
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    });

    it('does not set CLAUDE_CODE_EFFORT_LEVEL when effortLevel is not provided', () => {
      const env = buildSessionEnv(null, false);
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    });

    it('combines effortLevel with thinkingEnabled and provider env', () => {
      delete process.env.VCR_MODE;
      const provider = { name: 'P', baseUrl: 'https://test.com', authToken: 'sk-123' };
      const env = buildSessionEnv(provider, true, 'max');
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
      expect(env.MAX_THINKING_TOKENS).toBe('10240');
      expect(env.ANTHROPIC_BASE_URL).toBe('https://test.com');
    });
  });

  // ── resolveAgentTypeFromModel ─────────────────────────────────────────

  describe('resolveAgentTypeFromModel', () => {
    it("returns 'claude-code' for null modelId", () => {
      expect(resolveAgentTypeFromModel(null)).toBe('claude-code');
    });

    it("returns 'claude-code' for undefined modelId", () => {
      expect(resolveAgentTypeFromModel(undefined)).toBe('claude-code');
    });

    it("returns 'claude-code' for tier name 'sonnet'", () => {
      modelProviders.getProviderByModelId.mockReturnValue(null);
      expect(resolveAgentTypeFromModel('sonnet')).toBe('claude-code');
    });

    it("returns 'claude-code' for tier name 'opus'", () => {
      modelProviders.getProviderByModelId.mockReturnValue(null);
      expect(resolveAgentTypeFromModel('opus')).toBe('claude-code');
    });

    it("returns 'claude-code' for tier name 'haiku'", () => {
      modelProviders.getProviderByModelId.mockReturnValue(null);
      expect(resolveAgentTypeFromModel('haiku')).toBe('claude-code');
    });

    it("returns 'claude-code' for unknown model ID (graceful fallback)", () => {
      modelProviders.getProviderByModelId.mockReturnValue(null);
      expect(resolveAgentTypeFromModel('some-unknown-model')).toBe('claude-code');
    });

    it("returns 'claude-code' for a model owned by an anthropic-kind provider", () => {
      modelProviders.getProviderByModelId.mockReturnValue({ id: 'p1', kind: 'anthropic' });
      modelProviders.getAgentTypeForProvider.mockReturnValue('claude-code');
      expect(resolveAgentTypeFromModel('claude-sonnet-4')).toBe('claude-code');
      expect(modelProviders.getAgentTypeForProvider).toHaveBeenCalledWith('p1');
    });

    it("returns 'codex' for a model owned by an openai-kind provider", () => {
      modelProviders.getProviderByModelId.mockReturnValue({ id: 'p2', kind: 'openai' });
      modelProviders.getAgentTypeForProvider.mockReturnValue('codex');
      expect(resolveAgentTypeFromModel('gpt-4o')).toBe('codex');
    });

    it("returns 'codex' for a seeded built-in OpenAI model", () => {
      modelProviders.getProviderByModelId.mockReturnValue({ id: 'openai-default', kind: 'openai' });
      modelProviders.getAgentTypeForProvider.mockReturnValue('codex');
      expect(resolveAgentTypeFromModel('gpt-5.5')).toBe('codex');
      expect(modelProviders.getAgentTypeForProvider).toHaveBeenCalledWith('openai-default');
    });

    it("returns 'muse' for a model owned by a meta-kind provider", () => {
      modelProviders.getProviderByModelId.mockReturnValue({ id: 'meta-default', kind: 'meta' });
      modelProviders.getAgentTypeForProvider.mockReturnValue('muse');
      expect(resolveAgentTypeFromModel('muse-spark-1.3')).toBe('muse');
      expect(modelProviders.getAgentTypeForProvider).toHaveBeenCalledWith('meta-default');
    });

    it("falls back to 'claude-code' when getAgentTypeForProvider returns null", () => {
      modelProviders.getProviderByModelId.mockReturnValue({ id: 'p3', kind: 'anthropic' });
      modelProviders.getAgentTypeForProvider.mockReturnValue(null);
      expect(resolveAgentTypeFromModel('weird-model')).toBe('claude-code');
    });
  });

  // ── Provider-aware resolution (Fix 1) ─────────────────────────────────
  // Duplicate modelId values registered under two different providers must
  // resolve to the EXPLICITLY requested provider (e.g. a tier member's own
  // providerId) rather than whichever one the plain model-id lookup happens
  // to prefer.
  describe('provider-aware resolution (duplicate modelId across providers)', () => {
    const sharedModelId = 'shared-model-v1';
    const anthropicProvider = {
      id: 'anthropic-provider',
      kind: 'anthropic',
      models: [{ modelId: sharedModelId }],
    };
    const openaiProvider = {
      id: 'openai-provider',
      kind: 'openai',
      models: [{ modelId: sharedModelId }],
    };

    beforeEach(() => {
      modelProviders.getById.mockImplementation((id) => {
        if (id === anthropicProvider.id) return anthropicProvider;
        if (id === openaiProvider.id) return openaiProvider;
        return null;
      });
      // Plain model-id lookup arbitrarily prefers the Anthropic provider —
      // the point of these tests is that an explicit providerId hint
      // overrides this default when the ids collide.
      modelProviders.getProviderByModelId.mockReturnValue(anthropicProvider);
      modelProviders.getAgentTypeForProvider.mockImplementation((id) => {
        if (id === anthropicProvider.id) return 'claude-code';
        if (id === openaiProvider.id) return 'codex';
        return null;
      });
    });

    it('resolveProviderFromModel resolves the explicitly selected provider, not the plain-lookup default', () => {
      expect(resolveProviderFromModel(sharedModelId, openaiProvider.id)).toBe(openaiProvider);
      expect(resolveProviderFromModel(sharedModelId, anthropicProvider.id)).toBe(anthropicProvider);
    });

    it('resolveAgentTypeFromModel derives the agent type from the explicit provider when ids span agent kinds', () => {
      expect(resolveAgentTypeFromModel(sharedModelId, openaiProvider.id)).toBe('codex');
      expect(resolveAgentTypeFromModel(sharedModelId, anthropicProvider.id)).toBe('claude-code');
    });

    it('falls back to the plain model-id lookup when no providerId hint is given', () => {
      expect(resolveProviderFromModel(sharedModelId)).toBe(anthropicProvider);
      expect(resolveAgentTypeFromModel(sharedModelId)).toBe('claude-code');
    });

    it('falls back to the plain model-id lookup when the hinted provider does not own the model', () => {
      modelProviders.getById.mockReturnValue({ id: 'unrelated-provider', kind: 'openai', models: [] });
      expect(resolveProviderFromModel(sharedModelId, 'unrelated-provider')).toBe(anthropicProvider);
      expect(resolveAgentTypeFromModel(sharedModelId, 'unrelated-provider')).toBe('claude-code');
    });

    it('falls back to the plain model-id lookup when the hinted providerId is unknown', () => {
      modelProviders.getById.mockReturnValue(null);
      expect(resolveProviderFromModel(sharedModelId, 'does-not-exist')).toBe(anthropicProvider);
    });
  });

  describe('built-in OpenAI model resolution', () => {
    it('resolveProviderFromModel returns openai-default for seeded OpenAI models', () => {
      const provider = {
        id: 'openai-default',
        name: 'OpenAI (Official)',
        kind: 'openai',
        isBuiltIn: true,
      };
      modelProviders.getProviderByModelId.mockReturnValue(provider);

      expect(resolveProviderFromModel('gpt-5.5')).toBe(provider);
    });

    it('resolveProviderFromModel returns a duplicate custom provider when repository resolves one', () => {
      const provider = {
        id: 'custom-openai',
        name: 'Custom OpenAI',
        kind: 'openai',
        baseUrl: 'https://proxy.example.com/v1',
        authToken: 'custom-token',
      };
      modelProviders.getProviderByModelId.mockReturnValue(provider);

      expect(resolveProviderFromModel('gpt-5.5')).toBe(provider);
    });
  });

  // ── buildProviderEnv: kind-aware branching ────────────────────────────

  describe('buildProviderEnv (kind-aware)', () => {
    it("anthropic-kind provider emits ANTHROPIC_* keys + tier defaults + API_TIMEOUT_MS + additionalEnvVars", () => {
      const provider = {
        name: 'Anth',
        kind: 'anthropic',
        baseUrl: 'https://anth.example.com',
        authToken: 'sk-a',
        apiTimeoutMs: 30000,
        models: [
          { modelId: 'my-opus', tier: 'opus' },
          { modelId: 'my-sonnet', tier: 'sonnet' },
          { modelId: 'my-haiku', tier: 'haiku' },
        ],
        additionalEnvVars: { EXTRA: 'yes' },
      };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://anth.example.com');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-a');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('sk-a');
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('my-opus');
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('my-sonnet');
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('my-haiku');
      expect(env.API_TIMEOUT_MS).toBe('30000');
      expect(env.EXTRA).toBe('yes');
      // No OPENAI_* leaks
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBeUndefined();
    });

    it("openai-kind provider emits OPENAI_* keys + API_TIMEOUT_MS + additionalEnvVars, no tier env vars", () => {
      const provider = {
        name: 'OAI',
        kind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        authToken: 'sk-o',
        apiTimeoutMs: 45000,
        // Even if models array is present, no ANTHROPIC_DEFAULT_*_MODEL should be emitted.
        models: [
          { modelId: 'gpt-4o', tier: 'opus' },
          { modelId: 'o1-mini', tier: 'sonnet' },
        ],
        additionalEnvVars: { HTTP_PROXY: 'http://proxy.local:8080' },
      };
      const env = buildProviderEnv(provider);
      expect(env.OPENAI_BASE_URL).toBe('https://api.openai.com/v1');
      expect(env.OPENAI_API_KEY).toBe('sk-o');
      expect(env.API_TIMEOUT_MS).toBe('45000');
      expect(env.HTTP_PROXY).toBe('http://proxy.local:8080');
      // No tier→model env vars for OpenAI
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
      // No ANTHROPIC_* leaks
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it("openai-kind provider without authToken does not set OPENAI_API_KEY", () => {
      const provider = { name: 'OAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1' };
      const env = buildProviderEnv(provider);
      expect(env.OPENAI_BASE_URL).toBe('https://api.openai.com/v1');
      expect(env.OPENAI_API_KEY).toBeUndefined();
    });

    it('built-in OpenAI provider does not invent OPENAI_API_KEY or ANTHROPIC_* vars', () => {
      const provider = {
        id: 'openai-default',
        name: 'OpenAI (Official)',
        kind: 'openai',
        isBuiltIn: true,
      };
      const env = buildProviderEnv(provider);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it("additionalEnvVars passes through unchanged for both kinds (HTTP_PROXY, SSL_CERT_FILE regression)", () => {
      const extras = { HTTP_PROXY: 'http://x', HTTPS_PROXY: 'http://y', SSL_CERT_FILE: '/etc/ssl/cert.pem' };
      const anth = buildProviderEnv({ name: 'A', kind: 'anthropic', additionalEnvVars: extras });
      const oai = buildProviderEnv({ name: 'O', kind: 'openai', additionalEnvVars: extras });
      for (const [k, v] of Object.entries(extras)) {
        expect(anth[k]).toBe(v);
        expect(oai[k]).toBe(v);
      }
    });

    it("unknown kind falls back to anthropic behavior (defensive)", () => {
      // Not a valid path in practice (Zod + CHECK reject this), but defensive
      // fallback ensures no runtime crash if a bad provider row leaks through.
      const provider = { name: 'Odd', kind: 'martian', baseUrl: 'x', authToken: 't' };
      const env = buildProviderEnv(provider);
      expect(env.ANTHROPIC_BASE_URL).toBe('x');
      expect(env.ANTHROPIC_API_KEY).toBe('t');
    });
  });

  // ── buildSessionEnv: kind-aware stripping + claude-only gating ────────

  describe('buildSessionEnv (kind-aware)', () => {
    const savedAnthApiKey = process.env.ANTHROPIC_API_KEY;
    const savedAnthAuth = process.env.ANTHROPIC_AUTH_TOKEN;
    const savedAnthBase = process.env.ANTHROPIC_BASE_URL;
    const savedOaiKey = process.env.OPENAI_API_KEY;
    const savedOaiBase = process.env.OPENAI_BASE_URL;
    const savedOaiApiBase = process.env.OPENAI_API_BASE;
    const savedOaiOrgId = process.env.OPENAI_ORG_ID;
    const savedOaiProject = process.env.OPENAI_PROJECT;

    afterEach(() => {
      // Restore any env vars we may have toggled in these tests
      const restore = (k, v) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      restore('ANTHROPIC_API_KEY', savedAnthApiKey);
      restore('ANTHROPIC_AUTH_TOKEN', savedAnthAuth);
      restore('ANTHROPIC_BASE_URL', savedAnthBase);
      restore('OPENAI_API_KEY', savedOaiKey);
      restore('OPENAI_BASE_URL', savedOaiBase);
      restore('OPENAI_API_BASE', savedOaiApiBase);
      restore('OPENAI_ORG_ID', savedOaiOrgId);
      restore('OPENAI_PROJECT', savedOaiProject);
    });

    it('openai provider: does not set MAX_THINKING_TOKENS even when thinkingEnabled=true', () => {
      delete process.env.VCR_MODE;
      const provider = { name: 'O', kind: 'openai', baseUrl: 'https://api.openai.com/v1', authToken: 'sk-o' };
      const env = buildSessionEnv(provider, true, 'high');
      expect(env.MAX_THINKING_TOKENS).toBeUndefined();
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBe('sk-o');
      expect(env.OPENAI_BASE_URL).toBe('https://api.openai.com/v1');
    });

    it('openai provider: strips ANTHROPIC_* that leaked from process.env', () => {
      process.env.ANTHROPIC_API_KEY = 'host-key';
      process.env.ANTHROPIC_AUTH_TOKEN = 'host-auth';
      process.env.ANTHROPIC_BASE_URL = 'https://host-base';
      const provider = { name: 'O', kind: 'openai', baseUrl: 'u', authToken: 'k' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      // Provider's own OPENAI vars should still be present
      expect(env.OPENAI_API_KEY).toBe('k');
      expect(env.OPENAI_BASE_URL).toBe('u');
    });

    it('anthropic provider: unchanged Claude-only behavior (regression)', () => {
      delete process.env.VCR_MODE;
      const provider = { name: 'A', kind: 'anthropic', baseUrl: 'https://test.com', authToken: 'sk-a' };
      const env = buildSessionEnv(provider, true, 'max');
      expect(env.MAX_THINKING_TOKENS).toBe('10240');
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
      expect(env.ANTHROPIC_API_KEY).toBe('sk-a');
      expect(env.ANTHROPIC_BASE_URL).toBe('https://test.com');
    });

    it('anthropic provider: strips stray OPENAI_* from host env', () => {
      process.env.OPENAI_API_KEY = 'host-oai';
      process.env.OPENAI_BASE_URL = 'https://host-oai-base';
      const provider = { name: 'A', kind: 'anthropic', authToken: 'sk-a' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBeUndefined();
    });

    it('provider=null: strips BOTH ANTHROPIC_* and OPENAI_* from host env', () => {
      process.env.ANTHROPIC_API_KEY = 'host-a';
      process.env.ANTHROPIC_AUTH_TOKEN = 'host-a-auth';
      process.env.ANTHROPIC_BASE_URL = 'https://host-a-base';
      process.env.OPENAI_API_KEY = 'host-o';
      process.env.OPENAI_BASE_URL = 'https://host-o-base';
      const env = buildSessionEnv(null, false, null);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBeUndefined();
    });

    // ── OpenAI auth leak fix: strip host OPENAI_* when provider doesn't set them ──

    it('openai provider with no authToken: strips host OPENAI_API_KEY so CLI uses own auth', () => {
      process.env.OPENAI_API_KEY = 'host-key-should-be-stripped';
      process.env.OPENAI_BASE_URL = 'https://host-base-should-be-stripped';
      process.env.OPENAI_ORG_ID = 'org-should-be-stripped';
      process.env.OPENAI_PROJECT = 'proj-should-be-stripped';
      const provider = { name: 'O', kind: 'openai' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.OPENAI_BASE_URL).toBeUndefined();
      expect(env.OPENAI_ORG_ID).toBeUndefined();
      expect(env.OPENAI_PROJECT).toBeUndefined();
    });

    it('openai provider with no authToken: preserves CLI environment for Codex MCP servers', () => {
      try {
        process.env.GITHUB_TOKEN = 'github-token-for-mcp';
        process.env.FIRECRAWL_API_KEY = 'firecrawl-token-for-mcp';
        const provider = { name: 'O', kind: 'openai' };
        const env = buildSessionEnv(provider, false, null);
        expect(env.HOME).toBeDefined();
        expect(env.PATH).toBeDefined();
        expect(env.PATH).toContain('/mock-node-bin');
        expect(env.GITHUB_TOKEN).toBe('github-token-for-mcp');
        expect(env.FIRECRAWL_API_KEY).toBe('firecrawl-token-for-mcp');
      } finally {
        delete process.env.GITHUB_TOKEN;
        delete process.env.FIRECRAWL_API_KEY;
      }
    });

    it('openai provider with no authToken: strips ANTHROPIC_* too', () => {
      process.env.ANTHROPIC_API_KEY = 'should-be-stripped';
      process.env.ANTHROPIC_BASE_URL = 'https://should-be-stripped';
      const provider = { name: 'O', kind: 'openai' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it('openai provider with no authToken: additionalEnvVars are preserved', () => {
      const provider = {
        name: 'O',
        kind: 'openai',
        additionalEnvVars: { OPENAI_API_KEY: 'custom-key-via-additional' },
      };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_API_KEY).toBe('custom-key-via-additional');
    });

    it('openai provider with authToken: provider token wins over host OPENAI_API_KEY', () => {
      process.env.OPENAI_API_KEY = 'host-key';
      const provider = { name: 'O', kind: 'openai', authToken: 'provider-key' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_API_KEY).toBe('provider-key');
    });

    it('openai provider with baseUrl: provider URL wins over host OPENAI_BASE_URL', () => {
      process.env.OPENAI_BASE_URL = 'https://host-url';
      const provider = { name: 'O', kind: 'openai', baseUrl: 'https://provider-url', authToken: 'sk-key' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_BASE_URL).toBe('https://provider-url');
    });

    it('openai provider: OPENAI_API_KEY set via additionalEnvVars is preserved', () => {
      // This is now covered by the whitelist test above, but keep as an explicit regression test
      process.env.OPENAI_API_KEY = 'host-key';
      const provider = {
        name: 'O',
        kind: 'openai',
        additionalEnvVars: { OPENAI_API_KEY: 'custom-key-via-additional' },
      };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_API_KEY).toBe('custom-key-via-additional');
    });

    it('openai provider with no config: strips host OPENAI_API_BASE (older alias)', () => {
      process.env.OPENAI_API_BASE = 'https://host-api-base';
      const provider = { name: 'O', kind: 'openai' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.OPENAI_API_BASE).toBeUndefined();
    });

    // ── Meta / Muse kind ──

    it('meta provider: does not set Claude-only env vars', () => {
      delete process.env.VCR_MODE;
      const provider = { name: 'M', kind: 'meta', authToken: 'unused-in-v1' };
      const env = buildSessionEnv(provider, true, 'high');
      expect(env.MAX_THINKING_TOKENS).toBeUndefined();
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    });

    it('meta provider: strips ANTHROPIC_*, OPENAI_*, and GEMINI_* host env', () => {
      process.env.ANTHROPIC_API_KEY = 'host-a';
      process.env.OPENAI_API_KEY = 'host-o';
      const provider = { name: 'M', kind: 'meta' };
      const env = buildSessionEnv(provider, false, null);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.GEMINI_API_KEY).toBeUndefined();
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENAI_API_KEY;
    });

    it('meta provider: preserves user git/gh credential vars for the Muse host', () => {
      let savedSshSock;
      let savedGhToken;
      let hadSshSock = false;
      let hadGhToken = false;
      try {
        hadSshSock = Object.hasOwn(process.env, 'SSH_AUTH_SOCK');
        savedSshSock = process.env.SSH_AUTH_SOCK;
        hadGhToken = Object.hasOwn(process.env, 'GH_TOKEN');
        savedGhToken = process.env.GH_TOKEN;
        process.env.SSH_AUTH_SOCK = '/tmp/test-ssh-agent.sock';
        process.env.GH_TOKEN = 'gh-token-for-muse';
        const provider = { name: 'M', kind: 'meta' };
        const env = buildSessionEnv(provider, false, null);
        expect(env.SSH_AUTH_SOCK).toBe('/tmp/test-ssh-agent.sock');
        expect(env.GH_TOKEN).toBe('gh-token-for-muse');
        expect(env.HOME).toBeDefined();
        expect(env.PATH).toBeTruthy();
      } finally {
        if (hadSshSock) process.env.SSH_AUTH_SOCK = savedSshSock;
        else delete process.env.SSH_AUTH_SOCK;
        if (hadGhToken) process.env.GH_TOKEN = savedGhToken;
        else delete process.env.GH_TOKEN;
      }
    });

    it('meta provider: additionalEnvVars are preserved as the escape hatch', () => {
      const provider = {
        name: 'M',
        kind: 'meta',
        additionalEnvVars: { CUSTOM_MUSE_VAR: 'custom-value' },
      };
      const env = buildSessionEnv(provider, false, null);
      expect(env.CUSTOM_MUSE_VAR).toBe('custom-value');
    });

    it('provider additionalEnvVars override login-shell-derived values', () => {
      const shellEnv = { GIT_TEST_SENTINEL_VAR: 'shell-value' };
      const withoutOverride = buildSessionEnv({ name: 'M', kind: 'meta' }, false, null, { shellEnv });
      expect(withoutOverride.GIT_TEST_SENTINEL_VAR).toBe('shell-value');

      const provider = {
        name: 'M',
        kind: 'meta',
        additionalEnvVars: { GIT_TEST_SENTINEL_VAR: 'provider-wins' },
      };
      const env = buildSessionEnv(provider, false, null, { shellEnv });
      expect(env.GIT_TEST_SENTINEL_VAR).toBe('provider-wins');
    });

    it('xai provider: strips host provider secrets including XAI_API_KEY and ignores configured tokens', () => {
      process.env.ANTHROPIC_API_KEY = 'host-a';
      process.env.OPENAI_API_KEY = 'host-o';
      process.env.GEMINI_API_KEY = 'host-g';
      process.env.XAI_API_KEY = 'host-xai';
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const env = buildSessionEnv({
          name: 'xAI (Official)',
          kind: 'xai',
          authToken: 'should-not-leak',
          baseUrl: 'https://example.invalid',
          additionalEnvVars: { CUSTOM_GROK_VAR: 'kept' },
        }, true, 'max');
        expect(env.XAI_API_KEY).toBeUndefined();
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.OPENAI_API_KEY).toBeUndefined();
        expect(env.GEMINI_API_KEY).toBeUndefined();
        expect(env.MAX_THINKING_TOKENS).toBeUndefined();
        expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
        expect(env.CUSTOM_GROK_VAR).toBe('kept');
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        delete process.env.ANTHROPIC_API_KEY;
        delete process.env.OPENAI_API_KEY;
        delete process.env.GEMINI_API_KEY;
        delete process.env.XAI_API_KEY;
      }
    });

    it('xai provider: additionalEnvVars may reintroduce XAI_API_KEY as an explicit escape hatch', () => {
      const env = buildSessionEnv({
        name: 'xAI (Official)',
        kind: 'xai',
        additionalEnvVars: { XAI_API_KEY: 'explicit' },
      }, false, null);
      expect(env.XAI_API_KEY).toBe('explicit');
    });
  });

  // ── Built-in Anthropic tier-member parity (PR review finding 1) ──────
  // A validated Official Anthropic tier member reaches `buildSessionEnv` as
  // the FULL built-in provider object (strict identity keeps it for
  // dispatch/metadata — see tierStrictProvider.test.js), while the same
  // model selected directly arrives as the SDK-default null provider. Both
  // shapes must sanitize inherited ANTHROPIC_* routing/authentication
  // variables identically — otherwise a tier can route prompts to a host
  // proxy/account while metadata claims Official Anthropic.
  //
  // These tests pin env construction for the exact object shape strict
  // resolution returns; they pass provider objects directly because
  // `buildSessionEnv` never touches the database. Tier-path resolution
  // itself is covered against the real catalog in tierStrictProvider.test.js
  // and the sessionExecution/sessionContinuation dispatch tests below.
  describe('buildSessionEnv (built-in Anthropic tier parity)', () => {
    const HOST_VARS = {
      ANTHROPIC_API_KEY: 'synthetic-host-api-key',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-host-auth-token',
      ANTHROPIC_BASE_URL: 'https://synthetic-host-proxy.example.com',
      OPENAI_API_KEY: 'synthetic-host-openai-key',
      OPENAI_BASE_URL: 'https://synthetic-host-openai.example.com',
      GEMINI_API_KEY: 'synthetic-host-gemini-key',
    };

    // The exact shape strict tier resolution returns for a validated
    // Official member: full provider object, SDK-default runtime (no
    // baseUrl/authToken — built-ins cannot configure them).
    const builtInProvider = {
      id: 'anthropic-default',
      name: 'Anthropic (Official)',
      kind: 'anthropic',
      isBuiltIn: true,
      models: [{ modelId: 'claude-opus-5' }],
    };

    const savedHostVars = {};

    beforeEach(() => {
      for (const [key, value] of Object.entries(HOST_VARS)) {
        savedHostVars[key] = process.env[key];
        process.env[key] = value;
      }
    });

    afterEach(() => {
      for (const key of Object.keys(HOST_VARS)) {
        if (savedHostVars[key] === undefined) delete process.env[key];
        else process.env[key] = savedHostVars[key];
      }
    });

    it('strips inherited ANTHROPIC_* host env for a validated Official member object', () => {
      const env = buildSessionEnv(builtInProvider, false, null);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it('matches direct SDK-default sanitization, including shell-probe values', () => {
      const shellEnv = {
        ANTHROPIC_API_KEY: 'synthetic-shell-api-key',
        ANTHROPIC_AUTH_TOKEN: 'synthetic-shell-auth-token',
        ANTHROPIC_BASE_URL: 'https://synthetic-shell-proxy.example.com',
      };
      const tiered = buildSessionEnv(builtInProvider, true, 'high', { shellEnv });
      const direct = buildSessionEnv(null, true, 'high', { shellEnv });
      for (const key of Object.keys(HOST_VARS)) {
        expect(tiered[key]).toBeUndefined();
        expect(direct[key]).toBeUndefined();
      }
      // Thinking/effort settings are preserved on the tier path.
      expect(tiered.MAX_THINKING_TOKENS).toBe('10240');
      expect(tiered.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
    });

    it('control: a custom Anthropic provider still applies its configured endpoint and credentials', () => {
      const custom = {
        name: 'Custom Proxy',
        kind: 'anthropic',
        baseUrl: 'https://custom-proxy.example.com',
        authToken: 'synthetic-custom-token',
      };
      const env = buildSessionEnv(custom, false, null);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://custom-proxy.example.com');
      expect(env.ANTHROPIC_API_KEY).toBe('synthetic-custom-token');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('synthetic-custom-token');
    });
  });

  // Finding #5: a token/baseUrl configured on a meta provider is a silent
  // no-op (host `muse auth` always wins) — warn visibly instead of ignoring
  // it. Chose warn-and-ignore over reject so existing saved providers keep
  // working; the additionalEnvVars escape hatch is unaffected.
  describe('buildProviderEnv (meta authToken)', () => {
    let warn;
    beforeEach(() => {
      warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      warn.mockRestore();
    });

    it('warns and ignores authToken/baseUrl on a meta provider', () => {
      const env = buildProviderEnv({ name: 'M', kind: 'meta', authToken: 'sk-x', baseUrl: 'https://x.example.com' });
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0].join(' ')).toMatch(/ignored/i);
    });

    it('stays silent when no token or baseUrl is configured', () => {
      buildProviderEnv({ name: 'M', kind: 'meta' });
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
