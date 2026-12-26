import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mapCodexRateLimits } from '../agents/adapters/codexRolloutAllowanceExtractor.js';

/**
 * Tails the active Codex CLI rollout file (`~/.codex/sessions/<y>/<m>/<d>/
 * rollout-*.jsonl`) for `token_count` events carrying ChatGPT-plan rate
 * limits, and feeds them to the provider allowance observer.
 *
 * All filesystem work uses the async fs APIs so the 1s-per-session polling
 * never blocks the event loop. Only `type === 'token_count'` events are
 * decoded; conversation content in the file is never read into memory beyond
 * line scanning and never logged (FR-8). All failures are contained: a broken
 * watcher can only leave its provider's allowance unknown or stale (FR-7).
 */

const LOG_SOURCE = 'codex-rollout';
const DEFAULT_POLL_INTERVAL_MS = 1_000;
// The CLI creates the rollout file shortly after spawn; stop trying after
// this window so a mis-detected session cannot leave timers behind.
const DEFAULT_FILE_GRACE_MS = 30_000;
const READ_CHUNK_BYTES = 64 * 1024;
const INITIAL_TAIL_BYTES = 256 * 1024;
// Polling by byte offset is more robust than fs.watch across platforms and
// survives appends of partial (in-flight) JSONL lines.

export async function findActiveRolloutFile({ sessionsRoot, startedAfterMs } = {}) {
  // The CLI files a session under the day it started, so the search root is
  // derived from the session start, not the current wall clock (a watcher
  // spanning midnight must still find the file it was born to tail).
  const dayRoot = path.join(sessionsRoot, ...rolloutDateParts(startedAfterMs));
  if (!await isDirectory(dayRoot)) return null;

  let newest = { file: null, mtimeMs: startedAfterMs };
  newest = await scanDirectoryForNewestRollout(dayRoot, newest);
  return newest.file;
}

async function findPinnedRolloutFile({ sessionsRoot, startedAfterMs, sessionId } = {}) {
  let match = null;
  for (const dayRoot of rolloutDayRoots(sessionsRoot, startedAfterMs)) {
    match ??= await findSessionRolloutFile(dayRoot, sessionId);
  }
  // A resumed thread can live in a day folder far from the session start
  // (the original rollout was created days earlier); fall back to a full
  // search of the sessions tree before giving up on the fallback allowance.
  match ??= await findSessionRolloutFile(sessionsRoot, sessionId);
  return match;
}

async function findSessionRolloutFile(directory, sessionId) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await findSessionRolloutFile(full, sessionId);
      if (nested) return nested;
      continue;
    }
    if (entry.isFile() && isSessionRolloutFileName(entry.name, sessionId)) return full;
  }
  return null;
}

// Keep the UUID-to-filename contract isolated: a watcher may start near
// midnight, so pin lookup checks the start day and its immediate neighbours.
function isSessionRolloutFileName(fileName, sessionId) {
  return fileName.endsWith(`-${sessionId}.jsonl`);
}

async function scanDirectoryForNewestRollout(directory, current) {
  let entries;
  let newest = current;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = await scanDirectoryForNewestRollout(full, newest);
      continue;
    }
    newest = await considerRolloutFile(full, entry, newest);
  }
  return newest;
}

async function considerRolloutFile(full, entry, current) {
  if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) return current;
  let stat;
  try {
    stat = await fs.stat(full);
  } catch {
    return current;
  }
  if (stat.mtimeMs <= current.mtimeMs) return current;
  return { file: full, mtimeMs: stat.mtimeMs };
}

export class CodexRolloutWatcher {
  /**
   * @param {Object} options
   * @param {string} options.providerId - Provider the observations belong to.
   * @param {Function} options.allowanceObserver - Bound observe() consumer.
   * @param {Object} [options.env] - Spawn env of the Codex CLI (honors CODEX_HOME).
   * @param {number} [options.startedAfterMs] - Wall clock at session start.
   * @param {Object} [options.clock] - Clock DI ({ now }).
   * @param {number} [options.pollIntervalMs]
   * @param {number} [options.fileGraceMs]
   * @param {string} [options.sessionsRoot] - Sessions-root DI for tests
   *   (defaults to resolveCodexSessionsRoot(env)).
   * @param {Function} [options.streamStaleMsProvider] - Freshness window provider.
   */
  constructor({
    providerId,
    allowanceObserver,
    env = null,
    startedAfterMs = Date.now(),
    clock = Date,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    fileGraceMs = DEFAULT_FILE_GRACE_MS,
    sessionsRoot = null,
    streamStaleMsProvider = null,
  }) {
    this.providerId = providerId;
    this.allowanceObserver = allowanceObserver;
    this.startedAfterMs = startedAfterMs;
    this.clock = clock;
    this.pollIntervalMs = pollIntervalMs;
    this.fileGraceMs = fileGraceMs;
    this.streamStaleMsProvider = streamStaleMsProvider;
    this.rolloutFile = null;
    this.sessionId = null;
    this.offset = 0;
    this.hasReadFile = false;
    this.partialLine = '';
    this.timer = null;
    this.stopped = false;
    this.pollInFlight = false;
    this.sessionsRoot = sessionsRoot ?? resolveCodexSessionsRoot(env);
    // Pre-pin observations are provisional: until pin() binds this watcher
    // to its own CLI session, the newest-file heuristic may be tailing
    // another session's rollout. Held candidates are never emitted; pin()
    // discards them and the pinned file is re-read authoritatively.
    this.provisionalCandidate = null;
    this.provisionalHeld = 0;
  }

  start() {
    if (this.stopped) return;
    // Fire-and-forget: the poll loop re-runs locate until the file appears,
    // and locate's failure paths are contained, so a rejection here would
    // only ever be a bug we do not want crashing the session.
    this.locate().catch(() => {});
    this.timer = setInterval(() => this.poll(), this.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  pin(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.rolloutFile = null;
    this.resetCursor();
    // Discard, never flush: the held candidates came from the heuristic
    // file (possibly another session's), and the pinned file is re-read
    // from the start below, so flushing would misattribute foreign limits
    // to this provider while adding nothing authoritative.
    const discarded = this.provisionalHeld;
    this.provisionalCandidate = null;
    this.provisionalHeld = 0;
    logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'pinned', provisionalDiscarded: discarded });
  }

  async locate() {
    if (this.rolloutFile) return;
    const sessionsRoot = this.sessionsRoot;
    this.rolloutFile = this.sessionId
      ? await findPinnedRolloutFile({ sessionsRoot, startedAfterMs: this.startedAfterMs, sessionId: this.sessionId })
      // Until the CLI emits a session_id, retain the legacy newest-file heuristic.
      : await findActiveRolloutFile({ sessionsRoot, startedAfterMs: this.startedAfterMs });
    if (!this.rolloutFile && this.clock.now() - this.startedAfterMs > this.fileGraceMs) {
      // No rollout file appeared within the grace window; give up quietly.
      this.stopped = true;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'no-rollout-file' });
    }
  }

  async poll() {
    // Async I/O means a slow poll can still be in flight when the next tick
    // fires; skipping the overlap keeps every byte range consumed exactly once.
    if (this.stopped || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      if (!this.rolloutFile) {
        await this.locate();
        return;
      }
      await this.readNewBytes();
    } catch (error) {
      logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'read-error' });
      if (error?.code === 'ENOENT') {
        this.rolloutFile = null;
        this.resetCursor();
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  async readNewBytes() {
    const { size } = await fs.stat(this.rolloutFile);
    if (size < this.offset) {
      // The file shrank below our cursor: it was truncated or replaced, so
      // restart the scan from the beginning.
      this.resetCursor();
    }
    if (size === this.offset) return;
    // Existing rollout files can be very large before we discover them. Tail
    // only a bounded window on first discovery, then consume all later data.
    if (!this.hasReadFile && this.offset === 0 && size > INITIAL_TAIL_BYTES) {
      this.offset = size - INITIAL_TAIL_BYTES;
      this.partialLine = null; // discard the line started before the tail
    }
    const handle = await fs.open(this.rolloutFile, 'r');
    try {
      const endOffset = size;
      while (this.offset < endOffset) {
        const length = Math.min(READ_CHUNK_BYTES, endOffset - this.offset);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
        if (!bytesRead) break;
        this.offset += bytesRead;
        this.consume(buffer.subarray(0, bytesRead).toString('utf8'));
      }
    } finally {
      await handle.close();
    }
    this.hasReadFile = true;
  }

  consume(bytes) {
    let remainingBytes = bytes;
    if (this.partialLine === null) {
      const firstNewline = remainingBytes.indexOf('\n');
      if (firstNewline === -1) return;
      this.partialLine = '';
      remainingBytes = remainingBytes.slice(firstNewline + 1);
    }
    this.partialLine += remainingBytes;
    const lines = this.partialLine.split('\n');
    // The final chunk may be an in-flight JSONL line; only complete lines are
    // decoded, and the remainder stays buffered for the next poll.
    this.partialLine = lines.pop() ?? '';
    for (const line of lines) this.handleLine(line);
  }

  resetCursor() {
    this.offset = 0;
    this.partialLine = '';
    this.hasReadFile = false;
  }

  handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    // Rollout files wrap CLI events in an envelope
    // ({ timestamp, type: 'event_msg', payload: { type: 'token_count', … } });
    // a bare token_count line is accepted defensively.
    const event = isPlainObject(parsed?.payload) ? parsed.payload : parsed;
    if (event?.type !== 'token_count') return;
    const candidate = mapCodexRateLimits(event.rate_limits, {
      observedAt: this.clock.now(),
      ...(this.streamStaleMsProvider ? { streamStaleMs: this.streamStaleMsProvider() } : {}),
    });
    if (!candidate) {
      logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'no-data' });
      return;
    }
    if (!this.sessionId) {
      // Provisional: the newest-file discovery fallback may be tailing a
      // different session's rollout on a busy host. Hold the latest
      // candidate back rather than attributing foreign limits to this
      // provider; pin() discards it once the own session file is known.
      this.provisionalCandidate = candidate;
      this.provisionalHeld += 1;
      logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'pre-pin-held' });
      return;
    }
    try {
      this.allowanceObserver({ ...candidate, providerId: this.providerId });
    } catch {
      // A broken observer is a telemetry failure, not a read failure: label
      // it distinctly and keep polling (FR-7), same containment pattern as
      // codexAppServerMeter.readRateLimits and zaiQuotaPoller.pollProvider.
      logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'observer-error' });
      return;
    }
    logOutcome({ providerId: this.providerId, source: LOG_SOURCE, outcome: 'ok' });
  }
}

/**
 * Create a watcher for a Codex CLI execution, or null when the session does
 * not qualify: the observer is bound only when the master gate is on, and
 * ChatGPT-plan sessions are exactly those whose spawn env carries no API key.
 */
export function createCodexRolloutWatcher({
  providerId, allowanceObserver, env = null, clock = null, streamStaleMsProvider = null,
} = {}) {
  if (!providerId || typeof allowanceObserver !== 'function') return null;
  if (env?.OPENAI_API_KEY) return null;
  return new CodexRolloutWatcher({
    providerId,
    allowanceObserver,
    env,
    ...(clock ? { clock } : {}),
    streamStaleMsProvider: streamStaleMsProvider ?? undefined,
  });
}

/**
 * The Codex CLI stores session rollouts under `$CODEX_HOME/sessions`, where
 * `CODEX_HOME` replaces the default `~/.codex` wholesale — `.codex` is part
 * of the *default*, never a suffix appended to an explicit home (so
 * CODEX_HOME=/data/codex means /data/codex/sessions, never
 * /data/codex/.codex/sessions). Centralized here so future Codex state
 * readers cannot reproduce the ambiguity.
 */
export function resolveCodexSessionsRoot(env) {
  const codeHome = env?.CODEX_HOME;
  if (typeof codeHome === 'string' && codeHome.trim().length > 0) {
    return path.join(codeHome, 'sessions'); // path.join normalizes separators
  }
  return path.join(os.homedir(), '.codex', 'sessions');
}

function rolloutDateParts(nowMs) {
  const date = new Date(nowMs);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return [String(date.getFullYear()), month, day];
}

function rolloutDayRoots(sessionsRoot, startedAfterMs) {
  const start = new Date(startedAfterMs);
  return [-1, 0, 1].map((offset) => {
    const date = new Date(start);
    date.setDate(date.getDate() + offset);
    return path.join(sessionsRoot, ...rolloutDateParts(date.getTime()));
  });
}

async function isDirectory(candidate) {
  try {
    return (await fs.stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Structured, credential-free diagnostics (plan §9.4).
function logOutcome(entry) {
  console.log('[CodexRolloutWatcher]', JSON.stringify(entry));
}
