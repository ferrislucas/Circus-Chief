import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { EventEmitter } from 'events';
import { _resetGrokDiscoveryCacheForTests, upsertGrokModels, XAI_PROVIDER_ID } from '../services/grokBuildDiscovery.js';
import request from 'supertest';
import { tmpdir } from 'node:os';
import { modelProviders, modelTiers, projects, sessions } from '../database.js';
import { testProviderConnection } from '../services/providerTestService.js';
import { OPENAI_MODELS, CLAUDE_MODELS, buildTierRef, WS_MESSAGE_TYPES } from '@circuschief/shared';

const { mockAllowanceService } = vi.hoisted(() => ({
  mockAllowanceService: {
    getSnapshots: vi.fn(() => ({ snapshots: [], activeProviderIds: [] })),
    observe: vi.fn(),
  },
}));

const grokProbe = vi.hoisted(() => ({ spawns: 0, stdout: '', exitCode: 1 }));
vi.mock('../services/grokBuildDiscovery.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, refreshGrokCatalogIfEmpty: (opts = {}) => actual.refreshGrokCatalogIfEmpty({
    ...opts,
    spawnImpl: () => {
      grokProbe.spawns += 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => { child.stdout.emit('data', grokProbe.stdout); child.emit('exit', grokProbe.exitCode); });
      return child;
    },
  }) };
});

// Mock providerTestService so we can spy on kind forwarding without hitting
// external APIs. buildProviderTestConfig stays real: it is the shared
// config builder both test routes go through (finding #9).
vi.mock('../services/providerTestService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    testProviderConnection: vi.fn(),
  };
});

vi.mock('../services/providerAllowanceServiceInstance.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProviderAllowanceService: vi.fn(() => mockAllowanceService),
  };
});

// Boundary mock: the routes call the real notify helper, which calls the
// real invalidator, which dynamically imports this broadcast. Asserting here
// observes the full production chain; mocking the intermediate invalidator
// would bypass it (its reference is closed over inside the real helper).
vi.mock('../websocket.js', () => ({
  broadcastToSession: vi.fn(),
  broadcastToProject: vi.fn(),
  broadcast: vi.fn(() => Promise.resolve()),
}));

// Import the router
import providersRouter from './providers.js';
import { broadcastToSession, broadcastToProject, broadcast } from '../websocket.js';
import { SessionTemplateRepository } from '../db/SessionTemplateRepository.js';
import { databaseManager } from '../db/DatabaseManager.js';

describe('Providers API', () => {
  let app;
  let testProviderId;
  let testModelId;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAllowanceService.getSnapshots.mockReturnValue({
      snapshots: [{ providerId: 'openai-default', providerName: 'OpenAI', status: 'unknown' }],
      activeProviderIds: [],
    });

    app = express();
    app.use(express.json());
    app.use('/api/providers', providersRouter);
  });

  describe('xAI catalog discovery', () => {
    beforeEach(() => {
      _resetGrokDiscoveryCacheForTests();
      grokProbe.spawns = 0;
      grokProbe.stdout = 'grok-4.5\n';
      grokProbe.exitCode = 0;
    });
    afterEach(() => _resetGrokDiscoveryCacheForTests());

    it('keeps a deleted model removed and limits empty-catalog probes', async () => {
      const row = modelProviders.addModel(XAI_PROVIDER_ID, { modelId: 'grok-4.5', displayName: 'grok-4.5' });
      await request(app).delete(`/api/providers/${XAI_PROVIDER_ID}/models/${row.id}`).expect(204);
      const removedAt = modelProviders.getModelById(row.id).removedAt;
      for (let i = 0; i < 2; i += 1) {
        const response = await request(app).get('/api/providers').expect(200);
        expect(response.body.find((provider) => provider.id === XAI_PROVIDER_ID).models).toEqual([]);
      }
      expect(grokProbe.spawns).toBe(1);
      expect(modelProviders.getModelById(row.id).removedAt).toBe(removedAt);
      expect(modelProviders.getModels(XAI_PROVIDER_ID, { includeRemoved: true })).toHaveLength(1);
      const detail = await request(app).get(`/api/providers/${XAI_PROVIDER_ID}`).expect(200);
      expect(detail.body.models).toEqual([]);
    });

    it('restores a removed model only on explicit re-add', async () => {
      const row = modelProviders.addModel(XAI_PROVIDER_ID, { modelId: 'grok-4.5', displayName: 'grok-4.5' });
      await request(app).delete(`/api/providers/${XAI_PROVIDER_ID}/models/${row.id}`).expect(204);
      const restored = await request(app).post(`/api/providers/${XAI_PROVIDER_ID}/models`)
        .send({ modelId: 'grok-4.5', displayName: 'Grok 4.5' }).expect(201);
      expect(restored.body).toMatchObject({ id: row.id, removedAt: null, displayName: 'Grok 4.5' });
      const before = modelProviders.getModelById(row.id);
      expect(upsertGrokModels(modelProviders, ['grok-4.5', 'grok-4.7'])).toEqual(['grok-4.7']);
      expect(modelProviders.getModelById(row.id)).toEqual(before);
    });
  });

  describe('tier degradation reconciliation', () => {
    it('publishes canonical session updates after deleting a provider that empties a tier', async () => {
      const provider = modelProviders.create({ name: 'Tier deletion API provider', kind: 'anthropic' });
      testProviderId = provider.id;
      modelProviders.addModel(provider.id, { modelId: 'tier-delete-api-model', displayName: 'Tier model' });
      const tier = modelTiers.create({
        name: 'Tier deletion API tier',
        members: [{ providerId: provider.id, modelId: 'tier-delete-api-model', position: 0 }],
      });
      const project = projects.create('Tier deletion API project', '/tmp/tier-deletion-api');
      const session = sessions.create(project.id, 'Tier deletion API session', 'Prompt', {
        status: 'waiting', model: buildTierRef(tier.id),
      });

      await request(app).delete(`/api/providers/${provider.id}`).expect(204);

      expect(broadcastToSession).toHaveBeenCalledWith(
        session.id,
        WS_MESSAGE_TYPES.SESSION_UPDATED,
        expect.objectContaining({ session: expect.objectContaining({ model: null, providerId: null }) })
      );
      expect(broadcastToProject).toHaveBeenCalledWith(
        project.id,
        WS_MESSAGE_TYPES.SESSION_UPDATED,
        expect.any(Object)
      );
    });
  });

  describe('concrete reference repair (finding 8)', () => {
    it('repairs concrete dependents and publishes the repair on DELETE', async () => {
      const provider = modelProviders.create({ name: 'Concrete repair API provider', kind: 'anthropic' });
      testProviderId = provider.id;
      modelProviders.addModel(provider.id, { modelId: 'concrete-repair-api-model', displayName: 'M' });
      const project = projects.create('Concrete repair API project', '/tmp/concrete-repair-api');
      const template = new SessionTemplateRepository().create({
        projectId: project.id,
        name: 'Concrete repair template',
        prompt: 'prompt',
        model: 'concrete-repair-api-model',
        providerId: provider.id,
      });
      const session = sessions.create(project.id, 'Concrete repair session', 'Prompt', { status: 'waiting' });
      sessions.update(session.id, { model: 'concrete-repair-api-model', providerId: provider.id });

      await request(app).delete(`/api/providers/${provider.id}`).expect(204);
      testProviderId = null;

      expect(new SessionTemplateRepository().getById(template.id)).toMatchObject({
        model: null,
        providerId: null,
      });
      expect(sessions.getById(session.id)).toMatchObject({ model: null, providerId: null });
      // The committed repair is published so open clients drop the dead pair.
      expect(broadcastToSession).toHaveBeenCalledWith(
        session.id,
        WS_MESSAGE_TYPES.SESSION_UPDATED,
        expect.any(Object)
      );
    });

    it('returns 500 with no broadcasts when the repair fails', async () => {
      const provider = modelProviders.create({ name: 'Concrete repair failure provider', kind: 'anthropic' });
      testProviderId = provider.id;
      modelProviders.addModel(provider.id, { modelId: 'concrete-repair-failure-model', displayName: 'M' });
      const project = projects.create('Concrete repair failure project', '/tmp/concrete-repair-failure');
      new SessionTemplateRepository().create({
        projectId: project.id,
        name: 'Concrete repair failure template',
        prompt: 'prompt',
        model: 'concrete-repair-failure-model',
        providerId: provider.id,
      });

      const db = databaseManager.get();
      db.exec(`CREATE TEMP TRIGGER finding8_api_inject_failure
        BEFORE UPDATE ON session_templates
        BEGIN SELECT RAISE(ABORT, 'injected repair failure'); END;`);
      let res;
      try {
        res = await request(app).delete(`/api/providers/${provider.id}`).expect(500);
      } finally {
        db.exec('DROP TRIGGER IF EXISTS finding8_api_inject_failure');
      }
      expect(res.body.error).toMatch(/injected repair failure/);

      // Rolled back: the provider survives and no success/degradation notice
      // was published for a deletion that never committed.
      expect(modelProviders.getById(provider.id)).not.toBeNull();
      expect(broadcastToSession).not.toHaveBeenCalled();
      expect(broadcastToProject).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  afterEach(() => {
    // Cleanup test data
    if (testProviderId) {
      try {
        modelProviders.delete(testProviderId);
      } catch (e) {
        // Ignore if already deleted
      }
      testProviderId = null;
    }
  });

  describe('GET /api/providers/allowances', () => {
    it('always returns snapshots with no opt-in gate', async () => {
      const response = await request(app).get('/api/providers/allowances').expect(200);
      expect(response.body.snapshots.length).toBeGreaterThan(0);
      expect(mockAllowanceService.getSnapshots).toHaveBeenCalledOnce();
    });
  });

  describe('allowance mutation routes', () => {
    it('does not mount test-observe in the normal router, even in VCR mode', async () => {
      const previousVcrMode = process.env.VCR_MODE;
      process.env.VCR_MODE = 'replay';

      try {
        await request(app)
          .post('/api/providers/allowances/test-observe')
          .send({ snapshot: { providerId: 'openai-default', allowances: [] } })
          .expect(404);

        expect(mockAllowanceService.observe).not.toHaveBeenCalled();
      } finally {
        if (previousVcrMode === undefined) delete process.env.VCR_MODE;
        else process.env.VCR_MODE = previousVcrMode;
      }
    });
  });

  describe('provider mutation allowance invalidation', () => {
    it('invalidates exactly once after a successful create', async () => {
      const response = await request(app)
        .post('/api/providers')
        .send({ name: 'Invalidation Probe', kind: 'openai' })
        .expect(201);

      testProviderId = response.body.id;
      expect(broadcast.mock.calls.filter(([type]) => type === WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED)).toHaveLength(1);
      expect(broadcast).toHaveBeenLastCalledWith(WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED, {});
    });

    it('invalidates exactly once after a successful update', async () => {
      const provider = modelProviders.create({ name: 'Update Probe', kind: 'anthropic' });
      testProviderId = provider.id;

      await request(app)
        .patch(`/api/providers/${provider.id}`)
        .send({ name: 'Update Probe Renamed' })
        .expect(200);

      expect(broadcast.mock.calls.filter(([type]) => type === WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED)).toHaveLength(1);
      expect(broadcast).toHaveBeenLastCalledWith(WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED, {});
    });

    it('invalidates exactly once after a successful delete', async () => {
      const provider = modelProviders.create({ name: 'Delete Probe', kind: 'anthropic' });

      await request(app).delete(`/api/providers/${provider.id}`).expect(204);

      expect(broadcast.mock.calls.filter(([type]) => type === WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED)).toHaveLength(1);
      expect(broadcast).toHaveBeenLastCalledWith(WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED, {});
    });

    it('still succeeds with a logged diagnostic when the broadcast layer fails', async () => {
      broadcast.mockImplementation((type) => type === WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED
        ? Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
        : Promise.resolve());
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const response = await request(app)
          .post('/api/providers')
          .send({ name: 'Failing Broadcast Probe', kind: 'openai' })
          .expect(201);

        testProviderId = response.body.id;
        expect(broadcast.mock.calls.filter(([type]) => type === WS_MESSAGE_TYPES.PROVIDER_ALLOWANCE_LIST_INVALIDATED)).toHaveLength(1);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0].join(' ')).toContain('list-invalidation-failed');
      } finally {
        warn.mockRestore();
        broadcast.mockImplementation(() => Promise.resolve());
      }
    });

    it.each([
      ['create with an invalid body', 'post', '/api/providers', { name: '', kind: 'openai' }, 400],
      ['update of an unknown id', 'patch', '/api/providers/no-such-provider', { name: 'Nope' }, 404],
      ['delete of an unknown id', 'delete', '/api/providers/no-such-provider', undefined, 404],
    ])('emits no invalidation on failed mutation: %s', async (_caseName, method, url, body, status) => {
      const pending = request(app)[method](url);
      if (body !== undefined) pending.send(body);
      await pending.expect(status);

      expect(broadcast).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/providers', () => {
    it('returns both built-in Anthropic and OpenAI providers', async () => {
      const response = await request(app)
        .get('/api/providers')
        .expect(200);

      const anthropic = response.body.find((provider) => provider.id === 'anthropic-default');
      const openai = response.body.find((provider) => provider.id === 'openai-default');

      expect(anthropic).toMatchObject({
        kind: 'anthropic',
        isBuiltIn: true,
      });
      expect(openai).toMatchObject({
        name: 'OpenAI (Official)',
        kind: 'openai',
        isBuiltIn: true,
        authToken: null,
        baseUrl: null,
      });
      expect(openai.models.map((model) => model.modelId).sort()).toEqual(
        OPENAI_MODELS.map((model) => model.id).sort()
      );
      expect(anthropic).toHaveProperty('commitAttributionOverride');
      expect(openai).toHaveProperty('commitAttributionOverride');
    });

    it('exposes Opus 5 on the built-in Anthropic provider as the current, enabled default; Opus 4.8 as older and disabled', async () => {
      const response = await request(app)
        .get('/api/providers')
        .expect(200);

      const anthropic = response.body.find((provider) => provider.id === 'anthropic-default');
      expect(anthropic.models.map((model) => model.modelId).sort()).toEqual(
        CLAUDE_MODELS.map((model) => model.id).sort()
      );

      const opus5 = anthropic.models.find((model) => model.modelId === 'claude-opus-5');
      expect(opus5).toMatchObject({
        displayName: 'Opus 5',
        tier: 'opus',
        lifecycle: 'current',
        enabled: true,
      });

      const opus48 = anthropic.models.find((model) => model.modelId === 'claude-opus-4-8');
      expect(opus48).toMatchObject({
        displayName: 'Opus 4.8',
        tier: 'opus',
        lifecycle: 'older',
        enabled: false,
      });
    });
  });

  describe('commit attribution provider field', () => {
    it('creates and returns commitAttributionOverride', async () => {
      const response = await request(app)
        .post('/api/providers')
        .send({
          name: 'Attribution API Provider',
          kind: 'openai',
          commitAttributionOverride: 'Codex <noreply@openai.com>',
        })
        .expect(201);

      testProviderId = response.body.id;
      expect(response.body.commitAttributionOverride).toBe('Co-authored-by: Codex <noreply@openai.com>');
    });

    it('normalizes cleared attribution to null', async () => {
      const provider = modelProviders.create({
        name: 'Clear Attribution',
        kind: 'anthropic',
        commitAttributionOverride: 'Co-authored-by: Claude <noreply@anthropic.com>',
      });
      testProviderId = provider.id;

      const response = await request(app)
        .patch(`/api/providers/${provider.id}`)
        .send({ commitAttributionOverride: '   ' })
        .expect(200);

      expect(response.body.commitAttributionOverride).toBeNull();
    });

    it('rejects malformed attribution values', async () => {
      const provider = modelProviders.create({ name: 'Reject Attribution', kind: 'openai' });
      testProviderId = provider.id;

      await request(app)
        .patch(`/api/providers/${provider.id}`)
        .send({ commitAttributionOverride: 42 })
        .expect(400);

      await request(app)
        .patch(`/api/providers/${provider.id}`)
        .send({ commitAttributionOverride: 'noreply@openai.com' })
        .expect(400);

      await request(app)
        .post('/api/providers')
        .send({
          name: 'Bad Attribution API Provider',
          kind: 'openai',
          commitAttributionOverride: 'Codex <noreply@openai.com>\nMore',
        })
        .expect(400);
    });

    it('allows built-in attribution updates but rejects unrelated built-in fields', async () => {
      await request(app)
        .patch('/api/providers/openai-default')
        .send({ commitAttributionOverride: 'Codex <noreply@openai.com>' })
        .expect(200)
        .expect((response) => {
          expect(response.body.commitAttributionOverride).toBe('Co-authored-by: Codex <noreply@openai.com>');
        });

      await request(app)
        .patch('/api/providers/openai-default')
        .send({ name: 'Nope' })
        .expect(403);

      await request(app)
        .patch('/api/providers/openai-default')
        .send({ commitAttributionOverride: null })
        .expect(200);
    });
  });

  describe('PATCH /api/providers/:id/models/:modelId', () => {
    beforeEach(() => {
      // Create a test provider with a model
      const provider = modelProviders.create({
        name: 'Test Provider',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });
      testProviderId = provider.id;

      const model = modelProviders.addModel(provider.id, {
        modelId: 'test-sonnet-v1',
        displayName: 'Test Sonnet',
        tier: 'sonnet',
      });
      testModelId = model.id;
    });

    afterEach(() => {
      // Cleanup is handled in the outer afterEach
    });

    it('200: successfully updates a model\'s fields', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({ modelId: 'updated-sonnet-v2' })
        .expect(200);

      expect(response.body.modelId).toBe('updated-sonnet-v2');
      expect(response.body.displayName).toBe('Test Sonnet');
      expect(response.body.tier).toBe('sonnet');
    });

    it('200: updates multiple fields at once', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({
          modelId: 'new-model-id',
          displayName: 'New Display Name',
          tier: 'opus',
        })
        .expect(200);

      expect(response.body.modelId).toBe('new-model-id');
      expect(response.body.displayName).toBe('New Display Name');
      expect(response.body.tier).toBe('opus');
    });

    it('200: returns model unchanged when updating with empty object', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({})
        .expect(200);

      expect(response.body.modelId).toBe('test-sonnet-v1');
      expect(response.body.displayName).toBe('Test Sonnet');
      expect(response.body.tier).toBe('sonnet');
    });

    it('404: provider not found', async () => {
      const response = await request(app)
        .patch('/api/providers/non-existent-provider/models/some-model-id')
        .send({ modelId: 'new-id' })
        .expect(404);

      expect(response.body.error).toBe('Provider not found');
    });

    it('404: model not found', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/non-existent-model-id`)
        .send({ modelId: 'new-id' })
        .expect(404);

      expect(response.body.error).toBe('Model not found');
    });

    it('400: model doesn\'t belong to the specified provider', async () => {
      // Create another provider with its own model
      const otherProvider = modelProviders.create({
        name: 'Other Provider',
        baseUrl: 'https://api.other.com',
        authToken: 'other-token',
      });

      const otherModel = modelProviders.addModel(otherProvider.id, {
        modelId: 'other-model',
        displayName: 'Other Model',
        tier: 'sonnet',
      });

      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${otherModel.id}`)
        .send({ modelId: 'new-id' })
        .expect(400);

      expect(response.body.error).toBe('Model does not belong to this provider');

      // Cleanup
      modelProviders.delete(otherProvider.id);
    });

    it('400: invalid request body (Zod validation - empty modelId)', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({ modelId: '' }) // Empty string should fail min(1)
        .expect(400);

      expect(response.body.error).toBeDefined();
    });

    it('400: invalid request body (Zod validation - invalid tier)', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({ tier: 'invalid-tier' })
        .expect(400);

      expect(response.body.error).toBeDefined();
      expect(response.body.error).toMatch(/tier|Invalid option/);
    });

    it('400: invalid request body (Zod validation - empty modelId)', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({ modelId: '' }) // Empty string should fail min(1)
        .expect(400);

      expect(response.body.error).toBeDefined();
    });

    it('400: rejects renaming a model to the Model Tier reference prefix', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({ modelId: 'tier::high' })
        .expect(400);

      expect(response.body.error).toMatch(/reserved "tier::" prefix/);
    });

    it('200: valid request with displayName update only', async () => {
      const response = await request(app)
        .patch(`/api/providers/${testProviderId}/models/${testModelId}`)
        .send({ displayName: 'Updated Display Name' })
        .expect(200);

      expect(response.body.displayName).toBe('Updated Display Name');
      expect(response.body.modelId).toBe('test-sonnet-v1'); // Unchanged
    });
  });

  describe('POST /api/providers/:id/models', () => {
    beforeEach(() => {
      // Create a test provider
      const provider = modelProviders.create({
        name: 'Add Model Test Provider',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });
      testProviderId = provider.id;
    });

    it('201: successfully adds a model to a provider', async () => {
      const response = await request(app)
        .post(`/api/providers/${testProviderId}/models`)
        .send({
          modelId: 'new-sonnet-model',
          displayName: 'New Sonnet',
          tier: 'sonnet',
        })
        .expect(201);

      expect(response.body.modelId).toBe('new-sonnet-model');
      expect(response.body.displayName).toBe('New Sonnet');
      expect(response.body.tier).toBe('sonnet');
      expect(response.body.id).toBeDefined();

      // Verify model exists in database
      const models = modelProviders.getModels(testProviderId);
      expect(models.some((m) => m.modelId === 'new-sonnet-model')).toBe(true);
    });

    it('404: provider not found', async () => {
      const response = await request(app)
        .post('/api/providers/non-existent/models')
        .send({
          modelId: 'test-model',
          displayName: 'Test',
          tier: 'sonnet',
        })
        .expect(404);

      expect(response.body.error).toBe('Provider not found');
    });

    it('400: invalid request body (Zod validation)', async () => {
      const response = await request(app)
        .post(`/api/providers/${testProviderId}/models`)
        .send({
          modelId: 'ab', // Too short
          displayName: 'Test',
          tier: 'invalid-tier',
        })
        .expect(400);

      expect(response.body.error).toBeDefined();
    });

    it('400: rejects the Model Tier reference prefix as a concrete model ID', async () => {
      const response = await request(app)
        .post(`/api/providers/${testProviderId}/models`)
        .send({
          modelId: 'tier::high',
          displayName: 'Ambiguous model',
        })
        .expect(400);

      expect(response.body.error).toMatch(/reserved "tier::" prefix/);
    });
  });

  describe('PUT /api/providers/:id/models/order', () => {
    let modelA;
    let modelB;

    beforeEach(() => {
      const provider = modelProviders.create({
        name: 'Reorder API Test Provider',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });
      testProviderId = provider.id;
      modelA = modelProviders.addModel(testProviderId, { modelId: 'reorder-a', displayName: 'A', tier: 'sonnet' });
      modelB = modelProviders.addModel(testProviderId, { modelId: 'reorder-b', displayName: 'B', tier: 'sonnet' });
    });

    it('200: persists a valid reorder', async () => {
      const response = await request(app)
        .put(`/api/providers/${testProviderId}/models/order`)
        .send({ order: [modelB.id, modelA.id] })
        .expect(200);

      expect(response.body.map((m) => m.id)).toEqual([modelB.id, modelA.id]);
    });

    it('404: provider not found', async () => {
      await request(app)
        .put('/api/providers/non-existent/models/order')
        .send({ order: [] })
        .expect(404);
    });

    it('400: rejects an id that does not belong to this provider', async () => {
      const response = await request(app)
        .put(`/api/providers/${testProviderId}/models/order`)
        .send({ order: [modelA.id, 'not-a-real-model-row-id'] })
        .expect(400);

      expect(response.body.error).toBe('Model does not belong to this provider');
    });

    it('400: rejects a duplicate id in the order list', async () => {
      const response = await request(app)
        .put(`/api/providers/${testProviderId}/models/order`)
        .send({ order: [modelA.id, modelA.id] })
        .expect(400);

      expect(response.body.error).toBe('Duplicate model ids in reorder request');
    });
  });

  describe('POST /api/providers/test (transient test)', () => {
    beforeEach(() => {
      testProviderConnection.mockReset();
      testProviderConnection.mockResolvedValue({
        success: true,
        message: 'ok',
        details: { model: 'any' },
      });
    });

    it('200: forwards anthropic kind to providerTestService', async () => {
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          kind: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          authToken: 'sk-ant-test',
          defaultSonnetModel: 'claude-sonnet-4',
        })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(testProviderConnection).toHaveBeenCalledTimes(1);
      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.kind).toBe('anthropic');
      expect(calledWith.baseUrl).toBe('https://api.anthropic.com');
      expect(calledWith.authToken).toBe('sk-ant-test');
      expect(calledWith.defaultSonnetModel).toBe('claude-sonnet-4');
    });

    it('200: forwards openai kind to providerTestService', async () => {
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          kind: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          authToken: 'sk-openai-test',
          defaultSonnetModel: 'gpt-5-codex',
        })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(testProviderConnection).toHaveBeenCalledTimes(1);
      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.kind).toBe('openai');
      expect(calledWith.baseUrl).toBe('https://api.openai.com/v1');
      expect(calledWith.authToken).toBe('sk-openai-test');
      expect(calledWith.defaultSonnetModel).toBe('gpt-5-codex');
    });

    it('400: rejects request when kind is missing', async () => {
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          baseUrl: 'https://api.anthropic.com',
          authToken: 'sk-ant-test',
        })
        .expect(400);

      expect(response.body.error).toBeDefined();
      expect(testProviderConnection).not.toHaveBeenCalled();
    });

    it('400: rejects request when kind is invalid', async () => {
      const response = await request(app)
        .post('/api/providers/test')
        .send({
          kind: 'bogus-kind',
          baseUrl: 'https://api.example.com',
          authToken: 'sk-test',
        })
        .expect(400);

      expect(response.body.error).toBeDefined();
      expect(testProviderConnection).not.toHaveBeenCalled();
    });

    it('propagates failure shape from providerTestService', async () => {
      testProviderConnection.mockResolvedValue({
        success: false,
        message: 'Authentication failed',
        details: { code: 401, type: 'authentication_error' },
      });

      const response = await request(app)
        .post('/api/providers/test')
        .send({
          kind: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          authToken: 'bad-key',
        })
        .expect(200);

      expect(response.body.success).toBe(false);
      expect(response.body.message).toBe('Authentication failed');
      expect(response.body.details.code).toBe(401);
    });

    // Finding #9 (route parity): a transient meta-kind test without an
    // explicit workingDirectory must probe with cwd = OS temp dir — the same
    // treatment the saved-provider route applies — instead of failing with
    // MISSING_WORKING_DIRECTORY deep inside the probe.
    it('200: fills workingDirectory=tmpdir() for meta kind when the request omits it (finding #9)', async () => {
      const response = await request(app)
        .post('/api/providers/test')
        .send({ kind: 'meta' })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(testProviderConnection).toHaveBeenCalledTimes(1);
      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.kind).toBe('meta');
      expect(calledWith.workingDirectory).toBe(tmpdir());
    });

    it('200: keeps an explicit workingDirectory for meta kind (finding #9)', async () => {
      await request(app)
        .post('/api/providers/test')
        .send({ kind: 'meta', workingDirectory: '/explicit/dir' })
        .expect(200);

      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.workingDirectory).toBe('/explicit/dir');
    });
  });

  describe('POST /api/providers/:id/test (saved provider)', () => {
    beforeEach(() => {
      testProviderConnection.mockReset();
      testProviderConnection.mockResolvedValue({
        success: true,
        message: 'ok',
        details: { model: 'any' },
      });
    });

    it('200: forwards stored provider kind (anthropic) to providerTestService', async () => {
      const provider = modelProviders.create({
        name: 'Saved Anthropic',
        kind: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        authToken: 'sk-ant-stored',
      });
      testProviderId = provider.id;

      modelProviders.addModel(provider.id, {
        modelId: 'claude-sonnet-4-stored',
        displayName: 'Sonnet Stored',
        tier: 'sonnet',
      });

      await request(app).post(`/api/providers/${provider.id}/test`).expect(200);

      expect(testProviderConnection).toHaveBeenCalledTimes(1);
      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.kind).toBe('anthropic');
      expect(calledWith.baseUrl).toBe('https://api.anthropic.com');
      expect(calledWith.authToken).toBe('sk-ant-stored');
      expect(calledWith.defaultSonnetModel).toBe('claude-sonnet-4-stored');
    });

    it('200: forwards stored provider kind (openai) to providerTestService', async () => {
      const provider = modelProviders.create({
        name: 'Saved OpenAI',
        kind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        authToken: 'sk-openai-stored',
      });
      testProviderId = provider.id;

      modelProviders.addModel(provider.id, {
        modelId: 'gpt-5-codex-stored',
        displayName: 'Codex Stored',
        tier: 'sonnet',
      });

      await request(app).post(`/api/providers/${provider.id}/test`).expect(200);

      expect(testProviderConnection).toHaveBeenCalledTimes(1);
      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.kind).toBe('openai');
      expect(calledWith.baseUrl).toBe('https://api.openai.com/v1');
      expect(calledWith.authToken).toBe('sk-openai-stored');
      expect(calledWith.defaultSonnetModel).toBe('gpt-5-codex-stored');
    });

    it('200: defaults kind to anthropic when stored provider has no kind', async () => {
      // Create provider without explicit kind - repo defaults to 'anthropic'.
      const provider = modelProviders.create({
        name: 'Legacy Provider',
        baseUrl: 'https://api.legacy.example',
        authToken: 'legacy-key',
      });
      testProviderId = provider.id;

      await request(app).post(`/api/providers/${provider.id}/test`).expect(200);

      expect(testProviderConnection).toHaveBeenCalledTimes(1);
      const calledWith = testProviderConnection.mock.calls[0][0];
      expect(calledWith.kind).toBe('anthropic');
    });

    it('404: provider not found', async () => {
      const response = await request(app)
        .post('/api/providers/non-existent-provider/test')
        .expect(404);

      expect(response.body.error).toBe('Provider not found');
      expect(testProviderConnection).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/providers/:providerId/models/:modelId', () => {
    beforeEach(() => {
      // Create a test provider with a model
      const provider = modelProviders.create({
        name: 'Delete Model Test Provider',
        baseUrl: 'https://api.test.com',
        authToken: 'test-token',
      });
      testProviderId = provider.id;

      const model = modelProviders.addModel(provider.id, {
        modelId: 'model-to-delete',
        displayName: 'To Delete',
        tier: 'sonnet',
      });
      testModelId = model.id;
    });

    it('204: successfully removes a model from a provider', async () => {
      await request(app)
        .delete(`/api/providers/${testProviderId}/models/${testModelId}`)
        .expect(204);

      // Verify model is removed
      const models = modelProviders.getModels(testProviderId);
      expect(models.find((m) => m.id === testModelId)).toBeUndefined();
    });

    it('404: provider not found', async () => {
      const response = await request(app)
        .delete('/api/providers/non-existent/models/some-model-id')
        .expect(404);

      expect(response.body.error).toBe('Provider not found');
    });

    it('404: model not found', async () => {
      const response = await request(app)
        .delete(`/api/providers/${testProviderId}/models/non-existent-model-id`)
        .expect(404);

      expect(response.body.error).toBe('Model not found');
    });

    it('400: model doesn\'t belong to the specified provider', async () => {
      // Create another provider with its own model
      const otherProvider = modelProviders.create({
        name: 'Other Provider',
        baseUrl: 'https://api.other.com',
        authToken: 'other-token',
      });

      const otherModel = modelProviders.addModel(otherProvider.id, {
        modelId: 'other-model',
        displayName: 'Other Model',
        tier: 'sonnet',
      });

      const response = await request(app)
        .delete(`/api/providers/${testProviderId}/models/${otherModel.id}`)
        .expect(400);

      expect(response.body.error).toBe('Model does not belong to this provider');

      // Cleanup
      modelProviders.delete(otherProvider.id);
    });
  });
});
