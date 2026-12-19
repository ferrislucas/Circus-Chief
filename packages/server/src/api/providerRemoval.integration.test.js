import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { DatabaseManager } from '../db/DatabaseManager.js';
import { providerMigrations } from '../db/migrations/providerMigrations.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import providersRouter from './providers.js';
import { ProviderAllowanceListResponse } from '@circuschief/shared/contracts/providers';

describe('provider removal on production initialization', () => {
  it('leaves only supported providers and preserves foreign key integrity on repeat migrations', () => {
    const directory = mkdtempSync(join(tmpdir(), 'provider-removal-'));
    const manager = new DatabaseManager();
    try {
      for (let pass = 0; pass < 2; pass++) {
        const current = manager.init(join(directory, 'app.db'));
        expect(current.prepare("SELECT id FROM providers WHERE kind = 'google'").all()).toEqual([]);
        expect(current.prepare("SELECT id FROM provider_models WHERE provider_id = 'google-default'").all()).toEqual([]);
        expect(current.prepare('SELECT kind FROM providers').all().map(row => row.kind)).toEqual(expect.arrayContaining(['anthropic', 'openai', 'meta', 'xai']));
        expect(current.pragma('foreign_key_check')).toEqual([]);
        if (pass === 0) {
          current.prepare("INSERT INTO providers (id, name, kind, auth_token) VALUES ('old-google', 'Old Google', 'google', 'fake-secret')").run();
          current.prepare("INSERT INTO provider_models (id, provider_id, model_id, display_name) VALUES ('old-model', 'old-google', 'gemini-old', 'Old')").run();
          current.prepare("INSERT INTO projects (id, name, working_directory) VALUES ('project', 'Project', '/example')").run();
          current.prepare("INSERT INTO project_session_defaults (id, project_id, model, provider_id, created_at, updated_at) VALUES ('defaults', 'project', 'gemini-old', 'old-google', 1, 1)").run();
        } else {
          expect(current.prepare("SELECT provider_id FROM project_session_defaults WHERE id = 'defaults'").get().provider_id).toBeNull();
          expect(current.prepare("SELECT id FROM providers WHERE id = 'openai-default'").get()).toBeDefined();
        }
        manager.close();
      }
    } finally {
      manager.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not rewrite a supported custom model during the historical model migration', () => {
    const directory = mkdtempSync(join(tmpdir(), 'provider-custom-model-'));
    const manager = new DatabaseManager();
    try {
      const db = manager.init(join(directory, 'app.db'));
      db.prepare("INSERT INTO projects (id, name, working_directory) VALUES ('custom-project', 'Project', '/example')").run();
      db.prepare("INSERT INTO sessions (id, project_id, name, model) VALUES ('custom-session', 'custom-project', 'Session', 'gemini-2.5-flash-lite-preview-06-17')").run();
      providerMigrations.find(migration => migration.name === 'providers-update-gemini-flash-lite-model').up(db);
      expect(db.prepare("SELECT model FROM sessions WHERE id = 'custom-session'").get().model).toBe('gemini-2.5-flash-lite-preview-06-17');
    } finally {
      manager.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('returns supported allowances through the real route and snapshot parser', async () => {
    const app = express();
    app.use('/api/providers', providersRouter);
    const response = await request(app).get('/api/providers/allowances').expect(200);
    const result = ProviderAllowanceListResponse.parse(response.body);
    expect(result.snapshots.map(snapshot => snapshot.providerKind)).toEqual(expect.arrayContaining(['anthropic', 'openai']));
    expect(result.snapshots.every(snapshot => snapshot.providerKind !== 'google')).toBe(true);
  });
});
