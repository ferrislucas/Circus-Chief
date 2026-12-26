import { modelProviders } from '../database.js';
import { resolveImplicitDefault } from '@circuschief/shared';

/**
 * Server-side resolution of the implicit usable system default (FRD 8):
 * maps the live provider catalog to the plain shape the shared policy
 * consumes and returns the deterministic (modelId, providerId) pair — or
 * null when no enabled provider has a selectable model (AC12/AC13).
 *
 * The result is resolved per request and never persisted: system defaults
 * stay null in ProjectDefaultsRepository and no project override is created
 * for an implicit selection.
 *
 * @returns {{ modelId: string, providerId: string } | null}
 */
export function resolveUsableSystemDefault() {
  const providers = modelProviders.getAll().map((provider) => ({
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    isBuiltIn: provider.isBuiltIn,
    enabled: provider.enabled,
    models: (provider.models || []).map((model) => ({
      modelId: model.modelId,
      tier: model.tier,
      enabled: model.enabled,
      sortOrder: model.sortOrder,
      removedAt: model.removedAt,
    })),
  }));
  return resolveImplicitDefault(providers);
}
