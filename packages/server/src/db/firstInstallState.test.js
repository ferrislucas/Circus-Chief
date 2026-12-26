import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { markFirstInstallPending, readFirstInstallDetection, commitFirstInstallDetection } from './firstInstallState.js';

describe('first install state', () => {
  it('commits decisions atomically only while pending and preserves later user changes', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER); CREATE TABLE providers (id TEXT PRIMARY KEY, enabled INTEGER)');
    const ids = ['anthropic-default', 'openai-default', 'meta-default', 'xai-default', 'google-default'];
    for (const id of ids) db.prepare('INSERT INTO providers VALUES (?, 1)').run(id);
    markFirstInstallPending(db);
    const report = {
      'anthropic-default': { outcome: 'not_detected', reason: 'missing' },
      'openai-default': { outcome: 'detected' },
      'meta-default': { outcome: 'indeterminate', reason: 'timeout' },
      'xai-default': { outcome: 'not_detected', reason: 'missing' },
    };
    expect(commitFirstInstallDetection(db, report)).toBe(true);
    expect(db.prepare('SELECT id, enabled FROM providers ORDER BY id').all()).toEqual(ids.sort().map((id) => ({ id, enabled: id === 'openai-default' ? 1 : 0 })));
    expect(readFirstInstallDetection(db)).toEqual({ v: 1, state: 'complete', report });
    db.prepare('UPDATE providers SET enabled = 1 WHERE id = ?').run('anthropic-default');
    expect(commitFirstInstallDetection(db, report)).toBe(false);
    expect(db.prepare('SELECT enabled FROM providers WHERE id = ?').get('anthropic-default').enabled).toBe(1);
    db.close();
  });
  it('rolls back every decision when a required provider is missing', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER); CREATE TABLE providers (id TEXT PRIMARY KEY, enabled INTEGER); CREATE TABLE provider_models (id INTEGER PRIMARY KEY, provider_id TEXT, model_id TEXT, enabled INTEGER DEFAULT 1)');
    db.prepare('INSERT INTO providers VALUES (?, 1)').run('anthropic-default');
    db.prepare('INSERT INTO provider_models (provider_id, model_id, enabled) VALUES (?, ?, 0)').run('anthropic-default', 'claude-test-model');
    markFirstInstallPending(db);
    const report = Object.fromEntries(['anthropic-default', 'openai-default', 'meta-default', 'xai-default'].map((id) => [id, { outcome: 'not_detected', reason: 'missing' }]));
    expect(() => commitFirstInstallDetection(db, report)).toThrow('Missing built-in provider');
    expect(db.prepare('SELECT enabled FROM providers').get().enabled).toBe(1);
    expect(readFirstInstallDetection(db).state).toBe('pending');
    // The commit decides provider enablement only — per-model enablement must
    // never be modified by the commit (FRD 3), even on rollback.
    expect(db.prepare('SELECT enabled FROM provider_models WHERE model_id = ?').get('claude-test-model').enabled).toBe(0);
    db.close();
  });
  it('leaves provider_models enablement untouched on a successful commit (FRD 3)', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER); CREATE TABLE providers (id TEXT PRIMARY KEY, enabled INTEGER); CREATE TABLE provider_models (id INTEGER PRIMARY KEY, provider_id TEXT, model_id TEXT, enabled INTEGER DEFAULT 1)');
    const ids = ['anthropic-default', 'openai-default', 'meta-default', 'xai-default'];
    for (const id of ids) db.prepare('INSERT INTO providers VALUES (?, 1)').run(id);
    db.prepare('INSERT INTO provider_models (provider_id, model_id, enabled) VALUES (?, ?, 0)').run('anthropic-default', 'claude-disabled-model');
    db.prepare('INSERT INTO provider_models (provider_id, model_id, enabled) VALUES (?, ?, 1)').run('openai-default', 'gpt-enabled-model');
    markFirstInstallPending(db);
    const report = {
      'anthropic-default': { outcome: 'detected' },
      'openai-default': { outcome: 'detected' },
      'meta-default': { outcome: 'not_detected', reason: 'missing' },
      'xai-default': { outcome: 'not_detected', reason: 'missing' },
    };
    expect(commitFirstInstallDetection(db, report)).toBe(true);
    expect(db.prepare('SELECT enabled FROM provider_models WHERE model_id = ?').get('claude-disabled-model').enabled).toBe(0);
    expect(db.prepare('SELECT enabled FROM provider_models WHERE model_id = ?').get('gpt-enabled-model').enabled).toBe(1);
    db.close();
  });
  it('inserts pending without overwriting an existing decision', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)');
    expect(readFirstInstallDetection(db)).toBeNull();
    markFirstInstallPending(db);
    expect(readFirstInstallDetection(db)).toEqual({ v: 1, state: 'pending' });
    db.prepare('UPDATE app_settings SET value = ?').run('{"v":1,"state":"complete"}');
    markFirstInstallPending(db);
    expect(readFirstInstallDetection(db).state).toBe('complete');
    db.prepare('UPDATE app_settings SET value = ?').run('{');
    expect(readFirstInstallDetection(db)).toEqual({ state: 'unknown' });
    db.close();
  });
});
