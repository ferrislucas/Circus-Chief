import { describe, it, expect, beforeEach } from 'vitest';
import { modelProviders, projects, sessions } from '../database.js';
import {
  BUILT_IN_ANTHROPIC_PROVIDER_ID,
  BUILT_IN_OPENAI_PROVIDER_ID,
  DEFAULT_ANTHROPIC_SUMMARY_MODEL,
  DEFAULT_OPENAI_SUMMARY_MODEL,
  resolveSummaryModel,
} from './summaryModelResolver.js';

describe('summaryModelResolver', () => {
  it('falls back to Haiku when no explicit setting or built-in usage exists', () => {
    const resolved = resolveSummaryModel({});

    expect(resolved).toMatchObject({
      model: DEFAULT_ANTHROPIC_SUMMARY_MODEL,
      kind: 'anthropic',
      providerId: null,
      isDefault: true,
      selectionReason: 'fallback',
    });
  });

  it('resolves an explicit built-in OpenAI model to the OpenAI provider', () => {
    // NOTE (Issue #13): the fixture must be a catalog-enabled model.
    // DEFAULT_OPENAI_SUMMARY_MODEL ('gpt-5.4-mini') is catalog-disabled
    // (lifecycle 'older', defaultEnabled false), so explicit resolution of
    // that pair now correctly throws — see the disabled-pair tests below.
    const resolved = resolveSummaryModel({
      summaryModel: 'gpt-5.6-sol',
      summaryProviderId: 'openai-default',
    });

    expect(resolved).toMatchObject({
      model: 'gpt-5.6-sol',
      kind: 'openai',
      providerId: 'openai-default',
      isDefault: false,
      selectionReason: 'explicit',
    });
  });

  it('resolves an explicit built-in Muse model to the meta provider', () => {
    const provider = modelProviders.getById('meta-default');
    const resolved = resolveSummaryModel({
      summaryModel: provider.models[0].modelId,
      summaryProviderId: 'meta-default',
    });

    expect(resolved).toMatchObject({
      model: provider.models[0].modelId,
      kind: 'meta',
      providerId: 'meta-default',
      isDefault: false,
      selectionReason: 'explicit',
    });
  });

  it('prefers provider id for duplicate explicit model ids', () => {
    const provider = modelProviders.create({
      name: 'Summary Resolver OpenAI',
      kind: 'openai',
      baseUrl: 'https://example.test/v1',
      authToken: 'token',
    });
    modelProviders.addModel(provider.id, {
      modelId: DEFAULT_OPENAI_SUMMARY_MODEL,
      displayName: 'Custom Mini',
    });

    const resolved = resolveSummaryModel({
      summaryModel: DEFAULT_OPENAI_SUMMARY_MODEL,
      summaryProviderId: provider.id,
    });

    expect(resolved.providerId).toBe(provider.id);
    expect(resolved.provider).toMatchObject({ id: provider.id, kind: 'openai' });

    modelProviders.delete(provider.id);
  });

  it('skips recent custom-provider usage and uses the next built-in provider family', () => {
    const project = projects.create('Summary Resolver Project', '/tmp/summary-resolver');
    sessions.create(project.id, 'OpenAI built-in', 'prompt', {
      model: DEFAULT_OPENAI_SUMMARY_MODEL,
      providerId: 'openai-default',
      status: 'completed',
    });

    const provider = modelProviders.create({
      name: 'Recent Custom Provider',
      kind: 'openai',
      baseUrl: 'https://example.test/v1',
      authToken: 'token',
    });
    modelProviders.addModel(provider.id, {
      modelId: 'custom-summary-model',
      displayName: 'Custom Summary Model',
    });
    sessions.create(project.id, 'Custom recent', 'prompt', {
      model: 'custom-summary-model',
      providerId: provider.id,
      status: 'completed',
    });

    const resolved = resolveSummaryModel({ summaryModel: '', summaryProviderId: null });

    expect(resolved).toMatchObject({
      model: DEFAULT_OPENAI_SUMMARY_MODEL,
      kind: 'openai',
      providerId: 'openai-default',
      isDefault: true,
      selectionReason: 'recent-built-in-provider',
    });

    sessions.db.prepare('DELETE FROM sessions WHERE provider_id = ?').run(provider.id);
    modelProviders.delete(provider.id);
  });

  it('uses message activity recency ahead of a newer session row update', () => {
    const project = projects.create('Summary Resolver Activity Project', '/tmp/summary-resolver-activity');
    const now = Date.now();
    const olderSession = sessions.create(project.id, 'Older active OpenAI', 'prompt', {
      model: DEFAULT_OPENAI_SUMMARY_MODEL,
      providerId: BUILT_IN_OPENAI_PROVIDER_ID,
      status: 'completed',
    });
    const newerSession = sessions.create(project.id, 'Newer inactive Anthropic', 'prompt', {
      model: DEFAULT_ANTHROPIC_SUMMARY_MODEL,
      providerId: BUILT_IN_ANTHROPIC_PROVIDER_ID,
      status: 'completed',
    });

    sessions.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now - 10_000, olderSession.id);
    sessions.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, newerSession.id);
    sessions.db
      .prepare('INSERT INTO conversation_messages (id, session_id, role, content, model, timestamp) VALUES (?, ?, ?, ?, ?, ?)')
      .run('summary-resolver-active-message', olderSession.id, 'assistant', 'done', DEFAULT_OPENAI_SUMMARY_MODEL, now + 10_000);

    const resolved = resolveSummaryModel({ summaryModel: '', summaryProviderId: null });

    expect(resolved).toMatchObject({
      model: DEFAULT_OPENAI_SUMMARY_MODEL,
      kind: 'openai',
      providerId: BUILT_IN_OPENAI_PROVIDER_ID,
      selectionReason: 'recent-built-in-provider',
    });
  });

  it('falls back to updated and created timestamps when sessions have no messages', () => {
    const project = projects.create('Summary Resolver No Messages Project', '/tmp/summary-resolver-no-messages');
    const now = Date.now();
    const anthSession = sessions.create(project.id, 'Anthropic older', 'prompt', {
      model: DEFAULT_ANTHROPIC_SUMMARY_MODEL,
      providerId: BUILT_IN_ANTHROPIC_PROVIDER_ID,
      status: 'completed',
    });
    const openaiSession = sessions.create(project.id, 'OpenAI newer', 'prompt', {
      model: DEFAULT_OPENAI_SUMMARY_MODEL,
      providerId: BUILT_IN_OPENAI_PROVIDER_ID,
      status: 'completed',
    });

    sessions.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now - 10_000, anthSession.id);
    sessions.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now + 10_000, openaiSession.id);

    const resolved = resolveSummaryModel({ summaryModel: '', summaryProviderId: null });

    expect(resolved).toMatchObject({
      model: DEFAULT_OPENAI_SUMMARY_MODEL,
      providerId: BUILT_IN_OPENAI_PROVIDER_ID,
      selectionReason: 'recent-built-in-provider',
    });
  });

  it('throws for an explicit pair on a disabled provider', () => {
    const provider = modelProviders.create({ name: 'Disabled Summary Provider', kind: 'anthropic' });
    modelProviders.addModel(provider.id, { modelId: 'disabled-summary-model', displayName: 'Disabled' });
    modelProviders.update(provider.id, { enabled: false });

    expect(() => resolveSummaryModel({
      summaryModel: 'disabled-summary-model',
      summaryProviderId: provider.id,
    })).toThrow(/disabled/i);

    modelProviders.delete(provider.id);
  });

  it('throws for an explicit pair with a disabled model', () => {
    const provider = modelProviders.create({ name: 'Model Disabled Summary Provider', kind: 'anthropic' });
    modelProviders.addModel(provider.id, { modelId: 'toggled-summary-model', displayName: 'Toggled' });
    const rowId = modelProviders.getById(provider.id).models.find((m) => m.modelId === 'toggled-summary-model').id;
    modelProviders.updateModel(rowId, { enabled: false });

    expect(() => resolveSummaryModel({
      summaryModel: 'toggled-summary-model',
      summaryProviderId: provider.id,
    })).toThrow(/disabled/i);

    modelProviders.delete(provider.id);
  });

  it('throws for model-only explicit settings', () => {
    expect(() => resolveSummaryModel({
      summaryModel: DEFAULT_OPENAI_SUMMARY_MODEL,
      summaryProviderId: null,
    })).toThrow('summaryProviderId is required');
  });

  it('throws for provider-only explicit settings', () => {
    expect(() => resolveSummaryModel({
      summaryModel: '',
      summaryProviderId: BUILT_IN_OPENAI_PROVIDER_ID,
    })).toThrow('summaryModel is required');
  });

  it('retains built-in Anthropic provider identity for explicit settings', () => {
    const resolved = resolveSummaryModel({
      summaryModel: DEFAULT_ANTHROPIC_SUMMARY_MODEL,
      summaryProviderId: BUILT_IN_ANTHROPIC_PROVIDER_ID,
    });

    expect(resolved).toMatchObject({
      model: DEFAULT_ANTHROPIC_SUMMARY_MODEL,
      kind: 'anthropic',
      providerId: BUILT_IN_ANTHROPIC_PROVIDER_ID,
      selectionReason: 'explicit',
    });
    expect(resolved.provider).toMatchObject({ id: BUILT_IN_ANTHROPIC_PROVIDER_ID, isBuiltIn: true });
  });

  // A configured summary tier must remain authoritative during cooldown. Only
  // missing, empty, or stale tier configuration may degrade to the default.
  describe('tier summary model degradation (Fix 9)', () => {
    let tierProvider;

    beforeEach(async () => {
      const { modelTiers } = await import('../database.js');
      const { markUnhealthy, clearUnhealthy } = await import('./tierResolutionService.js');

      tierProvider = modelProviders.create({ name: 'Tier Provider', kind: 'anthropic' });
      // Expose helpers on the suite for afterEach cleanup
      suite.tierProvider = tierProvider;
      suite.markUnhealthy = markUnhealthy;
      suite.clearUnhealthy = clearUnhealthy;
      suite.modelTiers = modelTiers;
    });

    // Use a plain object as a shared context for this nested describe block
    const suite = {};

    it('reports cooldown exhaustion when all configured tier members are cooled down', async () => {
      const { buildTierRef } = await import('@circuschief/shared');
      modelProviders.addModel(suite.tierProvider.id, {
        modelId: 'model-cooled',
        displayName: 'Cooled model',
      });
      const tier = suite.modelTiers.create({
        name: 'Summary Tier',
        members: [{ providerId: suite.tierProvider.id, modelId: 'model-cooled', position: 0 }],
      });
      suite.markUnhealthy(suite.tierProvider.id, 'model-cooled', 60_000);

      expect(() => resolveSummaryModel({
        summaryModel: buildTierRef(tier.id),
        summaryProviderId: null,
      })).toThrow(expect.objectContaining({
        code: 'MODEL_TIER_COOLDOWN_UNAVAILABLE',
        tierId: tier.id,
        tierName: 'Summary Tier',
      }));

      // Cleanup
      suite.clearUnhealthy(suite.tierProvider.id, 'model-cooled');
    });

    it('resolves normally when a tier member is healthy', async () => {
      const { buildTierRef } = await import('@circuschief/shared');
      const tier = suite.modelTiers.create({
        name: 'Healthy Tier',
        members: [{ providerId: suite.tierProvider.id, modelId: 'claude-haiku-4-5-20251001', position: 0 }],
      });
      // The resolved model needs a valid provider — add it to the provider
      modelProviders.addModel(suite.tierProvider.id, {
        modelId: 'claude-haiku-4-5-20251001',
        displayName: 'Haiku test',
      });

      const resolved = resolveSummaryModel({ summaryModel: buildTierRef(tier.id), summaryProviderId: null });

      expect(resolved.model).toBe('claude-haiku-4-5-20251001');
      expect(resolved.providerId).toBe(suite.tierProvider.id);
      expect(resolved.isDefault).toBe(false);
    });

    it('resolves the active Meta tier member for Muse summary dispatch', async () => {
      const { buildTierRef } = await import('@circuschief/shared');
      const secondaryProvider = modelProviders.create({ name: 'Summary Resolver Meta Provider', kind: 'meta' });
      modelProviders.addModel(secondaryProvider.id, {
        modelId: 'summary-resolver-secondary-model',
        displayName: 'Muse Model',
      });
      const tier = suite.modelTiers.create({
        name: 'Meta Summary Tier',
        members: [{ providerId: secondaryProvider.id, modelId: 'summary-resolver-secondary-model', position: 0 }],
      });

      const resolved = resolveSummaryModel({ summaryModel: buildTierRef(tier.id), summaryProviderId: null });

      expect(resolved.model).toBe('summary-resolver-secondary-model');
      expect(resolved.kind).toBe('meta');
      expect(resolved.providerId).toBe(secondaryProvider.id);
      expect(resolved.isDefault).toBe(false);

      modelProviders.delete(secondaryProvider.id);
    });

    it('routes to OpenAI when the active tier member is an OpenAI model', async () => {
      const { buildTierRef } = await import('@circuschief/shared');
      const openaiProvider = modelProviders.create({ name: 'Summary Resolver OpenAI Tier Provider', kind: 'openai' });
      modelProviders.addModel(openaiProvider.id, {
        modelId: 'summary-resolver-openai-tier-model',
        displayName: 'OpenAI Tier Model',
      });
      const tier = suite.modelTiers.create({
        name: 'OpenAI Summary Tier',
        members: [{ providerId: openaiProvider.id, modelId: 'summary-resolver-openai-tier-model', position: 0 }],
      });

      const resolved = resolveSummaryModel({ summaryModel: buildTierRef(tier.id), summaryProviderId: null });

      expect(resolved.model).toBe('summary-resolver-openai-tier-model');
      expect(resolved.providerId).toBe(openaiProvider.id);
      expect(resolved.kind).toBe('openai');
      expect(resolved.isDefault).toBe(false);

      modelProviders.delete(openaiProvider.id);
    });
  });
});
