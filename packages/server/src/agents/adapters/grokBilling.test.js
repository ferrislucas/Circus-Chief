import { describe, expect, it, vi } from 'vitest';
import { mapGrokBilling, mapGrokUsage, observeGrokBilling, readGrokUsage } from './grokBilling.js';

const PERIOD_END = '2026-06-01T00:00:00.000Z';
const USAGE_RESET = '2026-12-06T14:10:02Z';

function usageDocument(overrides = {}) {
  return {
    status: 'ok',
    plan: 'Premium',
    period: 'weekly',
    usedPercent: 26.11,
    resetsAt: USAGE_RESET,
    payAsYouGo: { mode: 'unlimited', usedCents: 0 },
    partialFailure: null,
    ...overrides,
  };
}

function clientWith(request) {
  return {
    child: { stdin: {} },
    command: 'grok',
    cwd: '/work/tree',
    env: { PATH: '/usr/bin' },
    request,
  };
}

describe('grok billing allowance', () => {
  it('maps a credit-usage percent without inventing a credit balance', () => {
    const candidate = mapGrokBilling({
      config: { creditUsagePercent: 20, currentPeriod: { end: PERIOD_END } },
    }, { observedAt: 5, staleAfterMs: 10 });
    expect(candidate).toMatchObject({
      providerKind: 'xai',
      source: 'provider',
      updatedAt: 5,
      allowances: [{
        remaining: null,
        limit: null,
        remainingPercent: 80,
        unit: 'other',
        resetsAt: Date.parse(PERIOD_END),
      }],
    });
  });

  it('prefers a credit-usage percent over nested credit amounts', () => {
    const candidate = mapGrokBilling({
      config: {
        creditUsagePercent: 20,
        used: { val: 25 },
        monthlyLimit: { val: 100 },
      },
    });
    expect(candidate.allowances[0]).toMatchObject({
      remaining: null,
      limit: null,
      remainingPercent: 80,
      unit: 'other',
    });
  });

  it('maps included credits against the monthly limit', () => {
    const candidate = mapGrokBilling({
      monthlyLimit: { val: 100 },
      usage: { includedUsed: { val: 25 }, totalUsed: { val: 25 } },
      billingCycle: { billingPeriodEnd: PERIOD_END },
    });
    expect(candidate.allowances[0]).toMatchObject({
      remaining: 75,
      limit: 100,
      remainingPercent: 75,
      unit: 'credits',
    });
  });

  it('maps credits nested under config', () => {
    const candidate = mapGrokBilling({
      config: {
        used: { val: 25 },
        monthlyLimit: { val: 100 },
        billingPeriodEnd: PERIOD_END,
      },
    });
    expect(candidate.allowances[0]).toMatchObject({
      remaining: 75,
      limit: 100,
      remainingPercent: 75,
      unit: 'credits',
      resetsAt: Date.parse(PERIOD_END),
    });
  });

  it('maps the Grok Build product row and ignores the others', () => {
    const candidate = mapGrokBilling({
      config: {
        productUsage: [
          { product: 'PRODUCT_OTHER', usagePercent: 10 },
          { product: 'PRODUCT_GROK_BUILD', usagePercent: 40 },
        ],
      },
    });
    expect(candidate.allowances[0]).toMatchObject({ remainingPercent: 60, unit: 'other' });
  });

  it('uses a lone product row when none is named Grok Build', () => {
    const candidate = mapGrokBilling({
      config: { productUsage: [{ product: 'PRODUCT_API', usagePercent: 15 }] },
    });
    expect(candidate.allowances[0].remainingPercent).toBe(85);
  });

  it('does not sum multiple unmatched product rows', () => {
    expect(mapGrokBilling({
      config: {
        productUsage: [
          { product: 'PRODUCT_A', usagePercent: 10 },
          { product: 'PRODUCT_B', usagePercent: 20 },
        ],
      },
    })).toBeNull();
  });

  it('treats a proto3-omitted credit usage percent on an active period as unused', () => {
    const candidate = mapGrokBilling({
      config: { currentPeriod: { end: '2026-06-08T00:00:00.000Z', type: 'USAGE_PERIOD_TYPE_WEEKLY' } },
    });
    expect(candidate.allowances[0]).toMatchObject({
      remaining: null,
      limit: null,
      remainingPercent: 100,
      unit: 'other',
      resetsAt: Date.parse('2026-06-08T00:00:00.000Z'),
    });
  });

  it('does not treat an explicit null credit usage percent as zero', () => {
    expect(mapGrokBilling({
      config: { creditUsagePercent: null, currentPeriod: { end: PERIOD_END } },
    })).toBeNull();
  });

  it('rejects an unrecognized payload', () => {
    expect(mapGrokBilling({ hello: 'nope' })).toBeNull();
    expect(mapGrokBilling(null)).toBeNull();
  });

  it('maps a grok usage --json document into remaining percent', () => {
    const candidate = mapGrokUsage(usageDocument(), { observedAt: 5, staleAfterMs: 10 });
    expect(candidate).toMatchObject({
      providerKind: 'xai',
      source: 'provider',
      updatedAt: 5,
      staleAfterMs: 10,
      allowances: [{
        remaining: null,
        limit: null,
        remainingPercent: 73.89,
        unit: 'other',
        resetsAt: Date.parse(USAGE_RESET),
      }],
    });
  });

  it('accepts a usage document with no status and rejects any other status', () => {
    expect(mapGrokUsage({ usedPercent: 0 }).allowances[0].remainingPercent).toBe(100);
    expect(mapGrokUsage(usageDocument({ status: 'error' }))).toBeNull();
    expect(mapGrokUsage(usageDocument({ usedPercent: '26' }))).toBeNull();
  });

  it('swallows a missing billing method without spawning grok', async () => {
    const observer = vi.fn();
    const usageProbe = vi.fn().mockResolvedValue(null);
    const client = clientWith(vi.fn().mockRejectedValue(Object.assign(new Error('nope'), { code: -32601 })));
    await observeGrokBilling(client, {
      observer,
      providerId: 'xai-default',
      clock: { now: () => 1 },
      usageProbe,
    });
    expect(client.request).toHaveBeenNthCalledWith(1, '_x.ai/billing', {}, 3000);
    expect(client.request).toHaveBeenNthCalledWith(2, 'x.ai/billing', {}, 3000);
    expect(usageProbe).toHaveBeenCalledOnce();
    expect(observer).not.toHaveBeenCalled();
  });

  it('does not retry a billing failure that is not method-not-found', async () => {
    const usageProbe = vi.fn().mockResolvedValue(null);
    const client = clientWith(vi.fn().mockRejectedValue(Object.assign(new Error('unauthorized'), { code: 401 })));
    await observeGrokBilling(client, {
      observer: vi.fn(),
      providerId: 'xai-default',
      clock: { now: () => 1 },
      usageProbe,
    });
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(usageProbe).toHaveBeenCalledOnce();
  });

  it('falls back to the usage probe when billing does not map', async () => {
    const observer = vi.fn();
    const usageProbe = vi.fn().mockResolvedValue(usageDocument());
    const client = clientWith(vi.fn().mockRejectedValue(Object.assign(new Error('nope'), { code: -32601 })));
    await observeGrokBilling(client, {
      observer,
      providerId: 'xai-default',
      clock: { now: () => 9 },
      usageProbe,
    });
    expect(usageProbe).toHaveBeenCalledWith({
      command: 'grok',
      cwd: '/work/tree',
      env: { PATH: '/usr/bin' },
      timeoutMs: 8000,
    });
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'xai-default',
      providerKind: 'xai',
      source: 'provider',
      updatedAt: 9,
      allowances: [expect.objectContaining({ remainingPercent: 73.89 })],
    }));
  });

  it('does not probe when billing already mapped', async () => {
    const usageProbe = vi.fn();
    const observer = vi.fn();
    const client = clientWith(vi.fn().mockResolvedValue({
      config: { creditUsagePercent: 20, currentPeriod: { end: PERIOD_END } },
    }));
    await observeGrokBilling(client, {
      observer,
      providerId: 'xai-default',
      clock: { now: () => 1 },
      usageProbe,
    });
    expect(client.request).toHaveBeenCalledTimes(1);
    expect(usageProbe).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalledOnce();
  });

  it('reads grok usage --json without logging stdout', async () => {
    const execFileImpl = vi.fn().mockResolvedValue({
      stdout: `grok 2.0.6\n${JSON.stringify(usageDocument())}\n`,
    });
    const doc = await readGrokUsage({
      command: 'grok',
      cwd: '/work/tree',
      env: { PATH: '/usr/bin' },
      execFileImpl,
    });
    expect(execFileImpl).toHaveBeenCalledWith('grok', ['--no-auto-update', 'usage', '--json'], {
      cwd: '/work/tree',
      env: { PATH: '/usr/bin' },
      timeout: 8000,
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(doc).toMatchObject({ status: 'ok', usedPercent: 26.11 });
  });

  it('returns null when grok usage exits non-zero', async () => {
    const execFileImpl = vi.fn().mockRejectedValue(Object.assign(new Error('fail'), { code: 1, stdout: '{"usedPercent":1}' }));
    expect(await readGrokUsage({ execFileImpl })).toBeNull();
  });
});
