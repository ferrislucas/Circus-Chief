import { describe, it, expect, beforeEach } from 'vitest';
import {
  ProviderRepository,
  PROVIDER_KINDS,
  AGENT_TYPE_BY_KIND,
  MODEL_TIER_ALIASES,
} from './ProviderRepository.js';
import { ModelTierRepository } from './ModelTierRepository.js';
import { ProjectRepository } from './ProjectRepository.js';
import { ProjectDefaultsRepository } from './ProjectDefaultsRepository.js';
import { SessionRepository } from './SessionRepository.js';
import { SessionTemplateRepository } from './SessionTemplateRepository.js';
import { KanbanBoardRepository } from './KanbanBoardRepository.js';
import { KanbanLaneRepository } from './KanbanLaneRepository.js';
import { databaseManager } from './DatabaseManager.js';
import { settings } from '../database.js';
import { deleteTierAndDegradeReferences } from '../services/tierDeletionService.js';
import { OPENAI_MODELS, buildTierRef } from '@circuschief/shared';

describe('ProviderRepository', () => {
  let repo;

  beforeEach(() => {
    repo = new ProviderRepository();
  });

  describe('constructor', () => {
    it('creates repository instance', () => {
      expect(repo).toBeInstanceOf(ProviderRepository);
      expect(repo.tableName).toBe('providers');
    });
  });

  describe('create', () => {
    it('creates a provider with required fields', () => {
      const provider = repo.create({
        name: 'Test Provider',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });

      expect(provider.id).toBeDefined();
      expect(provider.name).toBe('Test Provider');
      expect(provider.baseUrl).toBe('https://api.test.com');
      expect(provider.authToken).toBe('test-token'); // Decrypted transparently
      expect(provider.isBuiltIn).toBe(false);
      expect(provider.createdAt).toBeTypeOf('number');
      expect(provider.updatedAt).toBeTypeOf('number');
      expect(provider.models).toEqual([]); // No models yet

      // Cleanup
      repo.delete(provider.id);
    });

    it('does NOT have defaultOpusModel / defaultSonnetModel / defaultHaikuModel fields', () => {
      const provider = repo.create({
        name: 'No Default Models',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });

      expect(provider.defaultOpusModel).toBeUndefined();
      expect(provider.defaultSonnetModel).toBeUndefined();
      expect(provider.defaultHaikuModel).toBeUndefined();

      // Cleanup
      repo.delete(provider.id);
    });

    it('creates a provider with additional environment variables', () => {
      const provider = repo.create({
        name: 'Provider with Env',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
        additionalEnvVars: {
          CUSTOM_VAR: 'custom-value',
          ANOTHER_VAR: 'another-value',
        },
      });

      expect(provider.additionalEnvVars).toEqual({
        CUSTOM_VAR: 'custom-value',
        ANOTHER_VAR: 'another-value',
      });

      // Cleanup
      repo.delete(provider.id);
    });

    it('persists canonical commitAttributionOverride and normalizes whitespace to null', () => {
      const provider = repo.create({
        name: 'Attribution Provider',
        kind: 'openai',
        commitAttributionOverride: '  Codex <noreply@openai.com>  ',
      });

      expect(provider.commitAttributionOverride).toBe('Co-authored-by: Codex <noreply@openai.com>');

      const updated = repo.update(provider.id, { commitAttributionOverride: '   ' });
      expect(updated.commitAttributionOverride).toBeNull();

      repo.delete(provider.id);
    });

    it('rejects invalid commitAttributionOverride values', () => {
      expect(() => repo.create({
        name: 'Bad Attribution Provider',
        kind: 'openai',
        commitAttributionOverride: 'noreply@openai.com',
      })).toThrow(/Commit attribution must be in the format/);
    });

    it('encrypts auth token at rest (raw row should not contain plaintext token)', () => {
      const provider = repo.create({
        name: 'Encrypted Token Test',
        baseUrl: 'https://api.test.com',
        authToken: 'super-secret-token',
      });

      // Reading via the repo gives us the decrypted value
      expect(provider.authToken).toBe('super-secret-token');

      // Reading the raw DB row should NOT contain the plaintext token
      const rawRow = repo.db.prepare('SELECT auth_token FROM providers WHERE id = ?').get(provider.id);
      expect(rawRow.auth_token).not.toBe('super-secret-token');
      expect(rawRow.auth_token).toContain(':'); // Encrypted format: iv:authTag:ciphertext

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('getById', () => {
    it('retrieves provider by ID with models array', () => {
      const created = repo.create({
        name: 'Retrieve Test',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });

      const retrieved = repo.getById(created.id);

      expect(retrieved.id).toBe(created.id);
      expect(retrieved.name).toBe('Retrieve Test');
      expect(Array.isArray(retrieved.models)).toBe(true);

      // Cleanup
      repo.delete(created.id);
    });

    it('returns null for non-existent ID', () => {
      expect(repo.getById('non-existent')).toBeNull();
    });
  });

  describe('built-in provider attribution updates', () => {
    it('allows commitAttributionOverride on built-in providers', () => {
      const updated = repo.update('anthropic-default', {
        commitAttributionOverride: 'Claude <noreply@anthropic.com>',
      });

      expect(updated.commitAttributionOverride).toBe('Co-authored-by: Claude <noreply@anthropic.com>');

      repo.update('anthropic-default', { commitAttributionOverride: null });
    });

    it('rejects unrelated built-in provider fields', () => {
      expect(() => repo.update('anthropic-default', { name: 'Nope' })).toThrow(
        /Built-in providers can only update/
      );
    });

    it('allows toggling enabled on built-in providers', () => {
      const disabled = repo.update('anthropic-default', { enabled: false });
      expect(disabled.enabled).toBe(false);

      const enabled = repo.update('anthropic-default', { enabled: true });
      expect(enabled.enabled).toBe(true);
    });
  });

  describe('getAll', () => {
    it('returns all providers including built-in', () => {
      const custom = repo.create({
        name: 'Custom Provider',
        baseUrl: 'https://api.custom.com',
        authToken: 'token',
      });

      const providers = repo.getAll();

      // Should include built-in Anthropic provider
      expect(providers.length).toBeGreaterThanOrEqual(1);
      const builtIn = providers.find((p) => p.isBuiltIn);
      expect(builtIn).toBeDefined();

      // Cleanup
      repo.delete(custom.id);
    });

    it('orders providers with built-in first', () => {
      const custom = repo.create({
        name: 'AAA Custom Provider',
        baseUrl: 'https://api.custom.com',
        authToken: 'token',
      });

      const providers = repo.getAll();

      // Built-in should be first
      expect(providers[0].isBuiltIn).toBe(true);

      // Cleanup
      repo.delete(custom.id);
    });

    it('each provider includes its models array', () => {
      const provider = repo.create({
        name: 'Models In GetAll',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      repo.addModel(provider.id, {
        modelId: 'my-sonnet-v1',
        displayName: 'My Sonnet',
        tier: 'sonnet',
      });

      const providers = repo.getAll();
      const found = providers.find((p) => p.id === provider.id);

      expect(found).toBeDefined();
      expect(Array.isArray(found.models)).toBe(true);
      expect(found.models.some((m) => m.modelId === 'my-sonnet-v1')).toBe(true);

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('getEnabledForAllowances', () => {
    it('returns enabled provider metadata without loading their models', () => {
      const custom = repo.create({
        name: 'Allowance Provider',
        baseUrl: 'https://api.allowance.test',
        authToken: 'token',
      });
      repo.update(custom.id, { enabled: false });

      const providers = repo.getEnabledForAllowances();

      expect(providers).not.toContainEqual(expect.objectContaining({ id: custom.id }));
      expect(providers).toContainEqual(expect.objectContaining({ id: 'anthropic-default', enabled: true }));
      expect(providers.every((provider) => !Object.hasOwn(provider, 'models'))).toBe(true);

      repo.delete(custom.id);
    });
  });

  describe('update', () => {
    it('updates provider name', () => {
      const provider = repo.create({
        name: 'Original Name',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const updated = repo.update(provider.id, { name: 'Updated Name' });

      expect(updated.name).toBe('Updated Name');

      // Cleanup
      repo.delete(provider.id);
    });

    it('updating auth token re-encrypts it', () => {
      const provider = repo.create({
        name: 'Token Update Test',
        baseUrl: 'https://api.test.com',
        authToken: 'original-token',
      });

      repo.update(provider.id, { authToken: 'new-token' });

      const retrieved = repo.getById(provider.id);
      expect(retrieved.authToken).toBe('new-token');

      // Raw should still be encrypted
      const rawRow = repo.db.prepare('SELECT auth_token FROM providers WHERE id = ?').get(provider.id);
      expect(rawRow.auth_token).not.toBe('new-token');

      // Cleanup
      repo.delete(provider.id);
    });

    it('does NOT sync provider_models (no auto-sync)', () => {
      const provider = repo.create({
        name: 'No Sync Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      // Update with fields that previously would have triggered a sync
      repo.update(provider.id, { name: 'Updated' });

      // Models should remain empty (no auto-sync)
      const models = repo.getModels(provider.id);
      expect(models).toEqual([]);

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('delete', () => {
    it('deletes a custom provider', () => {
      const provider = repo.create({
        name: 'Delete Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      repo.delete(provider.id);

      expect(repo.getById(provider.id)).toBeNull();
    });

    it('throws error when deleting built-in provider', () => {
      const providers = repo.getAll();
      const builtIn = providers.find((p) => p.isBuiltIn);

      expect(() => repo.delete(builtIn.id)).toThrow('Cannot delete built-in provider');
    });

    it('throws error when provider not found', () => {
      expect(() => repo.delete('non-existent')).toThrow('Provider not found');
    });
  });

  // Issue #20 — quiet repair variants: tier repair runs in-transaction, but
  // the degradation change sets are discarded (nothing returned to publish).
  // These tests pin that contract: the DATABASE is repaired, and no
  // publishable facts come back.
  describe('quiet repair variants', () => {
    function seedTierBoundDefaults(name) {
      const provider = repo.create({ name: `${name} Provider`, kind: 'anthropic' });
      repo.addModel(provider.id, { modelId: `${name}-model`, displayName: name });
      const tierRepo = new ModelTierRepository();
      const tier = tierRepo.create({
        name: `${name} Tier`,
        members: [{ providerId: provider.id, modelId: `${name}-model`, position: 0 }],
      });
      const project = new ProjectRepository().create(name, `/tmp/${name}`);
      const tierRef = buildTierRef(tier.id);
      new ProjectDefaultsRepository().upsert(project.id, { model: tierRef, providerId: null });
      return { provider, tierRef, project };
    }

    function defaultsModel(projectId) {
      return new ProjectDefaultsRepository().getByProjectId(projectId).model;
    }

    it('quiet delete repairs emptied-tier references but returns no publishable facts', () => {
      const { provider, tierRef, project } = seedTierBoundDefaults('Quiet Delete');
      expect(defaultsModel(project.id)).toBe(tierRef);

      const result = repo.delete(provider.id);

      expect(result).toBeUndefined();
      expect(repo.getById(provider.id)).toBeNull();
      expect(defaultsModel(project.id)).not.toBe(tierRef);
    });

    it('quiet update repairs emptied-tier references but returns the provider without facts', () => {
      const { provider, tierRef, project } = seedTierBoundDefaults('Quiet Update');
      expect(defaultsModel(project.id)).toBe(tierRef);

      const updated = repo.update(provider.id, { enabled: false });

      expect(updated).toMatchObject({ id: provider.id, enabled: false });
      expect(updated).not.toHaveProperty('degradation');
      expect(defaultsModel(project.id)).not.toBe(tierRef);
    });
  });

  // Finding 8 — repair concrete provider references before deletion.
  //
  // Deleting a provider must first repair every dependent CONCRETE
  // (model, providerId) pair — templates, lanes, project defaults, current
  // and pending session bindings, stale resolved snapshots, and summary
  // settings — inside the same transaction, then run the existing
  // emptied-tier degradation after the member cascade. Either the whole
  // deletion commits (provider gone, references coherent, facts returned)
  // or it rolls back entirely.
  describe('delete repairs concrete provider references (finding 8)', () => {
    const MODEL = 'finding8-model';

    function seedConcreteDependents(name) {
      const provider = repo.create({ name: `${name} Provider`, kind: 'anthropic' });
      repo.addModel(provider.id, { modelId: MODEL, displayName: name });
      const project = new ProjectRepository().create(name, `/tmp/${name}`);

      const template = new SessionTemplateRepository().create({
        projectId: project.id,
        name: `${name} Template`,
        prompt: 'prompt',
        model: MODEL,
        providerId: provider.id,
      });

      const board = new KanbanBoardRepository().create(project.id);
      const lane = new KanbanLaneRepository().create(board.id, {
        name: `${name} Lane`,
        onEnterPrompt: 'Continue the work',
        onEnterModel: MODEL,
        onEnterProviderId: provider.id,
      });

      new ProjectDefaultsRepository().upsert(project.id, { model: MODEL, providerId: provider.id });

      const sessionRepo = new SessionRepository();
      const session = sessionRepo.create(project.id, `${name} Session`, 'prompt', 'standard');
      sessionRepo.update(session.id, {
        model: MODEL,
        providerId: provider.id,
        resolvedModel: MODEL,
        resolvedProviderId: provider.id,
      });
      const pending = sessionRepo.create(project.id, `${name} Pending`, 'prompt', 'standard');
      sessionRepo.update(pending.id, { pendingModel: MODEL, pendingProviderId: provider.id });

      settings.setSummarySettings({ summaryModel: MODEL, summaryProviderId: provider.id });

      return { provider, project, template, lane, session, pending };
    }

    function foreignKeyViolations() {
      return databaseManager.get().pragma('foreign_key_check');
    }

    it('deletes atomically with coherent repaired pairs and valid foreign keys', () => {
      const { provider, template, lane, session, pending } = seedConcreteDependents('Finding8 Atomic');

      expect(() => repo.delete(provider.id)).not.toThrow();

      expect(repo.getById(provider.id)).toBeNull();
      // No orphan half-pairs: the model half is cleared with its provider.
      expect(new SessionTemplateRepository().getById(template.id)).toMatchObject({
        model: null,
        providerId: null,
      });
      expect(new KanbanLaneRepository().getById(lane.id)).toMatchObject({
        onEnterModel: null,
        onEnterProviderId: null,
      });
      expect(new SessionRepository().getById(session.id)).toMatchObject({
        model: null,
        providerId: null,
        resolvedModel: null,
        resolvedProviderId: null,
      });
      expect(new SessionRepository().getById(pending.id)).toMatchObject({
        pendingModel: null,
        pendingProviderId: null,
      });
      const summary = settings.getSummarySettings();
      expect(summary.summaryProviderId).toBeNull();
      expect(summary.summaryModel).toBe('');
      // Enforced foreign keys hold on every schema shape.
      expect(foreignKeyViolations()).toEqual([]);
    });

    it('repairs a template converted to a concrete pair by an earlier tier deletion', () => {
      const { provider, template } = seedConcreteDependents('Finding8 Converted');
      const tier = new ModelTierRepository().create({
        name: 'Finding8 Tier',
        members: [{ providerId: provider.id, modelId: MODEL, position: 0 }],
      });
      // An earlier tier deletion converts the tier-bound template to the
      // tier's concrete member — the provider deletion must repair THAT pair.
      new SessionTemplateRepository().update(template.id, { model: buildTierRef(tier.id), providerId: null });
      deleteTierAndDegradeReferences(tier.id);
      expect(new SessionTemplateRepository().getById(template.id)).toMatchObject({
        model: MODEL,
        providerId: provider.id,
      });

      repo.delete(provider.id);

      expect(new SessionTemplateRepository().getById(template.id)).toMatchObject({
        model: null,
        providerId: null,
      });
      expect(foreignKeyViolations()).toEqual([]);
    });

    it('deleteWithDegradation returns facts for all committed repairs', () => {
      const { provider, template, session } = seedConcreteDependents('Finding8 Facts');

      const degradation = repo.deleteWithDegradation(provider.id);

      expect(repo.getById(provider.id)).toBeNull();
      const repair = degradation.find((changeSet) =>
        (changeSet.affectedTemplateIds ?? []).includes(template.id)
      );
      expect(repair).toBeTruthy();
      expect(repair.affectedSessions.map((entry) => entry.id)).toContain(session.id);
      expect(foreignKeyViolations()).toEqual([]);
    });

    it('rolls back provider and references when the repair fails, publishing nothing', () => {
      const { provider, template } = seedConcreteDependents('Finding8 Rollback');
      const db = databaseManager.get();
      db.exec(`CREATE TEMP TRIGGER finding8_inject_failure
        BEFORE UPDATE ON kanban_lanes
        BEGIN SELECT RAISE(ABORT, 'injected repair failure'); END;`);
      try {
        expect(() => repo.deleteWithDegradation(provider.id)).toThrow('injected repair failure');
      } finally {
        db.exec('DROP TRIGGER IF EXISTS finding8_inject_failure');
      }

      // Atomic rollback: the provider survives and no reference was repaired.
      expect(repo.getById(provider.id)).not.toBeNull();
      expect(new SessionTemplateRepository().getById(template.id)).toMatchObject({
        model: MODEL,
        providerId: provider.id,
      });
      expect(foreignKeyViolations()).toEqual([]);
    });
  });

  // Finding #8 (PR review): deleting a provider must repair each persisted
  // pair independently. A session currently bound to a surviving provider B
  // must keep its B binding even when its pending selection or a historical
  // snapshot names the deleted provider A — and vice versa.
  describe('delete repairs each provider pair independently (finding #8)', () => {
    const MODEL_A = 'finding8-independent-a';
    const MODEL_B = 'finding8-independent-b';

    function seedPairProviders(name) {
      const providerA = repo.create({ name: `${name} Provider A`, kind: 'anthropic' });
      repo.addModel(providerA.id, { modelId: MODEL_A, displayName: `${name} A` });
      const providerB = repo.create({ name: `${name} Provider B`, kind: 'anthropic' });
      repo.addModel(providerB.id, { modelId: MODEL_B, displayName: `${name} B` });
      const project = new ProjectRepository().create(name, `/tmp/${name}`);
      return { providerA, providerB, project };
    }

    it('keeps a valid current B binding when only the pending selection references deleted A', () => {
      const { providerA, providerB, project } = seedPairProviders('Finding8 KeepCurrent');
      const session = new SessionRepository().create(project.id, 'Session', 'prompt', 'standard');
      new SessionRepository().update(session.id, {
        model: MODEL_B,
        providerId: providerB.id,
        pendingModel: MODEL_A,
        pendingProviderId: providerA.id,
      });

      repo.delete(providerA.id);

      expect(new SessionRepository().getById(session.id)).toMatchObject({
        model: MODEL_B,
        providerId: providerB.id,
        pendingModel: null,
        pendingProviderId: null,
      });
      expect(repo.getById(providerB.id)).not.toBeNull();
    });

    it('keeps a valid pending B selection when only the current binding references deleted A', () => {
      const { providerA, providerB, project } = seedPairProviders('Finding8 KeepPending');
      const session = new SessionRepository().create(project.id, 'Session', 'prompt', 'standard');
      new SessionRepository().update(session.id, {
        model: MODEL_A,
        providerId: providerA.id,
        pendingModel: MODEL_B,
        pendingProviderId: providerB.id,
      });

      repo.delete(providerA.id);

      expect(new SessionRepository().getById(session.id)).toMatchObject({
        model: null,
        providerId: null,
        pendingModel: MODEL_B,
        pendingProviderId: providerB.id,
      });
    });

    it('keeps a valid current B binding when resolved and last-executed snapshots reference deleted A', () => {
      const { providerA, providerB, project } = seedPairProviders('Finding8 KeepSnapshots');
      const session = new SessionRepository().create(project.id, 'Session', 'prompt', 'standard');
      new SessionRepository().update(session.id, {
        model: MODEL_B,
        providerId: providerB.id,
        resolvedModel: MODEL_A,
        resolvedProviderId: providerA.id,
        lastExecutedModel: MODEL_A,
        lastExecutedProviderId: providerA.id,
      });

      repo.delete(providerA.id);

      // The current pair survives; both halves of each stale snapshot clear together.
      expect(new SessionRepository().getById(session.id)).toMatchObject({
        model: MODEL_B,
        providerId: providerB.id,
        resolvedModel: null,
        resolvedProviderId: null,
        lastExecutedModel: null,
        lastExecutedProviderId: null,
      });
    });

    it('keeps a tier binding and its valid provider association when only snapshots reference deleted A', () => {
      const { providerA, providerB, project } = seedPairProviders('Finding8 TierBinding');
      const tier = new ModelTierRepository().create({
        name: 'Finding8 Tier Binding',
        members: [{ providerId: providerB.id, modelId: MODEL_B, position: 0 }],
      });
      const tierRef = buildTierRef(tier.id);
      const session = new SessionRepository().create(project.id, 'Session', 'prompt', 'standard');
      new SessionRepository().update(session.id, {
        model: tierRef,
        providerId: providerB.id,
        resolvedModel: MODEL_A,
        resolvedProviderId: providerA.id,
        lastExecutedModel: MODEL_A,
        lastExecutedProviderId: providerA.id,
      });

      repo.delete(providerA.id);

      expect(new SessionRepository().getById(session.id)).toMatchObject({
        model: tierRef,
        providerId: providerB.id,
        resolvedModel: null,
        resolvedProviderId: null,
        lastExecutedModel: null,
        lastExecutedProviderId: null,
      });
    });

    it('leaves rows with no reference to the deleted provider untouched', () => {
      const { providerA, providerB, project } = seedPairProviders('Finding8 Unrelated');
      const sessionRepo = new SessionRepository();
      const unrelated = sessionRepo.create(project.id, 'Unrelated', 'prompt', 'standard');
      sessionRepo.update(unrelated.id, {
        model: MODEL_B,
        providerId: providerB.id,
        pendingModel: MODEL_B,
        pendingProviderId: providerB.id,
        resolvedModel: MODEL_B,
        resolvedProviderId: providerB.id,
      });
      const before = sessionRepo.getById(unrelated.id);

      const degradation = repo.deleteWithDegradation(providerA.id);

      const after = sessionRepo.getById(unrelated.id);
      expect(after).toMatchObject({
        model: before.model,
        providerId: before.providerId,
        pendingModel: before.pendingModel,
        pendingProviderId: before.pendingProviderId,
        resolvedModel: before.resolvedModel,
        resolvedProviderId: before.resolvedProviderId,
      });
      const affectedIds = (degradation ?? []).flatMap((changeSet) =>
        (changeSet.affectedSessions ?? []).map((entry) => entry.id)
      );
      expect(affectedIds).not.toContain(unrelated.id);
    });
  });

  describe('addModel / getModels', () => {
    it('rejects model IDs that would be parsed as Model Tier references', () => {
      const provider = repo.create({ name: 'Reserved Prefix', kind: 'openai' });

      expect(() => repo.addModel(provider.id, {
        modelId: 'tier::high',
        displayName: 'Ambiguous model',
      })).toThrow(/reserved "tier::" prefix/);

      repo.delete(provider.id);
    });

    it('adds a model to a provider and retrieves it', () => {
      const provider = repo.create({
        name: 'Add Model Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'custom-model-id',
        displayName: 'Custom Model',
        description: 'A custom model',
        tier: 'sonnet',
      });

      expect(model.modelId).toBe('custom-model-id');
      expect(model.displayName).toBe('Custom Model');
      expect(model.tier).toBe('sonnet');

      const models = repo.getModels(provider.id);
      expect(models.length).toBe(1);
      expect(models[0].modelId).toBe('custom-model-id');

      // Cleanup
      repo.delete(provider.id);
    });

    it('adds multiple models and all appear in getModels', () => {
      const provider = repo.create({
        name: 'Multi Model Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      repo.addModel(provider.id, { modelId: 'model-opus', displayName: 'Opus', tier: 'opus' });
      repo.addModel(provider.id, { modelId: 'model-sonnet', displayName: 'Sonnet', tier: 'sonnet' });
      repo.addModel(provider.id, { modelId: 'model-haiku', displayName: 'Haiku', tier: 'haiku' });

      const models = repo.getModels(provider.id);
      expect(models.length).toBe(3);
      expect(models.some((m) => m.tier === 'opus')).toBe(true);
      expect(models.some((m) => m.tier === 'sonnet')).toBe(true);
      expect(models.some((m) => m.tier === 'haiku')).toBe(true);

      // Cleanup
      repo.delete(provider.id);
    });

    it('returns empty array for provider with no models', () => {
      const provider = repo.create({
        name: 'No Models',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const models = repo.getModels(provider.id);

      expect(models).toEqual([]);

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('reorderModels', () => {
    it('persists a valid full reorder', () => {
      const provider = repo.create({
        name: 'Reorder Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const opus = repo.addModel(provider.id, { modelId: 'model-opus', displayName: 'Opus', tier: 'opus' });
      const sonnet = repo.addModel(provider.id, { modelId: 'model-sonnet', displayName: 'Sonnet', tier: 'sonnet' });

      const reordered = repo.reorderModels(provider.id, [sonnet.id, opus.id]);
      expect(reordered.map((m) => m.id)).toEqual([sonnet.id, opus.id]);

      repo.delete(provider.id);
    });

    it('throws (rather than silently dropping) when the order list includes an id that does not belong to this provider', () => {
      const provider = repo.create({
        name: 'Reorder Foreign Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });
      const other = repo.create({
        name: 'Reorder Foreign Test (other provider)',
        baseUrl: 'https://api2.test.com',
        authToken: 'token',
      });

      const own = repo.addModel(provider.id, { modelId: 'model-own', displayName: 'Own', tier: 'sonnet' });
      const foreign = repo.addModel(other.id, { modelId: 'model-foreign', displayName: 'Foreign', tier: 'sonnet' });

      expect(() => repo.reorderModels(provider.id, [own.id, foreign.id])).toThrow();

      // The foreign row's ordering (and the owning provider's rows) must be untouched.
      const stillOwnedByOther = repo.getModels(other.id);
      expect(stillOwnedByOther.map((m) => m.id)).toContain(foreign.id);

      repo.delete(provider.id);
      repo.delete(other.id);
    });

    it('throws (rather than silently deduping) when the order list contains a duplicate id', () => {
      const provider = repo.create({
        name: 'Reorder Duplicate Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, { modelId: 'model-dup', displayName: 'Dup', tier: 'sonnet' });

      expect(() => repo.reorderModels(provider.id, [model.id, model.id])).toThrow();

      repo.delete(provider.id);
    });

    it('still allows a legitimate partial reorder, appending any omitted active rows', () => {
      const provider = repo.create({
        name: 'Reorder Partial Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const opus = repo.addModel(provider.id, { modelId: 'model-opus', displayName: 'Opus', tier: 'opus' });
      const sonnet = repo.addModel(provider.id, { modelId: 'model-sonnet', displayName: 'Sonnet', tier: 'sonnet' });
      const haiku = repo.addModel(provider.id, { modelId: 'model-haiku', displayName: 'Haiku', tier: 'haiku' });

      // Only reorder two of the three rows; the omitted row should be appended, not rejected.
      const reordered = repo.reorderModels(provider.id, [haiku.id, sonnet.id]);
      expect(reordered.map((m) => m.id)).toEqual([haiku.id, sonnet.id, opus.id]);

      repo.delete(provider.id);
    });
  });

  describe('removeModel', () => {
    it('removes a model from a provider', () => {
      const provider = repo.create({
        name: 'Remove Model Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'to-remove',
        displayName: 'To Remove',
      });

      repo.removeModel(model.id);

      const models = repo.getModels(provider.id);
      expect(models.find((m) => m.id === model.id)).toBeUndefined();

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('updateModel', () => {
    it('rejects renaming a concrete model to a Model Tier reference', () => {
      const provider = repo.create({ name: 'Reserved Prefix Rename', kind: 'openai' });
      const model = repo.addModel(provider.id, {
        modelId: 'safe-concrete-model',
        displayName: 'Safe concrete model',
      });

      expect(() => repo.updateModel(model.id, { modelId: 'tier::high' }))
        .toThrow(/reserved "tier::" prefix/);
      expect(repo.getModelById(model.id).modelId).toBe('safe-concrete-model');

      repo.delete(provider.id);
    });

    it('updates modelId field', () => {
      const provider = repo.create({
        name: 'Update Model Test',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'original-model-id',
        displayName: 'Original Model',
        tier: 'sonnet',
      });

      const updated = repo.updateModel(model.id, { modelId: 'new-model-id' });

      expect(updated.modelId).toBe('new-model-id');
      expect(updated.displayName).toBe('Original Model'); // Unchanged
      expect(updated.tier).toBe('sonnet'); // Unchanged

      // Verify in database
      const models = repo.getModels(provider.id);
      const found = models.find((m) => m.id === model.id);
      expect(found.modelId).toBe('new-model-id');

      // Cleanup
      repo.delete(provider.id);
    });

    it('updates displayName field', () => {
      const provider = repo.create({
        name: 'Update Display Name',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'test-model',
        displayName: 'Original Name',
        tier: 'sonnet',
      });

      const updated = repo.updateModel(model.id, { displayName: 'New Display Name' });

      expect(updated.displayName).toBe('New Display Name');
      expect(updated.modelId).toBe('test-model'); // Unchanged

      // Cleanup
      repo.delete(provider.id);
    });

    it('updates tier field', () => {
      const provider = repo.create({
        name: 'Update Tier',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'test-model',
        displayName: 'Test Model',
        tier: 'sonnet',
      });

      const updated = repo.updateModel(model.id, { tier: 'opus' });

      expect(updated.tier).toBe('opus');

      // Cleanup
      repo.delete(provider.id);
    });

    it('updates multiple fields at once', () => {
      const provider = repo.create({
        name: 'Update Multiple Fields',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'original-id',
        displayName: 'Original Name',
        tier: 'sonnet',
      });

      const updated = repo.updateModel(model.id, {
        modelId: 'new-id',
        displayName: 'New Name',
        tier: 'opus',
      });

      expect(updated.modelId).toBe('new-id');
      expect(updated.displayName).toBe('New Name');
      expect(updated.tier).toBe('opus');

      // Cleanup
      repo.delete(provider.id);
    });

    it('no-op when called with empty data object (returns existing model unchanged)', () => {
      const provider = repo.create({
        name: 'Empty Update',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'test-model',
        displayName: 'Test Model',
        tier: 'sonnet',
      });

      const updated = repo.updateModel(model.id, {});

      expect(updated.modelId).toBe('test-model');
      expect(updated.displayName).toBe('Test Model');
      expect(updated.tier).toBe('sonnet');

      // Cleanup
      repo.delete(provider.id);
    });

    it('returns the updated model object', () => {
      const provider = repo.create({
        name: 'Return Updated Model',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'test-model',
        displayName: 'Test Model',
        tier: 'sonnet',
      });

      const updated = repo.updateModel(model.id, { displayName: 'Updated Model' });

      expect(updated).toBeDefined();
      expect(updated.id).toBe(model.id);
      expect(typeof updated).toBe('object');
      expect(updated.displayName).toBe('Updated Model');

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('getModelById', () => {
    it('returns model by ID', () => {
      const provider = repo.create({
        name: 'Get Model By ID',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      const model = repo.addModel(provider.id, {
        modelId: 'test-model-id',
        displayName: 'Test Model',
        tier: 'sonnet',
      });

      const retrieved = repo.getModelById(model.id);

      expect(retrieved).toBeDefined();
      expect(retrieved.id).toBe(model.id);
      expect(retrieved.modelId).toBe('test-model-id');
      expect(retrieved.displayName).toBe('Test Model');
      expect(retrieved.tier).toBe('sonnet');

      // Cleanup
      repo.delete(provider.id);
    });

    it('returns null for non-existent ID', () => {
      const result = repo.getModelById('non-existent-model-id');
      expect(result).toBeNull();
    });

    it('returns null for null input', () => {
      const result = repo.getModelById(null);
      expect(result).toBeNull();
    });

    it('returns null for undefined input', () => {
      const result = repo.getModelById(undefined);
      expect(result).toBeNull();
    });
  });

  describe('getProviderByModelId', () => {
    it('returns null for null model ID', () => {
      const result = repo.getProviderByModelId(null);
      expect(result).toBeNull();
    });

    it('returns null for undefined model ID', () => {
      const result = repo.getProviderByModelId(undefined);
      expect(result).toBeNull();
    });

    it('returns null for tier name "sonnet"', () => {
      expect(repo.getProviderByModelId('sonnet')).toBeNull();
    });

    it('returns null for tier name "opus"', () => {
      expect(repo.getProviderByModelId('opus')).toBeNull();
    });

    it('returns null for tier name "haiku"', () => {
      expect(repo.getProviderByModelId('haiku')).toBeNull();
    });

    it('returns null for tier names in uppercase', () => {
      expect(repo.getProviderByModelId('SONNET')).toBeNull();
      expect(repo.getProviderByModelId('OPUS')).toBeNull();
      expect(repo.getProviderByModelId('HAIKU')).toBeNull();
    });

    it('returns null for model not found in any provider', () => {
      const result = repo.getProviderByModelId('unknown-model-xyz');
      expect(result).toBeNull();
    });

    it('returns null for models from built-in Anthropic provider', () => {
      const providers = repo.getAll();
      const builtIn = providers.find((p) => p.isBuiltIn);
      const builtInModels = repo.getModels(builtIn.id);

      if (builtInModels.length > 0) {
        const result = repo.getProviderByModelId(builtInModels[0].modelId);
        expect(result).toBeNull();
      }
    });

    it('returns custom provider for its registered model (added via addModel)', () => {
      const provider = repo.create({
        name: 'Lookup Test Provider',
        baseUrl: 'https://api.lookup.com',
        authToken: 'lookup-token',
      });

      repo.addModel(provider.id, {
        modelId: 'lookup-sonnet-model',
        displayName: 'Lookup Sonnet',
        tier: 'sonnet',
      });

      const result = repo.getProviderByModelId('lookup-sonnet-model');

      expect(result).not.toBeNull();
      expect(result.id).toBe(provider.id);
      expect(result.name).toBe('Lookup Test Provider');
      expect(result.baseUrl).toBe('https://api.lookup.com');
      expect(result.authToken).toBe('lookup-token'); // Decrypted

      // Cleanup
      repo.delete(provider.id);
    });

    it('returns correct provider when multiple providers exist', () => {
      const provider1 = repo.create({
        name: 'Provider One',
        baseUrl: 'https://api.one.com',
        authToken: 'token-one',
      });
      repo.addModel(provider1.id, { modelId: 'provider-one-sonnet', displayName: 'P1 Sonnet', tier: 'sonnet' });

      const provider2 = repo.create({
        name: 'Provider Two',
        baseUrl: 'https://api.two.com',
        authToken: 'token-two',
      });
      repo.addModel(provider2.id, { modelId: 'provider-two-sonnet', displayName: 'P2 Sonnet', tier: 'sonnet' });

      const result1 = repo.getProviderByModelId('provider-one-sonnet');
      const result2 = repo.getProviderByModelId('provider-two-sonnet');

      expect(result1.id).toBe(provider1.id);
      expect(result2.id).toBe(provider2.id);

      // Cleanup
      repo.delete(provider1.id);
      repo.delete(provider2.id);
    });

    it('returns provider with models array included', () => {
      const provider = repo.create({
        name: 'Full Provider',
        baseUrl: 'https://api.full.com',
        authToken: 'full-token',
        apiTimeoutMs: 30000,
        additionalEnvVars: { EXTRA: 'value' },
      });

      repo.addModel(provider.id, { modelId: 'full-opus', displayName: 'Opus', tier: 'opus' });
      repo.addModel(provider.id, { modelId: 'full-sonnet', displayName: 'Sonnet', tier: 'sonnet' });
      repo.addModel(provider.id, { modelId: 'full-haiku', displayName: 'Haiku', tier: 'haiku' });

      const result = repo.getProviderByModelId('full-sonnet');

      expect(result.id).toBe(provider.id);
      expect(result.name).toBe('Full Provider');
      expect(result.baseUrl).toBe('https://api.full.com');
      expect(result.authToken).toBe('full-token');
      expect(result.apiTimeoutMs).toBe(30000);
      expect(result.additionalEnvVars).toEqual({ EXTRA: 'value' });
      expect(result.isBuiltIn).toBe(false);

      // Models array should contain all three models
      expect(Array.isArray(result.models)).toBe(true);
      expect(result.models.length).toBe(3);
      expect(result.models.some((m) => m.tier === 'opus' && m.modelId === 'full-opus')).toBe(true);
      expect(result.models.some((m) => m.tier === 'sonnet' && m.modelId === 'full-sonnet')).toBe(true);
      expect(result.models.some((m) => m.tier === 'haiku' && m.modelId === 'full-haiku')).toBe(true);

      // No legacy default model fields
      expect(result.defaultOpusModel).toBeUndefined();
      expect(result.defaultSonnetModel).toBeUndefined();
      expect(result.defaultHaikuModel).toBeUndefined();

      // Cleanup
      repo.delete(provider.id);
    });
  });

  describe('getAllModelIds', () => {
    it('returns distinct sorted registered model ids plus tier aliases', () => {
      const provider = repo.create({
        name: 'Model Id Enumeration',
        kind: 'openai',
        baseUrl: 'https://api.enumeration.example/v1',
        authToken: 'token',
      });
      repo.addModel(provider.id, {
        modelId: 'zz-enumerated-model',
        displayName: 'ZZ Enumerated Model',
        tier: 'custom',
      });

      try {
        const ids = repo.getAllModelIds();

        expect(ids).toEqual([...ids].sort());
        expect(ids).toContain('zz-enumerated-model');
        expect(ids).toContain('gpt-5.6-sol');
        for (const alias of MODEL_TIER_ALIASES) {
          expect(ids).toContain(alias);
          expect(repo.getProviderByModelId(alias)).toBeNull();
          expect(repo.getProviderMetadataByModelId(alias)).not.toBeNull();
        }
        expect(new Set(ids).size).toBe(ids.length);
      } finally {
        repo.delete(provider.id);
      }
    });
  });

  // --- Phase 1: providers.kind ---

  describe('kind column', () => {
    it('rejects creation of a Google provider', () => {
      expect(() => repo.create({ name: 'Google', kind: 'google' })).toThrow(/Invalid provider kind/);
    });
    it('exports the allowed kinds and agent mapping', () => {
      expect(PROVIDER_KINDS).toEqual(['anthropic', 'openai', 'meta', 'xai']);
      expect(AGENT_TYPE_BY_KIND).toEqual({
        anthropic: 'claude-code',
        openai: 'codex',
        meta: 'muse',
        xai: 'grok-build',
      });
    });

    it('defaults to kind="anthropic" when kind is omitted on create', () => {
      const provider = repo.create({
        name: 'Default Kind',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      expect(provider.kind).toBe('anthropic');
      repo.delete(provider.id);
    });

    it('persists kind="anthropic" explicitly', () => {
      const provider = repo.create({
        name: 'Anthropic Kind',
        kind: 'anthropic',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      expect(provider.kind).toBe('anthropic');
      const reread = repo.getById(provider.id);
      expect(reread.kind).toBe('anthropic');
      repo.delete(provider.id);
    });

    it('persists kind="openai"', () => {
      const provider = repo.create({
        name: 'OpenAI Kind',
        kind: 'openai',
        baseUrl: 'https://api.test.com',
        authToken: 'token',
      });

      expect(provider.kind).toBe('openai');
      const reread = repo.getById(provider.id);
      expect(reread.kind).toBe('openai');
      repo.delete(provider.id);
    });

    it('application-layer validation rejects invalid kind at create', () => {
      expect(() =>
        repo.create({ name: 'Bad Kind', kind: 'gemini' })
      ).toThrow(/Invalid provider kind "gemini"/);
    });

    it('DB CHECK constraint rejects invalid kind on raw insert (backstop)', () => {
      expect(() => {
        repo.db
          .prepare(
            `INSERT INTO providers (id, name, kind, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run('check-test', 'Bad', 'gemini', Date.now(), Date.now());
      }).toThrow();
    });

    it('update() rejects changes to kind (immutability)', () => {
      const provider = repo.create({
        name: 'Immutable Kind',
        kind: 'openai',
        authToken: 'token',
      });

      expect(() => repo.update(provider.id, { kind: 'anthropic' })).toThrow(
        /immutable/i
      );

      // Regression: normal updates still work
      const updated = repo.update(provider.id, { name: 'Renamed' });
      expect(updated.name).toBe('Renamed');
      expect(updated.kind).toBe('openai');

      repo.delete(provider.id);
    });

    it('getAgentTypeForProvider returns correct agent per kind', () => {
      const anthropic = repo.create({ name: 'A', kind: 'anthropic', authToken: 't' });
      const openai = repo.create({ name: 'O', kind: 'openai', authToken: 't' });

      expect(repo.getAgentTypeForProvider(anthropic.id)).toBe('claude-code');
      expect(repo.getAgentTypeForProvider(openai.id)).toBe('codex');

      repo.delete(anthropic.id);
      repo.delete(openai.id);
    });

    it('getAgentTypeForProvider returns null for unknown / falsy id', () => {
      expect(repo.getAgentTypeForProvider('not-a-real-id')).toBeNull();
      expect(repo.getAgentTypeForProvider(null)).toBeNull();
      expect(repo.getAgentTypeForProvider(undefined)).toBeNull();
      expect(repo.getAgentTypeForProvider('')).toBeNull();
    });

    it('additionalEnvVars round-trips across both kinds', () => {
      const anth = repo.create({
        name: 'Anth Env',
        kind: 'anthropic',
        additionalEnvVars: { HTTP_PROXY: 'http://proxy:8080' },
      });
      const openai = repo.create({
        name: 'OpenAI Env',
        kind: 'openai',
        additionalEnvVars: { HTTP_PROXY: 'http://proxy:8080', SSL_CERT_FILE: '/ca.pem' },
      });

      expect(repo.getById(anth.id).additionalEnvVars).toEqual({
        HTTP_PROXY: 'http://proxy:8080',
      });
      expect(repo.getById(openai.id).additionalEnvVars).toEqual({
        HTTP_PROXY: 'http://proxy:8080',
        SSL_CERT_FILE: '/ca.pem',
      });

      repo.delete(anth.id);
      repo.delete(openai.id);
    });

    it('getProviderByModelId still returns null for built-in Anthropic (regression)', () => {
      const providers = repo.getAll();
      const builtIn = providers.find((p) => p.isBuiltIn && p.kind === 'anthropic');
      if (!builtIn) return; // skip if fixture seed changes
      const models = repo.getModels(builtIn.id);
      if (models.length > 0) {
        expect(repo.getProviderByModelId(models[0].modelId)).toBeNull();
      }
    });

    it('getProviderByModelId returns a non-Anthropic built-in when one exists', () => {
      const now = Date.now();
      // Synthesize a built-in openai provider directly for this test.
      const id = 'test-builtin-openai';
      repo.db
        .prepare(
          `INSERT INTO providers (id, name, kind, is_built_in, created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?)`
        )
        .run(id, 'Built-in OpenAI (test)', 'openai', now, now);
      repo.db
        .prepare(
          `INSERT INTO provider_models (id, provider_id, model_id, display_name, description, tier, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run('test-builtin-openai-gpt4o', id, 'gpt-4o', 'GPT-4o', null, 'custom', now);

      try {
        const result = repo.getProviderByModelId('gpt-4o');
        expect(result).not.toBeNull();
        expect(result.id).toBe(id);
        expect(result.kind).toBe('openai');
        expect(result.isBuiltIn).toBe(true);
      } finally {
        // Direct delete because repo.delete rejects built-ins
        repo.db.prepare('DELETE FROM provider_models WHERE provider_id = ?').run(id);
        repo.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
      }
    });

    it('getProviderByModelId returns built-in OpenAI for official seeded models', () => {
      const result = repo.getProviderByModelId('gpt-5.6-sol');
      expect(result).not.toBeNull();
      expect(result.id).toBe('openai-default');
      expect(result.kind).toBe('openai');
      expect(result.isBuiltIn).toBe(true);
      expect(result.models.map((model) => model.modelId).sort()).toEqual(
        OPENAI_MODELS.map((model) => model.id).sort()
      );
    });

    it('getProviderByModelId prefers a custom provider over built-in OpenAI for duplicate model IDs', () => {
      const provider = repo.create({
        name: 'Custom OpenAI',
        kind: 'openai',
        baseUrl: 'https://proxy.example.com/v1',
        authToken: 'custom-token',
      });
      repo.addModel(provider.id, {
        modelId: 'gpt-5.6-sol',
        displayName: 'Custom GPT-5.6 Sol',
        tier: 'custom',
      });

      const result = repo.getProviderByModelId('gpt-5.6-sol');
      expect(result.id).toBe(provider.id);
      expect(result.baseUrl).toBe('https://proxy.example.com/v1');
      expect(result.authToken).toBe('custom-token');

      repo.delete(provider.id);
    });

    it('getProviderByModelId still resolves a retained legacy gpt-5.5 compatibility row (upgraded DB)', () => {
      const result = repo.getProviderByModelId('gpt-5.5');
      expect(result).not.toBeNull();
      expect(result.id).toBe('openai-default');
      expect(result.models.find((model) => model.modelId === 'gpt-5.5').enabled).toBe(false);
    });

    it('getAgentTypeForProvider returns codex for built-in OpenAI', () => {
      expect(repo.getAgentTypeForProvider('openai-default')).toBe('codex');
    });
  });
});
