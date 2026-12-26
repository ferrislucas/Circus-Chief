import { test, expect } from '@playwright/test';
import {
  seedProject,
  seedSession,
  openSessionOverlay,
  cleanupCreatedResources,
  API_URL,
  getProviders,
  waitForSessionToExist,
  waitForSessionStatus,
} from './helpers';
import { API_READY } from './timeouts';

const CURRENT_OPENAI_MODEL_IDS = ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
const OLDER_OPENAI_MODEL_IDS = ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.5'];

/**
 * E2E tests for OpenAI built-in catalog lifecycle defaults.
 *
 * The equivalent Anthropic coverage already exists in opus-5-model.spec.ts.
 */

async function waitForSessionReady(sessionId: string) {
  await waitForSessionToExist(sessionId, API_READY);
  await waitForSessionStatus(sessionId, 'waiting', API_READY);
}

test.describe('OpenAI built-in catalog lifecycle defaults', () => {
  let project: any;

  test.beforeEach(async () => {
    project = await seedProject('OpenAI Lifecycle Defaults Test', '/tmp/openai-lifecycle-test');
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('providers API: GPT-6 Astra and every GPT-5.6 choice are current and enabled', async () => {
    const providers = await getProviders();
    const builtIn = providers.find((p: any) => p.id === 'openai-default');
    expect(builtIn, 'Built-in OpenAI provider should exist').toBeTruthy();

    const byModelId = new Map(builtIn.models.map((m: any) => [m.modelId, m]));

    for (const currentId of CURRENT_OPENAI_MODEL_IDS) {
      const model = byModelId.get(currentId);
      expect(model, `${currentId} should exist`).toBeTruthy();
      expect(model.lifecycle).toBe('current');
      expect(model.enabled).toBe(true);
    }

    expect(byModelId.get('gpt-6-astra').displayName).toBe('GPT-6 Astra');

    for (const olderId of OLDER_OPENAI_MODEL_IDS) {
      const model = byModelId.get(olderId);
      expect(model, `${olderId} should exist for historical sessions`).toBeTruthy();
      expect(model.lifecycle).toBe('older');
      expect(model.enabled).toBe(false);
    }
  });

  test('a fresh draft session model selector offers GPT-6 Astra and GPT-5.6 choices while defaulting to GPT-5.6 Sol', async ({ page }) => {
    const session = await seedSession(project.id, {
      prompt: 'Test OpenAI lifecycle defaults in model selector',
      model: 'gpt-5.6-sol',
      startImmediately: false,
      gitMode: 'current',
      gitBranch: 'main',
    });
    await waitForSessionReady(session.id);

    await page.goto(`/sessions/${session.id}/summary`);
    await page.waitForLoadState('domcontentloaded');
    await openSessionOverlay(page);

    const modelSelect = page.locator('#model-select');
    await expect(modelSelect).toBeVisible({ timeout: 10000 });
    await page.waitForFunction(() => {
      const select = document.querySelector('#model-select') as HTMLSelectElement;
      return select && select.options.length >= 3;
    }, { timeout: 10000 });

    const optionValues = await page.evaluate(() => {
      const select = document.querySelector('#model-select') as HTMLSelectElement;
      return Array.from(select.options).map((opt) => opt.value);
    });

    for (const currentId of CURRENT_OPENAI_MODEL_IDS) {
      expect(optionValues.some((v) => v.endsWith(`::${currentId}`)), `${currentId} should be offered`).toBe(true);
    }
    for (const olderId of OLDER_OPENAI_MODEL_IDS) {
      expect(optionValues.some((v) => v.endsWith(`::${olderId}`)), `${olderId} should be hidden by default`).toBe(false);
    }

    await expect(modelSelect).toHaveValue(/::gpt-5\.6-sol$/);
  });

  test('an existing session already using the retired gpt-5.5 keeps showing and selecting it (AC7 historical continuity)', async ({ page }) => {
    // Historical continuity simulates the real lifecycle: the session was
    // created while gpt-5.5 was still enabled, and the model was disabled
    // afterwards. Creating a NEW session on a disabled model is now a 400
    // (finding #3), so the fixture enables the row first and re-disables it
    // once the session row exists.
    const providerResponse = await fetch(`${API_URL}/api/providers`).then((r) => r.json());
    const openai = providerResponse.find((p: any) => p.id === 'openai-default');
    expect(openai).toBeTruthy();
    // The models PATCH addresses rows by ROW id, not model-id string.
    const gpt55Row = openai.models.find((m: any) => m.modelId === 'gpt-5.5');
    expect(gpt55Row).toBeTruthy();
    const enableResponse = await fetch(`${API_URL}/api/providers/openai-default/models/${gpt55Row.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableResponse.ok).toBe(true);
    const session = await seedSession(project.id, {
      prompt: 'Existing session pinned to retired gpt-5.5',
      model: 'gpt-5.5',
      startImmediately: false,
      gitMode: 'current',
      gitBranch: 'main',
    });
    const disableResponse = await fetch(`${API_URL}/api/providers/openai-default/models/${gpt55Row.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableResponse.ok).toBe(true);
    await waitForSessionReady(session.id);

    await page.goto(`/sessions/${session.id}/summary`);
    await page.waitForLoadState('domcontentloaded');
    await openSessionOverlay(page);

    const modelSelect = page.locator('#model-select');
    await expect(modelSelect).toBeVisible({ timeout: 10000 });

    await page.waitForFunction(() => {
      const select = document.querySelector('#model-select') as HTMLSelectElement;
      return select && select.value.endsWith('::gpt-5.5');
    }, { timeout: 10000 });

    const selectedValue = await modelSelect.inputValue();
    expect(selectedValue.endsWith('::gpt-5.5')).toBe(true);

    // The session must remain fully functional with its disabled model --
    // confirm the API still reports it, no "unknown model" state.
    const fetched = await fetch(`${API_URL}/api/sessions/${session.id}`).then((r) => r.json());
    expect(fetched.model).toBe('gpt-5.5');
  });
});
