import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { clampRemainingPercent, finiteNumber, percentage } from '../../services/allowanceNumbers.js';
import { normalizeEpochMs } from '../../services/allowanceTime.js';
import { getStreamStaleAfterMs } from '../../config/providerAllowances.js';

const execFileAsync = promisify(execFile);

const BILLING_METHOD = '_x.ai/billing';
const BILLING_METHOD_PLAIN = 'x.ai/billing';
const METHOD_NOT_FOUND = -32601;
const BILLING_TIMEOUT_MS = 3000;
const USAGE_TIMEOUT_MS = 8000;
const USAGE_STDOUT_LIMIT = 64 * 1024;
const USAGE_ARGS = ['--no-auto-update', 'usage', '--json'];

/**
 * Ask the already-authenticated Grok child for billing, then fall back to
 * `grok usage --json` when that payload does not map.
 * Unknown methods, timeouts, and unrecognized payloads are ignored.
 * This does not read `~/.grok/auth.json`, does not send an API key, and
 * does not spend a prompt.
 *
 * @param {Object} client
 * @param {Object} [opts]
 * @param {Function|null} [opts.usageProbe] - Injectable `grok usage --json`
 *   reader. Omit to spawn the CLI. Pass a non-function to disable it.
 */
export async function observeGrokBilling(client, {
  observer,
  providerId,
  clock = Date,
  timeoutMs = BILLING_TIMEOUT_MS,
  staleAfterMs = getStreamStaleAfterMs(),
  usageProbe,
  usageTimeoutMs = USAGE_TIMEOUT_MS,
} = {}) {
  if (typeof observer !== 'function' || !providerId || client?.closed || !client?.child?.stdin) return;
  const mapOpts = { observedAt: clock.now(), staleAfterMs };
  const candidate = await billingCandidate(client, timeoutMs, mapOpts)
    ?? await usageCandidate(client, { usageProbe, usageTimeoutMs, mapOpts });
  if (!candidate) return;
  try {
    observer({ ...candidate, providerId });
  } catch {
    /* allowance telemetry must not fail the turn */
  }
}

async function billingCandidate(client, timeoutMs, mapOpts) {
  try {
    return mapGrokBilling(await readBilling(client, timeoutMs), mapOpts);
  } catch {
    return null;
  }
}

async function readBilling(client, timeoutMs) {
  try {
    return await client.request(BILLING_METHOD, {}, timeoutMs);
  } catch (error) {
    if (error?.code !== METHOD_NOT_FOUND) throw error;
  }
  return client.request(BILLING_METHOD_PLAIN, {}, timeoutMs);
}

async function usageCandidate(client, { usageProbe, usageTimeoutMs, mapOpts }) {
  const probe = usageProbe === undefined ? readGrokUsage : usageProbe;
  if (typeof probe !== 'function') return null;
  try {
    const payload = await probe({
      command: client?.command || 'grok',
      cwd: client?.cwd,
      env: client?.env,
      timeoutMs: usageTimeoutMs,
    });
    return mapGrokUsage(payload, mapOpts);
  } catch {
    return null;
  }
}

/**
 * Read `grok usage --json`. Non-zero exits, timeouts, and unparseable
 * stdout return null. Stdout is not logged.
 *
 * @param {Object} [opts]
 * @returns {Promise<Object|null>}
 */
export async function readGrokUsage({
  command = 'grok',
  cwd,
  env,
  timeoutMs = USAGE_TIMEOUT_MS,
  execFileImpl = execFileAsync,
} = {}) {
  const options = {
    timeout: timeoutMs,
    maxBuffer: USAGE_STDOUT_LIMIT,
    encoding: 'utf8',
    windowsHide: true,
  };
  if (cwd) options.cwd = cwd;
  if (env) options.env = env;
  try {
    const { stdout } = await execFileImpl(command, USAGE_ARGS, options);
    return parseUsageStdout(stdout);
  } catch {
    return null;
  }
}

/**
 * Map a published `_x.ai/billing` payload into an allowance candidate.
 * Any other shape returns null so the indicator stays unknown.
 *
 * Percent is preferred over credit amounts when both are present. Proto3
 * omits `creditUsagePercent` at 0%; an active period with that key absent
 * is 0% used. An explicit null percent is not treated as zero.
 *
 * @param {Object} payload
 * @param {{ observedAt?: number, staleAfterMs?: number }} [opts]
 * @returns {Object|null}
 */
export function mapGrokBilling(payload, opts) {
  const allowance = allowanceFromPercent(payload)
    || allowanceFromProductUsage(payload)
    || allowanceFromAmounts(payload)
    || allowanceFromOmittedPercent(payload);
  return allowance ? candidateFrom(allowance, opts) : null;
}

/**
 * Map a `grok usage --json` document. `usedPercent` is consumption;
 * remaining is the complement. Any other status or shape returns null.
 *
 * @param {Object} payload
 * @param {{ observedAt?: number, staleAfterMs?: number }} [opts]
 * @returns {Object|null}
 */
export function mapGrokUsage(payload, opts) {
  if (!isRecord(payload)) return null;
  if (payload.status != null && payload.status !== 'ok') return null;
  const used = finiteNumber(payload.usedPercent);
  if (used === null) return null;
  const allowance = percentAllowance(used, null);
  if (!allowance) return null;
  allowance.resetsAt = epochFromString(payload.resetsAt);
  return candidateFrom(allowance, opts);
}

function candidateFrom(allowance, { observedAt = Date.now(), staleAfterMs } = {}) {
  return {
    providerKind: 'xai',
    source: 'provider',
    updatedAt: observedAt,
    staleAfterMs,
    status: null,
    allowances: [allowance],
  };
}

function allowanceFromAmounts(payload) {
  const usage = payload?.usage;
  const config = payload?.config;
  const used = numberVal(config?.used)
    ?? numberVal(usage?.includedUsed)
    ?? numberVal(usage?.totalUsed);
  const limit = numberVal(config?.monthlyLimit) ?? numberVal(payload?.monthlyLimit);
  if (used === null || limit === null || limit <= 0 || used < 0) return null;
  const remaining = Math.max(0, limit - used);
  return {
    key: 'included',
    label: 'Included usage',
    remaining,
    limit,
    remainingPercent: percentage(remaining, limit),
    unit: 'credits',
    resetsAt: periodEnd(payload),
  };
}

function allowanceFromPercent(payload) {
  const raw = finiteNumber(payload?.config?.creditUsagePercent ?? payload?.creditUsagePercent);
  if (raw === null) return null;
  return percentAllowance(raw, payload);
}

function allowanceFromProductUsage(payload) {
  const chosen = chooseProductRow(payload?.config?.productUsage ?? payload?.productUsage);
  const raw = finiteNumber(chosen?.usagePercent);
  if (raw === null) return null;
  return percentAllowance(raw, payload);
}

function chooseProductRow(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const exact = rows.filter((row) => row?.product === 'PRODUCT_GROK_BUILD');
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const named = rows.filter((row) => isGrokBuildProduct(row?.product));
  if (named.length === 1) return named[0];
  if (named.length === 0 && rows.length === 1) return rows[0];
  return null;
}

function allowanceFromOmittedPercent(payload) {
  const config = payload?.config;
  if (!isRecord(config)) return null;
  if (Object.prototype.hasOwnProperty.call(config, 'creditUsagePercent')) return null;
  // A present-but-unusable usage signal is not proto3's omitted zero.
  if (hasCompetingUsageSignal(payload)) return null;
  if (!hasActivePeriod(config)) return null;
  return percentAllowance(0, payload);
}

function hasCompetingUsageSignal(payload) {
  const config = payload.config;
  const productRows = Array.isArray(config.productUsage) ? config.productUsage : payload.productUsage;
  if (Array.isArray(productRows) && productRows.length > 0) return true;
  if (config.used != null || config.monthlyLimit != null) return true;
  return payload.monthlyLimit != null || payload.usage != null;
}

function hasActivePeriod(config) {
  if (isRecord(config.currentPeriod)) return true;
  return typeof config.billingPeriodStart === 'string' || typeof config.billingPeriodEnd === 'string';
}

function isGrokBuildProduct(name) {
  if (name === 'PRODUCT_GROK_BUILD') return true;
  if (typeof name !== 'string') return false;
  const normalized = name.toLowerCase();
  return normalized.includes('grok') && normalized.includes('build');
}

function percentAllowance(usedPercent, payload) {
  const remainingPercent = clampRemainingPercent(100 - usedPercent);
  if (remainingPercent === null) return null;
  return {
    key: 'included',
    label: 'Included usage',
    remaining: null,
    limit: null,
    remainingPercent,
    unit: 'other',
    resetsAt: payload ? periodEnd(payload) : null,
  };
}

function numberVal(node) {
  if (typeof node === 'number') return finiteNumber(node);
  return finiteNumber(node?.val);
}

function periodEnd(payload) {
  const raw = payload?.config?.currentPeriod?.end
    ?? payload?.config?.billingPeriodEnd
    ?? payload?.billingCycle?.billingPeriodEnd;
  if (typeof raw === 'number') return normalizeEpochMs(raw);
  return epochFromString(raw);
}

function epochFromString(raw) {
  if (typeof raw !== 'string') return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function parseUsageStdout(stdout) {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  return tryJsonObject(trimmed) ?? lastJsonObject(trimmed);
}

function lastJsonObject(text) {
  const slices = topLevelObjects(text);
  for (let i = slices.length - 1; i >= 0; i -= 1) {
    const parsed = tryJsonObject(slices[i]);
    if (parsed) return parsed;
  }
  return null;
}

function topLevelObjects(text) {
  const bag = { slices: [], text };
  let state = { start: -1, depth: 0, inString: false, escape: false };
  for (let i = 0; i < text.length; i += 1) state = scanJsonChar(text[i], i, state, bag);
  return bag.slices;
}

function scanJsonChar(char, index, state, bag) {
  if (state.inString) return consumeStringChar(char, state);
  if (char === '"') return { ...state, inString: true };
  if (char === '{') return openObject(state, index);
  if (char === '}') return closeObject(state, index, bag);
  return state;
}

function consumeStringChar(char, state) {
  if (state.escape) return { ...state, escape: false };
  if (char === '\\') return { ...state, escape: true };
  if (char === '"') return { ...state, inString: false };
  return state;
}

function openObject(state, index) {
  return { ...state, start: state.depth === 0 ? index : state.start, depth: state.depth + 1 };
}

function closeObject(state, index, bag) {
  if (state.depth === 0) return state;
  const depth = state.depth - 1;
  if (depth === 0 && state.start >= 0) bag.slices.push(bag.text.slice(state.start, index + 1));
  return { ...state, depth };
}

function tryJsonObject(text) {
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
