import { describe, it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { testProviderConnection } from './providerTestService.js';
import { IN_SCOPE_SWITCH_KINDS } from './sessionAgentGuard.js';

describe('removed Gemini integration', () => {
  it('rejects a Google provider test before spawning', async () => {
    const spawnGeminiProcess = vi.fn(() => { throw new Error('spawned'); });
    const result = await testProviderConnection({ kind: 'google' }, { spawnGeminiProcess });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/unsupported/i);
    expect(spawnGeminiProcess).not.toHaveBeenCalled();
  });
  it('does not support switching to Gemini or ship its runtime modules', () => {
    expect(IN_SCOPE_SWITCH_KINDS).not.toContain('gemini');
    for (const path of ['../agents/adapters/GeminiAdapter.js', '../agents/adapters/geminiCliRunner.js', '../agents/adapters/geminiEventMapper.js', './geminiSpawnHelper.js', './googleSummarySchema.js']) {
      expect(existsSync(new URL(path, import.meta.url))).toBe(false);
    }
  });
});
