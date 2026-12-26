import { Router } from 'express';
import { databaseManager, modelProviders } from '../database.js';
import { readFirstInstallDetection } from '../db/firstInstallState.js';
import {
  COMMIT_ATTRIBUTION_VALIDATION_MESSAGE,
  CreateProviderRequest,
  UpdateProviderRequest,
  CreateProviderModelRequest,
  ReorderProviderModelsRequest,
  TestConnectionRequest,
} from '@circuschief/shared/contracts/providers';
import { testProviderConnection, buildProviderTestConfig } from '../services/providerTestService.js';
import { assertValidReorder } from '../db/providerModelOperations.js';
import { publishEmptiedTierDegradations } from '../services/tierDegradationNotifier.js';
import { publishCatalogInvalidation } from '../services/catalogInvalidation.js';
import { getProviderAllowanceService, notifyAllowanceListChangedAfterMutation } from '../services/providerAllowanceServiceInstance.js';
import { refreshGrokCatalogIfEmpty } from '../services/grokBuildDiscovery.js';

// Error message constants
const ERR_PROVIDER_NOT_FOUND = 'Provider not found';

const router = Router();

/**
 * Redact auth token in provider response
 * @param {Object} provider - Provider object
 * @returns {Object} Provider with redacted auth token
 */
function redactAuthToken(provider) {
  if (!provider) return provider;
  const state = readFirstInstallDetection(databaseManager.get());
  const result = state?.state === 'complete' ? state.report?.[provider.id] : null;
  let initialDetection = null;
  if (result?.outcome === 'detected') initialDetection = { outcome: 'detected' };
  if (result?.outcome === 'not_detected' && ['missing', 'not_executable'].includes(result.reason)) {
    initialDetection = { outcome: result.outcome, reason: result.reason };
  }
  if (result?.outcome === 'indeterminate' && ['failed', 'timeout'].includes(result.reason)) {
    initialDetection = { outcome: result.outcome, reason: result.reason };
  }
  return {
    ...provider,
    authToken: provider.authToken ? '••••••••' : null,
    initialDetection,
  };
}

// GET /api/providers - List all providers
router.get('/', async (_req, res) => {
  try {
    try {
      await refreshGrokCatalogIfEmpty({ modelProviders });
    } catch {
      /* discovery never blocks the catalog */
    }
    const allProviders = modelProviders.getAll();
    // Redact auth tokens in response
    const sanitized = allProviders.map(redactAuthToken);
    res.json(sanitized);
  } catch (error) {
    if (error.message === COMMIT_ATTRIBUTION_VALIDATION_MESSAGE) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

// Must precede /:id so "allowances" is never interpreted as a provider id.
router.get('/allowances', (_req, res) => {
  try {
    res.json(getProviderAllowanceService().getSnapshots());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/providers - Create provider
router.post('/', async (req, res) => {
  const result = CreateProviderRequest.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: result.error.issues[0].message });
  }

  try {
    const provider = modelProviders.create(result.data);
    publishCatalogInvalidation('providers');
    await notifyAllowanceListChangedAfterMutation();
    res.status(201).json(redactAuthToken(provider));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/providers/:id - Get provider details
router.get('/:id', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }
    res.json(redactAuthToken(provider));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PATCH /api/providers/:id - Update provider
router.patch('/:id', async (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const result = UpdateProviderRequest.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.issues[0].message });
    }

    const { provider: updated, degradation } = modelProviders.updateWithDegradation(req.params.id, result.data);
    publishEmptiedTierDegradations(degradation);
    publishCatalogInvalidation('providers');
    await notifyAllowanceListChangedAfterMutation();
    res.json(redactAuthToken(updated));
  } catch (error) {
    if (
      error.message === 'Cannot delete built-in provider' ||
      error.message.startsWith('Built-in providers can only update')
    ) {
      return res.status(403).json({ error: error.message });
    }
    if (error.message === COMMIT_ATTRIBUTION_VALIDATION_MESSAGE) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/providers/:id - Delete provider
router.delete('/:id', async (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const degradation = modelProviders.deleteWithDegradation(req.params.id);
    publishEmptiedTierDegradations(degradation);
    publishCatalogInvalidation('providers');
    await notifyAllowanceListChangedAfterMutation();
    res.status(204).send();
  } catch (error) {
    if (error.message === 'Cannot delete built-in provider') {
      return res.status(403).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

// POST /api/providers/test - Test provider configuration (before saving)
router.post('/test', async (req, res) => {
  const result = TestConnectionRequest.safeParse(req.body);
  if (!result.success) {
    return res.status(400).json({ error: result.error.issues[0].message });
  }

  try {
    // Finding #9: both test routes share one config builder — same model
    // fallback, same meta-kind cwd rule (tmpdir when the caller omits it).
    const testResult = await testProviderConnection(buildProviderTestConfig(result.data));
    res.json(testResult);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Internal server error',
      details: {
        type: error.name,
      },
    });
  }
});

// POST /api/providers/:id/test - Test existing provider connection
router.post('/:id/test', async (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const testResult = await testProviderConnection(buildProviderTestConfig(provider));
    res.json(testResult);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Internal server error',
      details: {
        type: error.name,
      },
    });
  }
});

// GET /api/providers/:id/models - List models for provider
router.get('/:id/models', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const models = modelProviders.getModels(req.params.id);
    res.json(models);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET /api/providers/:id/models/historical?modelId=... - Resolve a model id
// that may be disabled or soft-removed, for a session that already
// references it (FRD-built-in-model-choices.md §0 historical continuity).
// Not for general listing -- normal pickers must never see removed rows.
router.get('/:id/models/historical', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const modelId = req.query.modelId;
    if (!modelId || typeof modelId !== 'string') {
      return res.status(400).json({ error: 'modelId query parameter is required' });
    }

    const model = modelProviders.getHistoricalModel(req.params.id, modelId);
    if (!model) {
      return res.status(404).json({ error: 'Model not found' });
    }
    res.json(model);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// POST /api/providers/:id/models - Add model to provider (built-in and
// custom providers share this path; a soft-removed row is restored instead
// of duplicated).
router.post('/:id/models', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const result = CreateProviderModelRequest.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.issues[0].message });
    }

    const model = modelProviders.addModel(req.params.id, result.data);
    publishCatalogInvalidation('providers');
    res.status(201).json(model);
  } catch (error) {
    if (error.message.includes('already exists for this provider')) {
      return res.status(409).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/providers/:id/models/order - Persist a provider's model order
router.put('/:id/models/order', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    const result = ReorderProviderModelsRequest.safeParse(req.body);
    if (!result.success) return res.status(400).json({ error: result.error.issues[0].message });

    // Same validation `reorderModels` itself now enforces (assertValidReorder)
    // -- checked here too so HTTP callers get a 400 instead of a 500.
    const models = modelProviders.getModels(req.params.id);
    try {
      assertValidReorder(models, result.data.order);
    } catch (validationError) {
      return res.status(400).json({ error: validationError.message });
    }

    const reordered = modelProviders.reorderModels(req.params.id, result.data.order);
    publishCatalogInvalidation('providers');
    res.json(reordered);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// PATCH /api/providers/:id/models/:modelId - Update model
router.patch('/:id/models/:modelId', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.id);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const model = modelProviders.getModelById(req.params.modelId);
    if (!model) {
      return res.status(404).json({ error: 'Model not found' });
    }

    if (model.providerId !== req.params.id) {
      return res.status(400).json({ error: 'Model does not belong to this provider' });
    }

    const result = CreateProviderModelRequest.partial().safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({ error: result.error.issues[0].message });
    }

    const { model: updated, degradation } = modelProviders.updateModelWithDegradation(req.params.modelId, result.data);
    publishEmptiedTierDegradations(degradation);
    publishCatalogInvalidation('providers');
    res.json(updated);
  } catch (error) {
    if (error.message === 'Cannot change the model id of a built-in provider model') {
      return res.status(403).json({ error: error.message });
    }
    res.status(500).json({ error: error.message });
  }
});

// DELETE /api/providers/:id/models/:modelId - Remove model
router.delete('/:providerId/models/:modelId', (req, res) => {
  try {
    const provider = modelProviders.getById(req.params.providerId);
    if (!provider) {
      return res.status(404).json({ error: ERR_PROVIDER_NOT_FOUND });
    }

    const model = modelProviders.getModelById(req.params.modelId);
    if (!model) {
      return res.status(404).json({ error: 'Model not found' });
    }

    if (model.providerId !== req.params.providerId) {
      return res.status(400).json({ error: 'Model does not belong to this provider' });
    }

    // Soft-remove: works identically for built-in and custom providers.
    const { degradation } = modelProviders.removeModelWithDegradation(req.params.modelId);
    publishEmptiedTierDegradations(degradation);
    publishCatalogInvalidation('providers');
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
