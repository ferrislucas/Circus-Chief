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

  it('maps a top-level credit usage percent, including an explicit zero', () => {
    expect(mapGrokBilling({ creditUsagePercent: 0 }).allowances[0]).toMatchObject({
      remainingPercent: 100,
      unit: 'other',
    });
    expect(mapGrokBilling({ creditUsagePercent: 20 }).allowances[0].remainingPercent).toBe(80);
  });

  it('maps numeric credit amounts and clamps an over-limit balance to zero', () => {
    expect(mapGrokBilling({
      monthlyLimit: 100,
      usage: { totalUsed: 40 },
    }).allowances[0]).toMatchObject({ remaining: 60, limit: 100, unit: 'credits' });
    expect(mapGrokBilling({
      config: { used: { val: 150 }, monthlyLimit: { val: 100 } },
    }).allowances[0]).toMatchObject({ remaining: 0, remainingPercent: 0, unit: 'credits' });
  });

  it('rejects a non-positive limit and does not coerce string amounts', () => {
    expect(mapGrokBilling({ monthlyLimit: 0, usage: { includedUsed: 1 } })).toBeNull();
    expect(mapGrokBilling({ monthlyLimit: { val: '100' }, usage: { includedUsed: { val: '25' } } })).toBeNull();
  });

  it('reads an epoch-seconds period end as milliseconds', () => {
    const seconds = Date.parse(PERIOD_END) / 1000;
    const candidate = mapGrokBilling({
      config: { creditUsagePercent: 10, currentPeriod: { end: seconds } },
    });
    expect(candidate.allowances[0].resetsAt).toBe(Date.parse(PERIOD_END));
  });

  it('prefers the exact Grok Build product over another grok-build name', () => {
    const candidate = mapGrokBilling({
      config: {
        productUsage: [
          { product: 'Grok Build preview', usagePercent: 10 },
          { product: 'PRODUCT_GROK_BUILD', usagePercent: 40 },
        ],
      },
    });
    expect(candidate.allowances[0].remainingPercent).toBe(60);
  });

  it('does not invent unused quota when product rows are ambiguous', () => {
    expect(mapGrokBilling({
      config: {
        currentPeriod: { end: PERIOD_END },
        productUsage: [
          { product: 'PRODUCT_GROK_BUILD', usagePercent: 10 },
          { product: 'PRODUCT_GROK_BUILD', usagePercent: 90 },
        ],
      },
    })).toBeNull();
  });

  it('keeps nested credit amounts when product rows cannot be chosen', () => {
    const candidate = mapGrokBilling({
      config: {
        currentPeriod: { end: PERIOD_END },
        productUsage: [
          { product: 'PRODUCT_A', usagePercent: 10 },
          { product: 'PRODUCT_B', usagePercent: 20 },
        ],
        used: { val: 25 },
        monthlyLimit: { val: 100 },
      },
    });
    expect(candidate.allowances[0]).toMatchObject({ remaining: 75, unit: 'credits' });
  });

  it('does not treat a partial credit amount on an active period as unused', () => {
    expect(mapGrokBilling({
      config: { currentPeriod: { end: PERIOD_END }, used: { val: 25 } },
    })).toBeNull();
  });

  it('treats a billing-period bound with no usage fields as unused', () => {
    const candidate = mapGrokBilling({
      config: { billingPeriodStart: PERIOD_END, billingPeriodEnd: '2026-07-01T00:00:00.000Z' },
    });
    expect(candidate.allowances[0]).toMatchObject({
      remainingPercent: 100,
      resetsAt: Date.parse('2026-07-01T00:00:00.000Z'),
    });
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
    expect(mapGrokUsage(usageDocument({ usedPercent: null }))).toBeNull();
    expect(mapGrokUsage(usageDocument({ usedPercent: 140 })).allowances[0].remainingPercent).toBe(0);
    expect(mapGrokUsage(usageDocument({ resetsAt: 'not-a-date' })).allowances[0].resetsAt).toBeNull();
    expect(mapGrokUsage(usageDocument({ partialFailure: 'history' })).allowances[0].remainingPercent).toBe(73.89);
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

  it('returns null for empty or non-object usage stdout', async () => {
    const execFileImpl = vi.fn()
      .mockResolvedValueOnce({ stdout: '   \n' })
      .mockResolvedValueOnce({ stdout: '[1, 2]' })
      .mockResolvedValueOnce({ stdout: undefined });
    expect(await readGrokUsage({ execFileImpl })).toBeNull();
    expect(await readGrokUsage({ execFileImpl })).toBeNull();
    expect(await readGrokUsage({ execFileImpl })).toBeNull();
  });

  it('reads the last usage object when a banner contains braces', async () => {
    const stdout = 'warning: see {docs}\n{"status":"ok","usedPercent":4,"note":"a \\" { }"}\n';
    const doc = await readGrokUsage({ execFileImpl: vi.fn().mockResolvedValue({ stdout }) });
    expect(doc).toMatchObject({ status: 'ok', usedPercent: 4, note: 'a " { }' });
  });

  it('uses a mapped plain billing method and does not probe', async () => {
    const usageProbe = vi.fn();
    const request = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('nope'), { code: -32601 }))
      .mockResolvedValueOnce({ config: { creditUsagePercent: 20 } });
    const observer = vi.fn();
    await observeGrokBilling(clientWith(request), {
      observer,
      providerId: 'xai-default',
      clock: { now: () => 4 },
      usageProbe,
    });
    expect(request).toHaveBeenNthCalledWith(2, 'x.ai/billing', {}, 3000);
    expect(usageProbe).not.toHaveBeenCalled();
    expect(observer.mock.calls[0][0].allowances[0].remainingPercent).toBe(80);
  });

  it('probes once when billing returns an unrecognized payload', async () => {
    const usageProbe = vi.fn().mockResolvedValue(usageDocument());
    const request = vi.fn().mockResolvedValue({ hello: 'nope' });
    const observer = vi.fn();
    await observeGrokBilling(clientWith(request), {
      observer,
      providerId: 'xai-default',
      clock: { now: () => 2 },
      usageProbe,
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(usageProbe).toHaveBeenCalledOnce();
    expect(observer.mock.calls[0][0].allowances[0].remainingPercent).toBe(73.89);
  });

  it('does not bill a closed child or a missing provider', async () => {
    const request = vi.fn();
    const usageProbe = vi.fn();
    const observer = vi.fn();
    await observeGrokBilling({ closed: true, child: { stdin: {} }, request }, {
      observer, providerId: 'xai-default', usageProbe,
    });
    await observeGrokBilling({ child: {}, request }, {
      observer, providerId: 'xai-default', usageProbe,
    });
    await observeGrokBilling(clientWith(request), { observer, providerId: '', usageProbe });
    expect(request).not.toHaveBeenCalled();
    expect(usageProbe).not.toHaveBeenCalled();
    expect(observer).not.toHaveBeenCalled();
  });

  it('swallows a throwing observer and a throwing usage probe', async () => {
    const mapped = clientWith(vi.fn().mockResolvedValue({ config: { creditUsagePercent: 20 } }));
    await expect(observeGrokBilling(mapped, {
      observer: () => { throw new Error('sink'); },
      providerId: 'xai-default',
      usageProbe: vi.fn(),
    })).resolves.toBeUndefined();

    const observer = vi.fn();
    await expect(observeGrokBilling(clientWith(vi.fn().mockResolvedValue({ hello: 'nope' })), {
      observer,
      providerId: 'xai-default',
      usageProbe: vi.fn().mockRejectedValue(new Error('probe')),
    })).resolves.toBeUndefined();
    expect(observer).not.toHaveBeenCalled();
  });

  it('defaults the usage command to grok when the child did not record one', async () => {
    const usageProbe = vi.fn().mockResolvedValue(null);
    const client = clientWith(vi.fn().mockResolvedValue(null));
    delete client.command;
    await observeGrokBilling(client, {
      observer: vi.fn(),
      providerId: 'xai-default',
      usageProbe,
    });
    expect(usageProbe).toHaveBeenCalledWith(expect.objectContaining({ command: 'grok' }));
  });
});
