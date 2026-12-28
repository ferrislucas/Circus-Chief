import { test, expect } from '@playwright/test';
import {
  API_URL,
  seedProject,
  seedSession,
  cleanupCreatedResources,
  navigateAndWait,
  waitForSessionToExist,
  updateSessionStatus,
  getConversations,
  getConversationMessages,
  switchConversation,
  openSessionOverlay,
  seedUserMessage,
  seedAssistantMessage,
} from './helpers';

/**
 * E2E Tests for Conversation Forking (FR-1–FR-6, FR-16–FR-20, FR-28/30)
 *
 * The fork workflow: a turn-final assistant message exposes a hover fork
 * control; clicking it creates a fork immediately (no modal, no agent
 * dispatch), activates its tab, and copies messages through the branch point
 * inclusively. Branch points show always-visible switch icons (a ⑂ n popover
 * beyond three forks). Replay forks carry a persistent thread notice and an
 * amber replay glyph with the degradation reason in its tooltip.
 *
 * E2E forks degrade to replay mode (the VCR environment has no real SDK
 * transcript), which deterministically exercises the replay UI contract.
 */

/** Wait until the session is idle (waiting/stopped/error) and force waiting. */
async function settleSession(sessionId: string) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const res = await fetch(`${API_URL}/api/sessions/${sessionId}`);
    const s = await res.json();
    if (['waiting', 'stopped', 'error'].includes(s.status)) {
      await updateSessionStatus(sessionId, 'waiting');
      return;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Session ${sessionId} did not settle`);
}

/**
 * Seed a two-turn conversation whose first turn contains two assistant
 * messages, so intermediate vs turn-final fork targets are distinguishable.
 */
async function seedMultiTurnConversation(sessionId: string) {
  const convs = await getConversations(sessionId);
  const activeConv = convs.find((c: any) => c.isActive) ?? convs[0];
  const conversationId = activeConv.id;

  await seedUserMessage(sessionId, 'First question: explain the architecture.', conversationId);
  const a1a = await seedAssistantMessage(sessionId, 'Let me look at the modules first.', 'claude-sonnet-4-20250514', conversationId);
  const a1b = await seedAssistantMessage(sessionId, 'The architecture has three packages: server, web, and shared.', 'claude-sonnet-4-20250514', conversationId);
  await seedUserMessage(sessionId, 'Second question: how do the agents integrate?', conversationId);
  const a2 = await seedAssistantMessage(sessionId, 'Each backend is an adapter behind the AgentGateway.', 'claude-sonnet-4-20250514', conversationId);
  return { conversationId, a1a, a1b, a2 };
}

/** Create a prompt-free fork via the API (FR-2) and return its conversation. */
async function forkViaApi(sessionId: string, conversationId: string, messageId: string) {
  const response = await fetch(`${API_URL}/api/sessions/${sessionId}/conversations/${conversationId}/branch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(error.error || `Failed to fork conversation: ${response.status}`);
  }
  return response.json();
}

/** Compute turn-final assistant ids (FR-1) from the conversation's API messages. */
async function expectedForkableIds(sessionId: string, conversationId: string) {
  const messages = await getConversationMessages(sessionId, conversationId);
  const finals = new Set<string>();
  let lastAssistant: string | null = null;
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'assistant') { lastAssistant = msg.id; continue; }
    if (lastAssistant) finals.add(lastAssistant);
    lastAssistant = null;
  }
  if (lastAssistant) finals.add(lastAssistant);
  return finals;
}

test.describe('Conversation Forking', () => {
  test.describe.configure({ mode: 'serial' });
  test.describe.configure({ timeout: 90000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Fork E2E', '/tmp/test');
    session = await seedSession(project.id, {
      prompt: 'Seed the fork workflow session',
      name: 'Fork E2E Session',
    });
    await waitForSessionToExist(session.id);
    await settleSession(session.id);
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  for (const surface of ['page', 'overlay'] as const) {
    test(`keyboard rename and delete on the ${surface}`, async ({ page }) => {
      if (surface === 'overlay') await page.setViewportSize({ width: 600, height: 800 });
      const { conversationId, a2 } = await seedMultiTurnConversation(session.id);
      await forkViaApi(session.id, conversationId, a2.id);
      await navigateAndWait(page, `/sessions/${session.id}/${surface === 'page' ? 'chat' : 'summary'}`);
      if (surface === 'overlay') await openSessionOverlay(page);
      const trigger = page.getByTestId('conversation-tab-menu-btn').last();
      await expect(trigger).toHaveJSProperty('tagName', 'BUTTON');
      for (let i = 0; i < 100 && !(await trigger.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
      await expect(trigger).toBeFocused();
      const outline = await trigger.evaluate((el) => getComputedStyle(el).outlineStyle);
      expect(outline).not.toBe('none');
      await page.keyboard.press('Enter');
      const rename = page.getByRole('menuitem', { name: 'Rename' });
      await expect(rename).toBeFocused();
      const menuBox = await page.getByRole('menu').boundingBox();
      expect(menuBox!.x).toBeGreaterThanOrEqual(0);
      expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      await expect(page.getByTestId('conversation-tab-new-btn')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(trigger).toBeFocused();
      await page.keyboard.press('Space');
      await expect(rename).toBeFocused();
      await page.keyboard.press('Enter');
      const input = page.getByTestId('conversation-tab-rename-input');
      await expect(input).toBeFocused();
      await page.keyboard.insertText('Keyboard fork');
      await page.keyboard.press('Enter');
      await expect(trigger).toBeFocused();
      await expect(page.getByTestId('conversation-tab').last()).toContainText('Keyboard fork');
      await page.keyboard.press('Enter');
      await page.keyboard.press('ArrowDown');
      await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeFocused();
      page.once('dialog', (dialog) => dialog.dismiss());
      await page.keyboard.press('Enter');
      await expect(trigger).toBeFocused();
      await page.keyboard.press('Space');
      await page.keyboard.press('ArrowDown');
      page.once('dialog', (dialog) => dialog.accept());
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('conversation-tabs')).toHaveCount(0);
      await expect(page.getByPlaceholder('Send a follow-up message...')).toBeFocused();
    });
  }

  test('fork icons appear only on turn-final assistant messages and fork immediately (AC-1, AC-2, AC-3)', async ({ page }) => {
    const { conversationId, a1a, a1b, a2 } = await seedMultiTurnConversation(session.id);

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    // AC-1: fork icons on exactly the turn-final assistant messages (the
    // VCR seed adds its own turn) — never on intermediate assistants or
    // user prompts. The expected set is derived from the API messages.
    const expectedIds = await expectedForkableIds(session.id, conversationId);
    const forkButtons = page.getByTestId('fork-message-btn');
    await expect(forkButtons).toHaveCount(expectedIds.size, { timeout: 15000 });
    const hostIds = await forkButtons.evaluateAll((buttons) =>
      buttons.map((b) => b.closest('[data-message-id]')?.getAttribute('data-message-id')));
    expect(hostIds.sort()).toEqual([...expectedIds].sort());
    expect(expectedIds.has(a1a.id)).toBe(false);
    expect(expectedIds.has(a1b.id)).toBe(true);
    expect(expectedIds.has(a2.id)).toBe(true);

    // AC-2/AC-3: clicking forks immediately — no modal, no agent dispatch.
    const forkHost = page.locator(`[data-message-id="${a2.id}"]`);
    await forkHost.getByTestId('fork-message-btn').click();

    // The session must stay idle: no running transition (AC-2).
    await expect.poll(async () => {
      const res = await fetch(`${API_URL}/api/sessions/${session.id}`);
      return (await res.json()).status;
    }).toBe('waiting');

    // The fork tab is created and activated (server auto-names forks "Fork").
    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 15000 });
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(1)).toContainText('Fork');

    // Messages are copied through the branch point inclusively (AC-3).
    const convs = await getConversations(session.id);
    const forkConv = convs.find((c: any) => c.parentConversationId);
    expect(forkConv).toBeTruthy();
    const forkMessages = await getConversationMessages(session.id, forkConv.id);
    const forkContents = forkMessages.map((m: any) => m.content);
    expect(forkContents).toContain('First question: explain the architecture.');
    expect(forkContents).toContain('The architecture has three packages: server, web, and shared.');
    expect(forkContents).toContain('Second question: how do the agents integrate?');
    expect(forkContents).toContain('Each backend is an adapter behind the AgentGateway.');

    // The composer is empty (FR-6).
    const composer = page.getByPlaceholder('Send a follow-up message...');
    await expect(composer).toHaveValue('', { timeout: 10000 });

    // Creation toast reflects replay mode (the E2E fork has no SDK transcript).
    await expect(page.locator('.toast').getByText('Fork created — the agent continues from a transcript.').first())
      .toBeVisible({ timeout: 10000 });

    // The fork is a replay fork: persistent thread notice above the timeline.
    await expect(page.getByTestId('replay-context-notice')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('replay-context-notice'))
      .toHaveText('Earlier context was reconstructed from the conversation transcript.');

    // AC-17/18: the fork tab carries the replay glyph with the reason in its tooltip.
    const replayGlyph = tabs.nth(1).getByTestId('conversation-tab-replay-icon');
    await expect(replayGlyph).toBeVisible({ timeout: 10000 });
    const tooltip = await replayGlyph.getAttribute('title');
    expect(tooltip).toContain("Continues from a conversation transcript — the agent doesn't have the original tool history.");
    const forkAfter = (await getConversations(session.id)).find((c: any) => c.id === forkConv.id);
    expect(tooltip).toContain(forkAfter.forkModeReason);

    // No dialog opened (no modal fork flow).
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('branch-point switch icons navigate between forks and collapse into a popover (AC-6)', async ({ page }) => {
    const { conversationId, a1b } = await seedMultiTurnConversation(session.id);

    // Create four forks from the same branch point a1b via the API.
    for (let i = 0; i < 4; i++) {
      await forkViaApi(session.id, conversationId, a1b.id);
    }

    await settleSession(session.id);
    await switchConversation(session.id, conversationId);

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    // Back on Main: 4 forks branch from a1b → collapsed count badge (⑂ 4).
    const overflow = page.locator(`[data-message-id="${a1b.id}"]`).getByTestId('branch-switch-overflow-btn');
    await expect(overflow).toBeVisible({ timeout: 15000 });
    await expect(overflow).toContainText('4');

    // Clicking toggles the popover listing every fork by display name.
    await overflow.click();
    const popover = page.getByTestId('branch-switch-popover');
    await expect(popover).toBeVisible();
    const items = popover.locator('button');
    await expect(items).toHaveCount(4);

    // Selecting an entry activates that fork and closes the popover. The
    // popover lists forks in conversation order, so entry 1 is tab index 2
    // (tab 0 = Main, tab 1 = the first fork).
    await items.nth(1).click();
    const tabs = page.getByTestId('conversation-tab');
    await expect(page.locator('[data-testid="conversation-tab"][aria-selected="true"]')).toHaveCount(1);
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(popover).toHaveCount(0);
  });

  test('fork controls are disabled while the session runs and the API rejects (AC-8)', async ({ page }) => {
    const { conversationId, a1b, a2 } = await seedMultiTurnConversation(session.id);
    await forkViaApi(session.id, conversationId, a2.id);

    await updateSessionStatus(session.id, 'running');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 15000 });

    // Fork icons hidden while running.
    await expect(page.getByTestId('fork-message-btn')).toHaveCount(0, { timeout: 10000 });
    // Tabs and + disabled.
    await expect(tabs.nth(0)).toBeDisabled();
    await expect(tabs.nth(1)).toBeDisabled();
    await expect(page.getByTestId('conversation-tab-new-btn')).toBeDisabled();

    // Direct API fork while running is rejected.
    const response = await fetch(`${API_URL}/api/sessions/${session.id}/conversations/${conversationId}/branch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: a1b.id }),
    });
    expect(response.status).toBe(400);
    const error = await response.json();
    expect(error.error).toContain('running');
  });

  test('forking, renaming, and deleting sync live to a second viewer (AC-9)', async ({ page, context }) => {
    const { a2 } = await seedMultiTurnConversation(session.id);

    // Two viewers on the same session, both on the single Main conversation
    // (no tab bar yet — FR-10 zero-clutter).
    const pageA = page;
    const pageB = await context.newPage();
    for (const viewer of [pageA, pageB]) {
      await navigateAndWait(viewer, `/sessions/${session.id}/summary`);
      await openSessionOverlay(viewer);
      await expect(viewer.getByTestId('conversation-tabs')).toHaveCount(0, { timeout: 15000 });
    }

    // A forks from the turn-final message via the UI.
    await pageA.locator(`[data-message-id="${a2.id}"]`).getByTestId('fork-message-btn').click();
    await expect(pageA.getByTestId('conversation-tab')).toHaveCount(2, { timeout: 15000 });

    // B sees the new tab (with replay glyph and thread notice) live, no reload.
    await expect(pageB.getByTestId('conversation-tab')).toHaveCount(2, { timeout: 15000 });
    await expect(pageB.getByTestId('conversation-tab').nth(1).getByTestId('conversation-tab-replay-icon')).toBeVisible({ timeout: 15000 });
    await expect(pageB.getByTestId('replay-context-notice')).toBeVisible({ timeout: 15000 });

    // A renames the fork via the tab menu; B's label updates live.
    const forkTabA = pageA.getByTestId('conversation-tab-group').nth(1);
    await forkTabA.getByTestId('conversation-tab-menu-btn').click();
    await pageA.getByRole('menuitem').filter({ hasText: 'Rename' }).click();
    const renameInput = pageA.getByTestId('conversation-tab-rename-input');
    await expect(renameInput).toBeVisible();
    await renameInput.fill('Viewer Sync Fork');
    await renameInput.press('Enter');
    await expect(pageA.getByTestId('conversation-tab').nth(1)).toContainText('Viewer Sync Fork', { timeout: 15000 });
    await expect(pageB.getByTestId('conversation-tab').nth(1)).toContainText('Viewer Sync Fork', { timeout: 15000 });

    // A deletes the fork; B's tab bar collapses live.
    await forkTabA.getByTestId('conversation-tab-menu-btn').click();
    pageA.once('dialog', (dialog) => dialog.accept());
    await pageA.getByRole('menuitem').filter({ hasText: 'Delete' }).click();
    await expect(pageA.getByTestId('conversation-tabs')).toHaveCount(0, { timeout: 15000 });
    await expect(pageB.getByTestId('conversation-tabs')).toHaveCount(0, { timeout: 15000 });

    await pageB.close();
  });

  test("the fork's composer stays empty after reload when the source had a saved draft (FR-6, AC-3)", async ({ page }) => {
    const { a2 } = await seedMultiTurnConversation(session.id);

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    // Type a draft in the source conversation and wait for the debounced
    // autosave to persist it onto the session.
    const composer = page.getByPlaceholder('Send a follow-up message...');
    await composer.fill('a draft that must not survive the fork');
    await expect.poll(async () => {
      const res = await fetch(`${API_URL}/api/sessions/${session.id}`);
      return (await res.json()).pendingPrompt;
    }).toBe('a draft that must not survive the fork');

    // Fork from the turn-final message via the UI icon.
    await page.locator(`[data-message-id="${a2.id}"]`).getByTestId('fork-message-btn').click();
    await expect(page.getByTestId('conversation-tab')).toHaveCount(2, { timeout: 15000 });
    await expect(page.getByPlaceholder('Send a follow-up message...')).toHaveValue('', { timeout: 10000 });

    // Reload and reopen the overlay: the discarded draft must not reappear
    // in the fork's composer, and the session's durable draft must be gone.
    await page.reload();
    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);
    await expect(page.getByTestId('conversation-tab')).toHaveCount(2, { timeout: 15000 });
    await expect(page.getByPlaceholder('Send a follow-up message...')).toHaveValue('', { timeout: 10000 });
    const res = await fetch(`${API_URL}/api/sessions/${session.id}`);
    expect((await res.json()).pendingPrompt).toBeNull();
  });
});
