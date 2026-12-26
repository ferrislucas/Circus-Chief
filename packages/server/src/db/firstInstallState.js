export const FIRST_INSTALL_DETECTION_KEY = 'first_install_provider_detection';

export function readFirstInstallDetection(db) {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(FIRST_INSTALL_DETECTION_KEY);
  if (!row) return null;
  try {
    const value = JSON.parse(row.value);
    return value?.v === 1 && ['pending', 'complete'].includes(value.state) ? value : { state: 'unknown' };
  } catch {
    return { state: 'unknown' };
  }
}

export function markFirstInstallPending(db) {
  db.prepare('INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run(FIRST_INSTALL_DETECTION_KEY, JSON.stringify({ v: 1, state: 'pending' }), Date.now());
}

export const DETECTED_PROVIDER_IDS = ['anthropic-default', 'openai-default', 'meta-default', 'xai-default'];
const REASONS = new Set(['missing', 'not_executable', 'failed', 'timeout']);

/** Commit the initial decisions once, with a write lock acquired before rechecking state. */
export function commitFirstInstallDetection(db, results) {
  const report = Object.fromEntries(DETECTED_PROVIDER_IDS.map((id) => {
    const result = results[id];
    if (!result || !['detected', 'not_detected', 'indeterminate'].includes(result.outcome)
        || (result.outcome !== 'detected' && !REASONS.has(result.reason))) {
      throw new Error(`Invalid detection result for ${id}`);
    }
    return [id, result.outcome === 'detected' ? { outcome: 'detected' } : { outcome: result.outcome, reason: result.reason }];
  }));
  return db.transaction(() => {
    if (readFirstInstallDetection(db)?.state !== 'pending') return false;
    const update = db.prepare('UPDATE providers SET enabled = ? WHERE id = ?');
    for (const id of DETECTED_PROVIDER_IDS) {
      if (update.run(report[id].outcome === 'detected' ? 1 : 0, id).changes !== 1) throw new Error(`Missing built-in provider ${id}`);
    }
    // Some installations predate removal of the Google built-in; fresh
    // databases no longer seed it. Disable it when the record exists.
    update.run(0, 'google-default');
    db.prepare('UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ?')
      .run(JSON.stringify({ v: 1, state: 'complete', report }), Date.now(), FIRST_INSTALL_DETECTION_KEY);
    return true;
  }).immediate();
}
