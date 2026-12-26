// A snapshot can arrive after live events have moved or updated a log. Compare
// against the state at request start so only changes made during the request
// take precedence over the server snapshot.
function indexLogs(groups) {
  const entries = new Map();
  for (const [bucket, logs] of Object.entries(groups || {})) {
    for (const log of logs) entries.set(log.id, { bucket, log });
  }
  return entries;
}

export function reconcileWorkLogs(snapshot, before, current) {
  const previous = indexLogs(before);
  const result = indexLogs(snapshot);
  for (const [id, entry] of indexLogs(current)) {
    const old = previous.get(id);
    if (!old || old.bucket !== entry.bucket || old.log !== entry.log || !result.has(id)) result.set(id, entry);
  }
  const grouped = Object.fromEntries(Object.keys(snapshot || {}).map(key => [key, []]));
  for (const { bucket, log } of result.values()) (grouped[bucket] ||= []).push(log);
  return grouped;
}
