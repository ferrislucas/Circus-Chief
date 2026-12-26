import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { modelProviders } from '../database.js';
import { prepareSessionConfig } from './projects-session-helpers.js';
import { ProjectDefaultsRepository } from '../db/ProjectDefaultsRepository.js';
import { resolveUsableSystemDefault } from '../services/defaultModelPolicy.js';

/**
 * Real-database spec for the implicit system-default policy in
 * `prepareSessionConfig` (finding #2, FRD 8/AC11/AC12). Unlike
 * projects-session-helpers.test.js (fully mocked database facade), this file
 * runs the resolver against the real seeded catalog.
 */

const SYSTEM_DEFAULTS = ProjectDefaultsRepository.getSystemDefaults();

let createdIds = [];

function seedProvider(kind, models = []) {
  const provider = modelProviders.create({ name: `${kind} fixture`, kind });
  createdIds.push(provider.id);
  for (const model of models) modelProviders.addModel(provider.id, model);
  return provider.id;
}

beforeEach(() => {
  createdIds = [];
  // The seeded built-ins (anthropic-default with claude-sonnet-5, etc.)
  // would otherwise win the implicit resolution; these tests control the
  // enabled catalog explicitly.
  modelProviders.db.prepare('UPDATE providers SET enabled = 0').run();
});
afterEach(() => {
  for (const id of createdIds) {
    try { modelProviders.delete(id); } catch { /* fixture cleanup best-effort */ }
  }
});

describe('implicit usable system default (real database)', () => {
  it('resolveUsableSystemDefault returns the OpenAI pair on an OpenAI-only install (AC11)', () => {
    const openaiId = seedProvider('openai', [{ modelId: 'gpt-5.2', displayName: 'GPT 5.2' }]);
    expect(resolveUsableSystemDefault()).toEqual({ modelId: 'gpt-5.2', providerId: openaiId });
  });

  it('prepareSessionConfig resolves the implicit pair when the cascade yields no model', () => {
    const openaiId = seedProvider('openai', [{ modelId: 'gpt-5.2', displayName: 'GPT 5.2' }]);
    const config = prepareSessionConfig({}, null, SYSTEM_DEFAULTS);
    expect(config.model).toBe('gpt-5.2');
    expect(config.providerId).toBe(openaiId);
  });

  it('an explicit providerId keeps provider-only semantics without inventing a model', () => {
    const openaiId = seedProvider('openai', [{ modelId: 'gpt-5.2', displayName: 'GPT 5.2' }]);
    const config = prepareSessionConfig({ providerId: openaiId }, null, SYSTEM_DEFAULTS);
    expect(config.model).toBeNull();
    expect(config.providerId).toBe(openaiId);
  });

  it('skips an enabled provider with no selectable models and yields null (AC12)', () => {
    seedProvider('xai'); // detected xAI with an empty catalog
    expect(resolveUsableSystemDefault()).toBeNull();
    const config = prepareSessionConfig({}, null, SYSTEM_DEFAULTS);
    expect(config.model).toBeNull();
    expect(config.providerId).toBeNull();
  });

  it('explicit project defaults still cascade untouched (FRD 9)', () => {
    seedProvider('openai', [{ modelId: 'gpt-5.2', displayName: 'GPT 5.2' }]);
    const config = prepareSessionConfig({}, { model: 'gpt-explicit', providerId: 'whatever' }, SYSTEM_DEFAULTS);
    expect(config.model).toBe('gpt-explicit');
    expect(config.providerId).toBe('whatever');
  });

  it('an empty catalog resolves to null and stays null (AC13 baseline)', () => {
    expect(resolveUsableSystemDefault()).toBeNull();
    const config = prepareSessionConfig({}, null, SYSTEM_DEFAULTS);
    expect(config.model).toBeNull();
    expect(config.providerId).toBeNull();
  });
});
