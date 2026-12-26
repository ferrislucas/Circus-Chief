import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { modelProviders, modelTiers } from '../database.js';
import { resolveTierWriteError, validateDefaultModelAndProvider, validateModelId, validateModelAndProvider, validateTierMembers } from './model-validation.js';
import { buildTierRef } from '@circuschief/shared';

describe('validateModelId', () => {
  it('accepts a built-in model id', () => {
    expect(validateModelId('gpt-5.6-sol')).toEqual({ value: 'gpt-5.6-sol' });
  });

  it('accepts tier aliases case-insensitively', () => {
    expect(validateModelId('opus')).toEqual({ value: 'opus' });
    expect(validateModelId('OpUs')).toEqual({ value: 'OpUs' });
  });

  it('accepts null, undefined, and empty string by default', () => {
    expect(validateModelId(null)).toEqual({ value: null });
    expect(validateModelId(undefined)).toEqual({ value: undefined });
    expect(validateModelId('')).toEqual({ value: '' });
  });

  it('rejects non-string values', () => {
    expect(validateModelId(123)).toEqual({ error: 'model must be a string or null' });
  });

  it('rejects unknown model ids and lists valid ids', () => {
    const result = validateModelId('not-a-real-model');

    expect(result.error).toContain('Invalid model id "not-a-real-model"');
    expect(result.error).toContain('Valid model ids are:');
    expect(result.error).toContain('gpt-5.6-sol');
    expect(result.error).toContain('opus');
  });

  it('lists disabled built-in gpt-5.5 as a valid historical model id', () => {
    const result = validateModelId('not-a-real-model');
    expect(result.error).toContain('gpt-5.5');
  });

  it('accepts a retained legacy compatibility row no longer in the live catalog (upgraded DB)', () => {
    // Models retired from the OPENAI_MODELS/CLAUDE_MODELS
    // constants entirely (as opposed to merely reclassified `lifecycle:
    // 'older'`) still keep their historical `provider_models` row so
    // existing sessions referencing them keep validating server-side.
    const now = Date.now();
    modelProviders.db
      .prepare(
        `INSERT INTO provider_models (id, provider_id, model_id, display_name, description, tier, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run('openai-legacy-validation-test', 'openai-default', 'gpt-legacy-validation-test', 'GPT Legacy', 'Retired', 'custom', now);

    try {
      expect(validateModelId('gpt-legacy-validation-test')).toEqual({ value: 'gpt-legacy-validation-test' });
    } finally {
      modelProviders.db.prepare('DELETE FROM provider_models WHERE id = ?').run('openai-legacy-validation-test');
    }
  });

  it('accepts user-registered custom model ids', () => {
    const provider = modelProviders.create({
      name: 'Custom OpenAI',
      kind: 'openai',
      baseUrl: 'https://api.openai.example/v1',
      authToken: 'token',
    });
    modelProviders.addModel(provider.id, {
      modelId: 'custom-model-validation-test',
      displayName: 'Custom Model',
      tier: 'custom',
    });

    try {
      expect(validateModelId('custom-model-validation-test')).toEqual({
        value: 'custom-model-validation-test',
      });
    } finally {
      modelProviders.delete(provider.id);
    }
  });

  describe('Model Tier references', () => {
    function makeProviderWithModel(kind, modelId) {
      const provider = modelProviders.create({
        name: `Tier-ref test provider (${kind}/${modelId})`,
        kind,
        baseUrl: 'https://api.example.com/v1',
        authToken: 'token',
      });
      modelProviders.addModel(provider.id, { modelId, displayName: modelId, tier: 'custom' });
      return provider;
    }

    it('accepts a tier ref that resolves to an enabled member', () => {
      const provider = makeProviderWithModel('openai', 'tier-ref-valid-model');
      const tier = modelTiers.create({
        name: 'Tier Ref Valid Test',
        members: [{ providerId: provider.id, modelId: 'tier-ref-valid-model', position: 0 }],
      });

      try {
        expect(validateModelId(buildTierRef(tier.id))).toEqual({ value: buildTierRef(tier.id) });
      } finally {
        modelTiers.delete(tier.id);
        modelProviders.delete(provider.id);
      }
    });

    it('rejects a malformed tier ref (empty id)', () => {
      const result = validateModelId('tier::');
      expect(result.error).toContain('malformed tier reference');
    });

    it('rejects a tier ref for an unknown tier id', () => {
      const result = validateModelId(buildTierRef('00000000-0000-0000-0000-000000000000'));
      expect(result.error).toContain('does not exist or has no enabled members');
    });

    it('rejects a tier ref whose tier has no enabled members', () => {
      const tier = modelTiers.create({ name: 'Tier Ref Empty Test', members: [] });
      try {
        const result = validateModelId(buildTierRef(tier.id));
        expect(result.error).toContain('does not exist or has no enabled members');
      } finally {
        modelTiers.delete(tier.id);
      }
    });

    it('rejects a tier ref whose only member was deleted from its provider', () => {
      const provider = modelProviders.create({
        name: 'Tier-ref orphan test provider',
        kind: 'openai',
        baseUrl: 'https://api.example.com/v1',
        authToken: 'token',
      });
      const model = modelProviders.addModel(provider.id, {
        modelId: 'tier-ref-orphan-model',
        displayName: 'tier-ref-orphan-model',
        tier: 'custom',
      });
      const tier = modelTiers.create({
        name: 'Tier Ref Orphan Test',
        members: [{ providerId: provider.id, modelId: 'tier-ref-orphan-model', position: 0 }],
      });

      try {
        modelProviders.removeModel(model.id);
        const result = validateModelId(buildTierRef(tier.id));
        expect(result.error).toContain('does not exist or has no enabled members');
      } finally {
        modelTiers.delete(tier.id);
        modelProviders.delete(provider.id);
      }
    });
  });
});

describe('alias provider availability', () => {
  it('rejects an unhinted alias when its Anthropic owner is disabled', () => {
    const db = modelProviders.db;
    const original = db.prepare('SELECT enabled FROM providers WHERE id = ?').get('anthropic-default').enabled;
    db.prepare('UPDATE providers SET enabled = 0 WHERE id = ?').run('anthropic-default');
    try {
      expect(validateModelAndProvider('SoNnEt', null).error).toMatch(/disabled/i);
      expect(validateDefaultModelAndProvider('SoNnEt', null).error).toMatch(/disabled/i);
    } finally {
      db.prepare('UPDATE providers SET enabled = ? WHERE id = ?').run(original, 'anthropic-default');
    }
  });
});

describe('validateModelAndProvider', () => {
  it('passes through a concrete model with its providerId', () => {
    const provider = modelProviders.create({ name: 'Concrete pair test', kind: 'openai' });
    modelProviders.addModel(provider.id, { modelId: 'concrete-pair-test-model', displayName: 'Concrete pair test model' });
    try {
      expect(validateModelAndProvider('concrete-pair-test-model', provider.id)).toEqual({
        model: 'concrete-pair-test-model',
        providerId: provider.id,
      });
    } finally {
      modelProviders.delete(provider.id);
    }
  });

  it('rejects a non-string providerId without a database lookup', () => {
    expect(validateModelAndProvider('gpt-5.6-sol', 123)).toEqual({
      error: 'providerId must be a string or null',
    });
    expect(validateModelAndProvider('gpt-5.6-sol', { id: 'openai-default' })).toEqual({
      error: 'providerId must be a string or null',
    });
  });

  it('normalizes providerId to null for a valid tier ref', () => {
    const provider = modelProviders.create({
      name: 'Tier + provider normalization test',
      kind: 'openai',
      baseUrl: 'https://api.example.com/v1',
      authToken: 'token',
    });
    modelProviders.addModel(provider.id, {
      modelId: 'tier-provider-norm-model',
      displayName: 'Norm Model',
      tier: 'custom',
    });
    const tier = modelTiers.create({
      name: 'Tier + provider normalization test',
      members: [{ providerId: provider.id, modelId: 'tier-provider-norm-model', position: 0 }],
    });

    try {
      const ref = buildTierRef(tier.id);
      expect(validateModelAndProvider(ref, null)).toEqual({ model: ref, providerId: null });
      expect(validateModelAndProvider(ref, undefined)).toEqual({ model: ref, providerId: null });
    } finally {
      modelTiers.delete(tier.id);
      modelProviders.delete(provider.id);
    }
  });

  it('rejects a concrete providerId supplied alongside a tier ref', () => {
    const provider = modelProviders.create({
      name: 'Tier + stray provider test',
      kind: 'openai',
      baseUrl: 'https://api.example.com/v1',
      authToken: 'token',
    });
    modelProviders.addModel(provider.id, {
      modelId: 'tier-stray-provider-model',
      displayName: 'Stray Model',
      tier: 'custom',
    });
    const tier = modelTiers.create({
      name: 'Tier + stray provider test',
      members: [{ providerId: provider.id, modelId: 'tier-stray-provider-model', position: 0 }],
    });

    try {
      const ref = buildTierRef(tier.id);
      const result = validateModelAndProvider(ref, provider.id);
      expect(result.error).toContain('providerId must be null when model is a tier reference');
    } finally {
      modelTiers.delete(tier.id);
      modelProviders.delete(provider.id);
    }
  });

  it('propagates the underlying model validation error', () => {
    expect(validateModelAndProvider('not-a-real-model', null).error).toContain('Invalid model id');
  });
});

describe('validateDefaultModelAndProvider', () => {
  it('rejects an explicit provider that does not own the defaulted model (finding #3)', () => {
    const provider = modelProviders.create({ name: 'Default pair test', kind: 'openai' });
    try {
      // The provider owns no models at all: a defaulted model that resolves
      // elsewhere paired with a non-owning explicit provider is a mismatch —
      // an actionable error, never a silent reroute.
      const result = validateDefaultModelAndProvider('gpt-5.6-sol', provider.id, { providerExplicit: true });
      expect(result.error).toBeTruthy();
      expect(result.error).toContain('gpt-5.6-sol');
      expect(result.error).toContain(provider.id);
    } finally {
      modelProviders.delete(provider.id);
    }
  });

  it('availability-checks inherited defaults and passes an enabled pair through untouched', () => {
    // A present-but-mismatched inherited hint is an actionable error, not a
    // silent reroute (finding #3).
    const mismatch = validateDefaultModelAndProvider('gpt-5.6-sol', 'some-default-provider');
    expect(mismatch.error).toBeTruthy();
    expect(mismatch.error).toContain('gpt-5.6-sol');
    // The enabled built-in owner resolves cleanly; the hint-less cascade
    // keeps the null provider (SDK convention for the official Anthropic
    // owner).
    expect(validateDefaultModelAndProvider('gpt-5.6-sol', null)).toEqual({
      model: 'gpt-5.6-sol',
      providerId: null,
    });
  });

  it('clears the provider for a tier-ref model', () => {
    const provider = modelProviders.create({
      name: 'Default tier test',
      kind: 'openai',
      baseUrl: 'https://api.example.com/v1',
      authToken: 'token',
    });
    modelProviders.addModel(provider.id, {
      modelId: 'default-tier-model',
      displayName: 'Default Tier Model',
      tier: 'custom',
    });
    const tier = modelTiers.create({
      name: 'Default tier test',
      members: [{ providerId: provider.id, modelId: 'default-tier-model', position: 0 }],
    });

    try {
      const ref = buildTierRef(tier.id);
      expect(validateDefaultModelAndProvider(ref, provider.id, { providerExplicit: true })).toEqual({
        model: ref,
        providerId: null,
      });
    } finally {
      modelTiers.delete(tier.id);
      modelProviders.delete(provider.id);
    }
  });

  it('rejects an unknown explicitly supplied provider', () => {
    expect(validateDefaultModelAndProvider('gpt-5.6-sol', 'no-such-provider', { providerExplicit: true })).toEqual({
      error: 'Invalid providerId "no-such-provider"',
    });
  });
});

// ── Work Item 3: catalog/ownership validation for tier members ─────────────

describe('validateTierMembers', () => {
  it('accepts an empty member list', () => {
    expect(validateTierMembers([])).toEqual({ value: [] });
  });

  it('accepts a valid single-provider member list', () => {
    const provider = modelProviders.create({ name: 'Tier Members Valid Provider', kind: 'anthropic' });
    modelProviders.addModel(provider.id, { modelId: 'tier-members-valid-model', displayName: 'Model' });
    const members = [{ providerId: provider.id, modelId: 'tier-members-valid-model', position: 0 }];

    expect(validateTierMembers(members)).toEqual({ value: members });
  });

  it('accepts a valid cross-provider member list, preserving configured order', () => {
    const providerA = modelProviders.create({ name: 'Tier Members Cross A', kind: 'anthropic' });
    const providerB = modelProviders.create({ name: 'Tier Members Cross B', kind: 'openai' });
    modelProviders.addModel(providerA.id, { modelId: 'cross-model-a', displayName: 'A' });
    modelProviders.addModel(providerB.id, { modelId: 'cross-model-b', displayName: 'B' });
    const members = [
      { providerId: providerB.id, modelId: 'cross-model-b', position: 0 },
      { providerId: providerA.id, modelId: 'cross-model-a', position: 1 },
    ];

    expect(validateTierMembers(members)).toEqual({ value: members });
  });

  it('rejects an unknown provider id', () => {
    const result = validateTierMembers([
      { providerId: 'nonexistent-provider', modelId: 'whatever', position: 0 },
    ]);
    expect(result.error).toContain('nonexistent-provider');
  });

  it('rejects an unknown model id for a real provider', () => {
    const provider = modelProviders.create({ name: 'Tier Members Unknown Model Provider', kind: 'anthropic' });
    const result = validateTierMembers([
      { providerId: provider.id, modelId: 'not-a-real-model-id', position: 0 },
    ]);
    expect(result.error).toContain('not-a-real-model-id');
    expect(result.error).toContain(provider.id);
  });

  it('rejects a real model id paired with the wrong provider', () => {
    // gpt-5.5 is owned by the built-in openai-default provider, not anthropic-default.
    const result = validateTierMembers([
      { providerId: 'anthropic-default', modelId: 'gpt-5.5', position: 0 },
    ]);
    expect(result.error).toContain('gpt-5.5');
    expect(result.error).toContain('anthropic-default');
  });

  it('rejects the whole list atomically when it contains a mix of valid and invalid members', () => {
    const provider = modelProviders.create({ name: 'Tier Members Mixed Provider', kind: 'anthropic' });
    modelProviders.addModel(provider.id, { modelId: 'mixed-valid-model', displayName: 'Valid' });
    const result = validateTierMembers([
      { providerId: provider.id, modelId: 'mixed-valid-model', position: 0 },
      { providerId: provider.id, modelId: 'mixed-invalid-model', position: 1 },
    ]);
    expect(result.error).toBeDefined();
    expect(result.error).toContain('mixed-invalid-model');
  });

  it('rejects a disabled model with an actionable error', () => {
    const result = validateTierMembers([
      { providerId: 'anthropic-default', modelId: 'claude-opus-4-8', position: 0 },
    ]);
    expect(result.error).toContain('claude-opus-4-8');
    expect(result.error).toContain('disabled');
  });

  it('rejects a model owned by a disabled provider with an actionable error', () => {
    const provider = modelProviders.create({ name: 'Tier Members Disabled Provider', kind: 'anthropic' });
    modelProviders.addModel(provider.id, { modelId: 'disabled-provider-model', displayName: 'Model' });
    modelProviders.update(provider.id, { enabled: false });

    const result = validateTierMembers([
      { providerId: provider.id, modelId: 'disabled-provider-model', position: 0 },
    ]);
    expect(result.error).toContain(provider.id);
    expect(result.error).toContain('disabled');
  });
});

describe('concrete availability enforcement (finding #3)', () => {
  let providerId;
  let restored;
  // Resolved per test: the real in-memory database is initialized by the
  // global setup's beforeEach, never at module scope.
  const db = () => modelProviders.db;

  function seedDisabledOwner({ disableProvider = true, disableModel = false } = {}) {
    const provider = modelProviders.create({ name: 'Disabled owner fixture', kind: 'openai' });
    modelProviders.addModel(provider.id, { modelId: 'gpt-disabled-fixture', displayName: 'Disabled fixture model' });
    if (disableProvider) db().prepare('UPDATE providers SET enabled = 0 WHERE id = ?').run(provider.id);
    if (disableModel) db().prepare('UPDATE provider_models SET enabled = 0 WHERE provider_id = ?').run(provider.id);
    return provider.id;
  }

  beforeEach(() => {
    restored = [];
    providerId = null;
  });

  afterEach(() => {
    if (providerId) modelProviders.delete(providerId);
    for (const undo of restored.splice(0)) undo();
  });

  it('rejects an unhinted registered model whose owner is disabled, naming the provider', () => {
    providerId = seedDisabledOwner();
    const result = validateModelAndProvider('gpt-disabled-fixture', undefined);
    expect(result.error).toBeTruthy();
    expect(result.error).toContain('gpt-disabled-fixture');
    expect(result.error).toContain(providerId);
    expect(result.error).toMatch(/disabled/i);
  });

  it('rejects an unhinted registered model whose row is disabled', () => {
    providerId = seedDisabledOwner({ disableProvider: false, disableModel: true });
    const result = validateModelAndProvider('gpt-disabled-fixture', undefined);
    expect(result.error).toMatch(/disabled/i);
  });

  it('accepts an unhinted registered model whose pair is enabled', () => {
    providerId = seedDisabledOwner({ disableProvider: false, disableModel: false });
    expect(validateModelAndProvider('gpt-disabled-fixture', undefined)).toEqual({
      model: 'gpt-disabled-fixture',
      providerId: null,
    });
  });

  it('validates availability of an inherited concrete default even without an explicit provider', () => {
    providerId = seedDisabledOwner();
    const result = validateDefaultModelAndProvider('gpt-disabled-fixture', null, { providerExplicit: false });
    expect(result.error).toMatch(/disabled/i);
    expect(result.error).toContain(providerId);
  });

  it('rejects a present-but-mismatched inherited provider hint instead of rerouting', () => {
    const owner = modelProviders.create({ name: 'Mismatch owner fixture', kind: 'openai' });
    modelProviders.addModel(owner.id, { modelId: 'gpt-mismatch-fixture', displayName: 'Mismatch fixture model' });
    providerId = owner.id;
    const result = validateDefaultModelAndProvider('gpt-mismatch-fixture', 'some-other-provider', { providerExplicit: false });
    expect(result.error).toBeTruthy();
    expect(result.error).toContain('gpt-mismatch-fixture');
    // Never reroute: the error must not bless a different provider as owner.
    expect(result.error).not.toContain(owner.id);
  });

  it('rejects an explicit disabled provider (existence is not enough)', () => {
    providerId = seedDisabledOwner();
    const result = validateDefaultModelAndProvider('gpt-disabled-fixture', providerId, { providerExplicit: true });
    expect(result.error).toMatch(/disabled/i);
    expect(result.error).toContain(providerId);
  });

  it('still accepts an enabled alias + enabled anthropic-default and rejects a disabled one', () => {
    const original = db().prepare('SELECT enabled FROM providers WHERE id = ?').get('anthropic-default').enabled;
    restored.push(() => db().prepare('UPDATE providers SET enabled = ? WHERE id = ?').run(original, 'anthropic-default'));
    expect(validateModelAndProvider('sonnet', undefined)).toEqual({ model: 'sonnet', providerId: null });
    db().prepare('UPDATE providers SET enabled = 0 WHERE id = ?').run('anthropic-default');
    expect(validateModelAndProvider('sonnet', undefined).error).toMatch(/disabled|unavailable/i);
    expect(validateDefaultModelAndProvider('sonnet', undefined, { providerExplicit: false }).error).toMatch(/disabled|unavailable/i);
  });
});

describe('resolveTierWriteError', () => {
  it('maps repository validation errors to their statusCode instead of 500', () => {
    const error = new Error('Duplicate tier member provider/model pair');
    error.statusCode = 400;
    expect(resolveTierWriteError(error)).toEqual({
      status: 400,
      message: 'Duplicate tier member provider/model pair',
    });
  });

  it('maps duplicate names to 409', () => {
    expect(resolveTierWriteError(new Error('UNIQUE constraint failed: model_tiers.name'))).toEqual({
      status: 409,
      message: 'A tier with that name already exists',
    });
  });

  it('does not report member-table races as name conflicts', () => {
    expect(resolveTierWriteError(
      new Error('UNIQUE constraint failed: model_tier_members.tier_id, model_tier_members.position'),
    )).toEqual({
      status: 500,
      message: 'Failed to update tier members due to a conflicting change; please retry',
    });
  });

  it('maps unknown errors to 500', () => {
    expect(resolveTierWriteError(new Error('boom'))).toEqual({ status: 500, message: 'boom' });
  });
});
