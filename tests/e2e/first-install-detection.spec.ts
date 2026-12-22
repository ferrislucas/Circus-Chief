import { test, expect } from '@playwright/test';
import { API_URL, BASE_URL, navigateAndWait } from './helpers';

/**
 * First-install provider detection on a fresh database (FRD, findings #1/#2).
 *
 * pw.sh gives every run a freshly wiped, isolated DB and restarts the
 * worktree server, so this spec observes the REAL production startup path:
 * the server's first-install initialization probes the four agent runtimes
 * with the server process's own agent-launch environment and commits the
 * decision before serving work. Detection outcomes legitimately vary by
 * host, so the assertions are coherence checks — enablement must match the
 * recorded report, the report must be visible in provider settings, and the
 * new-workspace selector must resolve the same usable default the shared
 * policy produces (never a hardcoded Claude literal).
 *
 * For a fully deterministic matrix (fake codex on the server's PATH, absent
 * muse/grok), run pw.sh with a fixture dir prepended to PATH — the restarted
 * server inherits it:
 *   PATH="$PWD/tests/e2e/fixtures/fake-bin:$PATH" ./scripts/pw.sh test tests/e2e/first-install-detection.spec.ts
 */

type ProviderInfo = {
  id: string;
  name: string;
  kind: string;
  isBuiltIn: boolean;
  enabled: boolean;
  initialDetection: { outcome: string; reason?: string } | null;
  models: Array<{ modelId: string; enabled?: boolean }>;
};

const BUILT_IN_IDS = ['anthropic-default', 'openai-default', 'meta-default', 'xai-default'];

test.describe('first-install provider detection (fresh isolated DB)', () => {
  test.describe.configure({ timeout: 120000 });

  test('startup completes detection, commits coherent enablement, and shows the history in provider settings', async ({ page }) => {
    const response = await fetch(`${API_URL}/api/providers`);
    const providers: ProviderInfo[] = await response.json();
    const builtIns = providers.filter((provider) => BUILT_IN_IDS.includes(provider.id));
    expect(builtIns).toHaveLength(4);

    // The first-install marker completed during startup: every built-in
    // carries its sanitized detection history (never "History unavailable").
    for (const provider of builtIns) {
      expect(provider.initialDetection, `${provider.id} should carry detection history`).toBeTruthy();
      expect(['detected', 'not_detected', 'indeterminate']).toContain(provider.initialDetection!.outcome);
      // Enablement coherence: a detected built-in is enabled; an absent or
      // indeterminate one starts disabled (FRD requirement 3).
      if (provider.initialDetection!.outcome === 'detected') {
        expect(provider.enabled, `${provider.id} detected → enabled`).toBe(true);
      } else {
        expect(provider.enabled, `${provider.id} not detected → disabled`).toBe(false);
      }
      // Sanitized report: reasons never leak environment values.
      const reason = provider.initialDetection!.reason ?? '';
      expect(reason).not.toMatch(/PATH=|TOKEN|SECRET/i);
    }

    // Provider settings renders the sanitized history with the "not a login
    // check" explanation (FRD requirement 6 / AC10).
    await navigateAndWait(page, `${BASE_URL}/settings/providers`, {
      waitFor: '.provider-list',
      timeout: 15000,
    });
    const anyDetected = builtIns.some((provider) => provider.initialDetection!.outcome === 'detected');
    if (anyDetected) {
      await expect(page.locator('.provider-list')).toContainText('Initial detection:');
    }
    // The page-level disclaimer explains detection is not an auth check.
    await expect(page.locator('.page-description').last()).toContainText('does not verify login');
  });

  test('the new-workspace selector resolves the implicit default from enabled providers (AC11)', async ({ page }) => {
    const response = await fetch(`${API_URL}/api/providers`);
    const providers: ProviderInfo[] = await response.json();
    const enabledWithModels = providers.filter((provider) => (
      provider.enabled && (provider.models || []).some((model) => model.enabled !== false)
    ));

    // A project is required before the new-session form mounts.
    const projectResponse = await fetch(`${API_URL}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'first-install-defaults-check', workingDirectory: process.cwd() }),
    });
    const project = await projectResponse.json();
    try {
      if (enabledWithModels.length === 0) {
        // Nothing usable on this host: the selector must NOT invent a
        // Claude literal (AC13) — the form model stays empty.
        await navigateAndWait(page, `${BASE_URL}/projects/${project.id}/sessions/new`, {
          waitFor: '#model-select',
          timeout: 15000,
        });
        const boundModel = await page.locator('.model-selector').getAttribute('data-model');
        expect(boundModel === '' || boundModel === null).toBeTruthy();
        return;
      }

      await navigateAndWait(page, `${BASE_URL}/projects/${project.id}/sessions/new`, {
        waitFor: '#model-select',
        timeout: 15000,
      });
      // The implicit default resolves once the provider catalog loads; poll
      // until the bound pair appears (it stays empty forever only when the
      // catalog has nothing usable — handled by the branch above).
      let boundModel: string | null = null;
      let boundProvider: string | null = null;
      await expect(async () => {
        boundModel = await page.locator('.model-selector').getAttribute('data-model');
        boundProvider = await page.locator('.model-selector').getAttribute('data-provider-id');
        expect(boundModel).toBeTruthy();
      }).toPass({ timeout: 15000 });
      // The bound model belongs to the bound enabled provider.
      const owner = providers.find((provider) => provider.id === boundProvider);
      expect(owner?.enabled).toBe(true);
      expect((owner?.models || []).some((model) => model.modelId === boundModel)).toBe(true);
    } finally {
      await fetch(`${API_URL}/api/projects/${project.id}`, { method: 'DELETE' }).catch(() => {});
    }
  });
});
