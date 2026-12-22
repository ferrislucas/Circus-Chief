import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { modelProviders, sessions, projectDefaults } from '../database.js';
import { ProjectRepository } from '../db/ProjectRepository.js';
import { validateAndPrepareSessionConfig, createSessionRow } from './projects-session-create.js';

/**
 * Real-database integration spec for the session-creation contract on
 * implicit selections (findings #2/#3, FRD 8/9, AC11/AC13): the resolved
 * pair lands on the session row, nothing is persisted as a saved project
 * override, and a fully implicit selection with no usable model fails 400
 * without creating a row or reaching dispatch.
 */

const projectRepository = new ProjectRepository();
let project;
let projectDir;
const createdProviderIds = [];

function seedProvider(kind, models = []) {
  const provider = modelProviders.create({ name: `${kind} fixture`, kind });
  createdProviderIds.push(provider.id);
  for (const model of models) modelProviders.addModel(provider.id, model);
  return provider.id;
}

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'session-create-int-'));
  project = projectRepository.create('integration fixture', projectDir);
  // The seeded built-ins (anthropic-default with claude-sonnet-5) would
  // otherwise win the implicit resolution; these tests control the enabled
  // catalog explicitly.
  modelProviders.db.prepare('UPDATE providers SET enabled = 0').run();
});

afterEach(() => {
  for (const id of createdProviderIds.splice(0)) {
    try { modelProviders.delete(id); } catch { /* best effort */ }
  }
  rmSync(projectDir, { recursive: true, force: true });
});

describe('session creation with implicit model selections (real database)', () => {
  it('an OpenAI-only install resolves the implicit pair onto the created session without saving a project override (AC11, FRD 8)', async () => {
    const openaiId = seedProvider('openai', [{ modelId: 'gpt-5.2', displayName: 'GPT 5.2' }]);
    const prepared = await validateAndPrepareSessionConfig({ prompt: 'hello' }, [], project.id, project);
    expect(prepared.error).toBeUndefined();
    expect(prepared.config.model).toBe('gpt-5.2');
    expect(prepared.config.providerId).toBe(openaiId);

    const session = createSessionRow(project.id, prepared.config, prepared.nextTemplateId, undefined);
    const stored = sessions.getById(session.id);
    expect(stored.model).toBe('gpt-5.2');
    expect(stored.providerId).toBe(openaiId);

    // The implicit default is resolved per request — never persisted at
    // project scope (FRD 8: "do not create a saved project override").
    const savedDefaults = projectDefaults.getByProjectId(project.id);
    const savedModel = savedDefaults?.model ?? savedDefaults?.defaultModel ?? null;
    expect(savedModel).toBeNull();
    expect(savedDefaults?.providerId ?? savedDefaults?.defaultProviderId ?? null).toBeNull();
  });

  it('a fully implicit selection with no usable model fails 400 with an actionable message and creates no session row (AC13)', async () => {
    seedProvider('xai'); // enabled provider, empty catalog — nothing usable
    const prepared = await validateAndPrepareSessionConfig({ prompt: 'hello' }, [], project.id, project);
    expect(prepared.status).toBe(400);
    expect(prepared.error).toMatch(/no enabled provider/i);
    // No session row was created…
    expect(sessions.getByProjectId(project.id)).toEqual([]);
    // …so nothing can dispatch.
  });

  it('an explicit disabled provider/model submission fails 400 naming the provider with no row created (AC9)', async () => {
    const openaiId = seedProvider('openai', [{ modelId: 'gpt-5.2', displayName: 'GPT 5.2' }]);
    modelProviders.db.prepare('UPDATE providers SET enabled = 0 WHERE id = ?').run(openaiId);

    const prepared = await validateAndPrepareSessionConfig(
      { prompt: 'hello', model: 'gpt-5.2', providerId: openaiId }, [], project.id, project
    );
    expect(prepared.status).toBe(400);
    expect(prepared.error).toContain('gpt-5.2');
    expect(prepared.error).toContain(openaiId);
    expect(prepared.error).toMatch(/disabled/i);
    expect(sessions.getByProjectId(project.id)).toEqual([]);
  });
});
