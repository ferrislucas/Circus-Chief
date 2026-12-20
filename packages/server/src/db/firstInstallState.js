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
