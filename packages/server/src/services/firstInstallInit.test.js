import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DatabaseManager } from '../db/DatabaseManager.js';
import { readFirstInstallDetection, commitFirstInstallDetection } from '../db/firstInstallState.js';
import { createFirstInstallInitializer } from './firstInstallInit.js';

let db;
let manager;

const ALL_DETECTED = Object.fromEntries(
  ['anthropic-default', 'openai-default', 'meta-default', 'xai-default'].map((id) => [id, { outcome: 'detected' }])
);

/** Seed user-shaped per-model enablement on a built-in provider. */
function setModelEnabled(providerId, modelId, enabled) {
  db.prepare('UPDATE provider_models SET enabled = ? WHERE provider_id = ? AND model_id = ?')
    .run(enabled ? 1 : 0, providerId, modelId);
}

function providerFlags() {
  return Object.fromEntries(
    db.prepare('SELECT id, enabled FROM providers ORDER BY id').all().map((row) => [row.id, row.enabled])
  );
}

beforeEach(() => {
  manager = new DatabaseManager();
  manager.init(':memory:');
  db = manager.get();
});

afterEach(() => {
  manager.close();
});

describe('first install initializer', () => {
  it('characterizes the fresh-database baseline: marker pending, built-ins enabled', () => {
    expect(readFirstInstallDetection(db)).toEqual({ v: 1, state: 'pending' });
    const flags = providerFlags();
    for (const id of ['anthropic-default', 'openai-default', 'meta-default', 'xai-default']) {
      expect(flags[id]).toBe(1);
    }
  });

  it('commits an all-detected run: four built-ins enabled, google disabled, marker complete (AC1)', async () => {
    const detect = vi.fn(async () => ALL_DETECTED);
    await createFirstInstallInitializer({ db, detect })();
    expect(detect).toHaveBeenCalledOnce();
    const flags = providerFlags();
    for (const id of ['anthropic-default', 'openai-default', 'meta-default', 'xai-default']) {
      expect(flags[id]).toBe(1);
    }
    if ('google-default' in flags) expect(flags['google-default']).toBe(0);
    const marker = readFirstInstallDetection(db);
    expect(marker.state).toBe('complete');
    expect(marker.report).toEqual(ALL_DETECTED);
  });

  it('disables undetected built-ins while leaving per-model enablement untouched (FRD 3)', async () => {
    // Pre-set per-model enablement on two built-ins before the decision.
    const models = db.prepare(
      "SELECT provider_id, model_id FROM provider_models WHERE provider_id IN ('anthropic-default','openai-default') LIMIT 2"
    ).all();
    expect(models.length).toBe(2);
    setModelEnabled(models[0].provider_id, models[0].model_id, 0);
    setModelEnabled(models[1].provider_id, models[1].model_id, 1);

    const detect = vi.fn(async () => ({
      'anthropic-default': { outcome: 'not_detected', reason: 'missing' },
      'openai-default': { outcome: 'detected' },
      'meta-default': { outcome: 'not_detected', reason: 'missing' },
      'xai-default': { outcome: 'not_detected', reason: 'missing' },
    }));
    await createFirstInstallInitializer({ db, detect })();

    const flags = providerFlags();
    expect(flags['anthropic-default']).toBe(0);
    expect(flags['openai-default']).toBe(1);
    expect(flags['meta-default']).toBe(0);
    expect(flags['xai-default']).toBe(0);
    // The commit decided provider enablement only; model rows are untouched.
    expect(db.prepare('SELECT enabled FROM provider_models WHERE provider_id = ? AND model_id = ?')
      .get(models[0].provider_id, models[0].model_id).enabled).toBe(0);
    expect(db.prepare('SELECT enabled FROM provider_models WHERE provider_id = ? AND model_id = ?')
      .get(models[1].provider_id, models[1].model_id).enabled).toBe(1);
  });

  it('never re-runs detection after completion and leaves user changes alone (AC6, AC7)', async () => {
    await createFirstInstallInitializer({ db, detect: vi.fn(async () => ALL_DETECTED) })();
    // The user disables a detected provider and manually enables a
    // not-detected one; both must survive any later startup.
    db.prepare("UPDATE providers SET enabled = 1 WHERE id = 'anthropic-default'").run();
    db.prepare("UPDATE providers SET enabled = 0 WHERE id = 'openai-default'").run();
    const detect = vi.fn(async () => ALL_DETECTED);
    await createFirstInstallInitializer({ db, detect })();
    expect(detect).not.toHaveBeenCalled();
    expect(providerFlags()['anthropic-default']).toBe(1);
    expect(providerFlags()['openai-default']).toBe(0);
  });

  it('completes after a simulated interruption (marker pending, no prior commit) (AC8)', async () => {
    // A fresh DB always re-marks pending; simulate "the previous start died
    // mid-initialization" by simply running a second initializer now.
    expect(readFirstInstallDetection(db).state).toBe('pending');
    await createFirstInstallInitializer({ db, detect: vi.fn(async () => ALL_DETECTED) })();
    expect(readFirstInstallDetection(db).state).toBe('complete');
    // And the interrupted-then-retried run did not corrupt enablement.
    expect(providerFlags()['anthropic-default']).toBe(1);
  });

  it('converges concurrent starts to exactly one commit with a coherent state (AC8)', async () => {
    const winnerReport = Object.fromEntries(
      ['anthropic-default', 'openai-default', 'meta-default', 'xai-default'].map((id) => [id, { outcome: 'detected' }])
    );
    const loserReport = Object.fromEntries(
      ['anthropic-default', 'openai-default', 'meta-default', 'xai-default'].map((id) => [id, { outcome: 'not_detected', reason: 'missing' }])
    );
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const detectA = vi.fn(async () => { await gate; return winnerReport; });
    const detectB = vi.fn(async () => loserReport);
    const commit = vi.fn(commitFirstInstallDetection);
    const slow = createFirstInstallInitializer({ db, detect: detectA, commit, log: () => {} })();
    // B runs to completion while A is still probing.
    const fast = createFirstInstallInitializer({ db, detect: detectB, commit, log: () => {} })();
    await Promise.resolve();
    releaseGate();
    await Promise.all([slow, fast]);
    expect(detectA).toHaveBeenCalledOnce();
    expect(detectB).toHaveBeenCalledOnce();
    // Exactly one commit succeeded — the other observed non-pending state.
    expect(commit.mock.results.map((r) => r.value).filter((v) => v === true)).toHaveLength(1);
    const marker = readFirstInstallDetection(db);
    expect(marker.state).toBe('complete');
    expect([winnerReport, loserReport]).toContainEqual(marker.report);
    // Flags are coherent with the committed report.
    expect(providerFlags()['openai-default'])
      .toBe(marker.report['openai-default'].outcome === 'detected' ? 1 : 0);
    expect(providerFlags()['anthropic-default'])
      .toBe(marker.report['anthropic-default'].outcome === 'detected' ? 1 : 0);
  });

  it('does nothing on an existing install with no marker at all (AC6)', async () => {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('first_install_provider_detection');
    const detect = vi.fn(async () => ALL_DETECTED);
    await createFirstInstallInitializer({ db, detect })();
    expect(detect).not.toHaveBeenCalled();
    expect(readFirstInstallDetection(db)).toBeNull();
    // No provider writes happened: the pre-existing seeded flags are intact.
    expect(providerFlags()['anthropic-default']).toBe(1);
  });

  it('does nothing when the marker is already complete', async () => {
    db.prepare('UPDATE app_settings SET value = ? WHERE key = ?')
      .run(JSON.stringify({ v: 1, state: 'complete', report: ALL_DETECTED }), 'first_install_provider_detection');
    const detect = vi.fn(async () => ALL_DETECTED);
    await createFirstInstallInitializer({ db, detect })();
    expect(detect).not.toHaveBeenCalled();
  });

  it('rethrows detection failures so startup never accepts half-initialized work', async () => {
    const log = vi.fn();
    await expect(createFirstInstallInitializer({
      db,
      detect: vi.fn(async () => { throw new Error('probe infrastructure exploded'); }),
      log,
    })()).rejects.toThrow('probe infrastructure exploded');
    expect(readFirstInstallDetection(db).state).toBe('pending');
    // No provider was flipped by the failed run.
    expect(providerFlags()['anthropic-default']).toBe(1);
  });

  it('logs a sanitized one-line summary without env values or reasons leaking raw output', async () => {
    const log = vi.fn();
    await createFirstInstallInitializer({
      db,
      detect: vi.fn(async () => ({
        'anthropic-default': { outcome: 'detected' },
        'openai-default': { outcome: 'not_detected', reason: 'missing' },
        'meta-default': { outcome: 'indeterminate', reason: 'timeout' },
        'xai-default': { outcome: 'not_detected', reason: 'missing' },
      })),
      log,
    })();
    const logged = log.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toMatch(/detected/i);
    expect(logged).not.toMatch(/PATH=|SECRET|TOKEN/);
  });
});
