import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { markFirstInstallPending, readFirstInstallDetection } from './firstInstallState.js';

describe('first install state', () => {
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
