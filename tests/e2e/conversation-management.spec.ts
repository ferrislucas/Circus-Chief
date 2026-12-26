import { test, expect } from '@playwright/test';
import {
  seedProject,
  seedSession,
  cleanupCreatedResources,
  navigateAndWait,
  waitForSessionToExist,
  updateSessionStatus,
  getConversations,
  seedConversation,
  seedConversationRaw,
  switchConversation,
  deleteConversation,
  deleteConversationRaw,
  getConversationMessages,
  getAPIURL,
  openSessionOverlay,
} from './helpers';

/**
 * E2E Tests for Conversation Management (FR-10–FR-15, FR-21, FR-23)
 *
 * The conversation UI is a horizontal tab strip (ConversationTabs): the bar
 * only renders with two or more conversations, tabs switch conversations,
 * rename/delete live in a per-tab ⋯ menu, and `+` always sits at the end of
 * the strip. All controls disable while the session is running/starting.
 *
 * Note on session types:
 * - startImmediately: false -> draft session, no messages created, prompt stored as pendingPrompt
 * - startImmediately: true (default) -> session starts, creates user message, gets mock response
 */

const API_URL = getAPIURL();

/**
 * Create a prompt-free fork via the API (FR-2). The prompt field is omitted
 * entirely — sending `prompt: null` is rejected by the branch route.
 * Returns the raw response for status assertions.
 */
async function forkViaApiRaw(sessionId: string, conversationId: string, messageId: string) {
  return fetch(`${API_URL}/api/sessions/${sessionId}/conversations/${conversationId}/branch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId }),
  });
}

async function forkViaApi(sessionId: string, conversationId: string, messageId: string) {
  const response = await forkViaApiRaw(sessionId, conversationId, messageId);
  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'Unknown error' }));
    throw new Error(error.error || `Failed to fork conversation: ${response.status}`);
  }
  return response.json();
}

/**
 * Wait for a session to be idle (not running/starting).
 * With VCR replays, sessions may briefly re-enter running state.
 */
async function waitForSessionIdle(sessionId: string, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${API_URL}/api/sessions/${sessionId}`);
    const s = await res.json();
    if (s.status === 'waiting' || s.status === 'stopped' || s.status === 'error') {
      // Briefly pause to avoid catching a transient state before re-running
      await new Promise((r) => setTimeout(r, 200));
      // Double-check status hasn't changed back
      const res2 = await fetch(`${API_URL}/api/sessions/${sessionId}`);
      const s2 = await res2.json();
      if (s2.status === 'waiting' || s2.status === 'stopped' || s2.status === 'error') {
        return s2;
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Session ${sessionId} did not reach idle status within ${timeoutMs}ms`);
}

/**
 * Helper to create a session that has completed its first exchange (has messages).
 * Waits for the session to complete its initial run and be in 'waiting' status.
 */
async function seedSessionWithMessages(
  projectId: string,
  opts: { prompt: string; name: string }
) {
  const session = await seedSession(projectId, {
    prompt: opts.prompt,
    name: opts.name,
  });
  await waitForSessionToExist(session.id);
  await waitForSessionIdle(session.id);

  // Force status to 'waiting' to prevent VCR-related race conditions
  // where the session briefly re-enters 'running' due to summary generation
  await updateSessionStatus(session.id, 'waiting');

  return session;
}

test.describe('Multiple Conversations', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Multi Test', '/tmp/test');
    session = await seedSession(project.id, {
      prompt: 'Test conversation management',
      name: 'Conv Test Session',
      startImmediately: false,
    });
    await waitForSessionToExist(session.id);
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('session starts with one default conversation', async () => {
    const convs = await getConversations(session.id);
    expect(convs).toHaveLength(1);
    expect(convs[0].isActive).toBe(true);
  });

  test('can create a second conversation via API', async () => {
    await seedConversation(session.id, 'Second Conv');
    const convs = await getConversations(session.id);
    expect(convs).toHaveLength(2);
    // The newly created conversation becomes active
    expect(convs.find((c: any) => c.name === 'Second Conv').isActive).toBe(true);
  });

  test('no tab bar with a single conversation (zero-clutter default)', async ({ page }) => {
    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    await expect(page.getByTestId('conversation-tabs')).toHaveCount(0, { timeout: 10000 });
    await expect(page.getByTestId('conversation-tab-new-btn')).toHaveCount(0);
  });

  test('cannot create conversation while session is running', async () => {
    await updateSessionStatus(session.id, 'running');

    const response = await seedConversationRaw(session.id);
    expect(response.status).toBe(400);

    const error = await response.json();
    expect(error.error).toContain('running');
  });
});

test.describe('Conversation Tabs', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Tabs Test', '/tmp/test');
    // Use session with messages so the UI shows a message list (not draft mode)
    session = await seedSessionWithMessages(project.id, {
      prompt: 'Test conversation switching',
      name: 'Tabs Test Session',
    });
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('tab bar appears with multiple conversations and labels fallbacks (FR-10, FR-11)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    // Clear the seeded names so the fallback label contract is exercised:
    // the unnamed original reads "Main", the unnamed fork reads ordinal.
    const convs = await getConversations(session.id);
    for (const conv of convs) {
      await fetch(`${API_URL}/api/sessions/${session.id}/conversations/${conv.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: null }),
      });
    }

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tablist = page.getByTestId('conversation-tabs');
    await expect(tablist).toBeVisible({ timeout: 10000 });
    await expect(tablist).toHaveAttribute('role', 'tablist');

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2);
    // Unnamed original conversation reads "Main"; the unnamed second reads ordinal.
    await expect(tabs.first()).toContainText('Main');
    await expect(tabs.nth(1)).toContainText('2nd conversation');
  });

  test('clicking a tab switches conversations and renders the right message list (FR-14)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    // Second conv is active and empty - no user messages should be visible
    await expect(page.getByTestId('message-user')).toHaveCount(0, { timeout: 5000 });

    // Click the Main tab (which has messages)
    const mainTab = page.getByTestId('conversation-tab').first();
    await expect(mainTab).toBeVisible({ timeout: 10000 });
    await mainTab.click();

    await expect(
      page.getByTestId('message-user').getByText('Test conversation switching', { exact: true })
    ).toBeVisible({ timeout: 10000 });
    await expect(mainTab).toHaveAttribute('aria-selected', 'true');
  });

  test('active tab is highlighted (aria-selected)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });
    // Exactly one tab carries aria-selected (the tab itself, not a descendant).
    await expect(page.locator('[data-testid="conversation-tab"][aria-selected="true"]')).toHaveCount(1);
  });

  test('tabs disable while the session is running (FR-21, AC-8)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');
    await updateSessionStatus(session.id, 'running');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });
    for (let i = 0; i < 2; i++) {
      await expect(tabs.nth(i)).toBeDisabled();
    }
    await expect(page.getByTestId('conversation-tab-new-btn')).toBeDisabled();

    // Clicks must not switch conversations.
    await tabs.nth(1).click({ force: true });
    await expect(page.locator('[data-testid="conversation-tab"][aria-selected="true"]')).toHaveCount(1);
  });
});

test.describe('Conversation Creation via +', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Create Test', '/tmp/test');
    session = await seedSessionWithMessages(project.id, {
      prompt: 'Test conversation creation',
      name: 'Create Test Session',
    });
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('+ creates a new empty conversation and tab (FR-13, AC-4)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });

    const newBtn = page.getByTestId('conversation-tab-new-btn');
    await expect(newBtn).toBeVisible();
    await newBtn.click();

    await expect(tabs).toHaveCount(3, { timeout: 10000 });
    // The new tab is active and the conversation is empty.
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('message-user')).toHaveCount(0, { timeout: 10000 });

    const convs = await getConversations(session.id);
    expect(convs).toHaveLength(3);
  });

  test('+ renders even when the overlay hides standalone creation buttons (FR-13)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    // ConversationTab passes hide-new-conversation; the tab bar's + must
    // still render (FR-13: the button is the only creation affordance here).
    await expect(page.getByTestId('conversation-tab-new-btn')).toBeVisible({ timeout: 10000 });
  });
});

test.describe('Conversation Rename and Delete via Tab Menu', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Edit Test', '/tmp/test');
    session = await seedSessionWithMessages(project.id, {
      prompt: 'Test conversation rename/delete',
      name: 'Edit Test Session',
    });
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  async function openTabMenu(page: any, tabIndex: number) {
    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });
    await page.getByTestId('conversation-tab-group').nth(tabIndex).getByTestId('conversation-tab-menu-btn').click();
    const menu = page.getByRole('menuitem');
    await expect(menu).toHaveCount(2);
    return menu;
  }

  test('rename persists and relabels the tab (FR-12, AC-7)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const menuItems = await openTabMenu(page, 1);
    await menuItems.filter({ hasText: 'Rename' }).click();

    const input = page.getByTestId('conversation-tab-rename-input');
    await expect(input).toBeVisible();
    await input.fill('Renamed Conversation');
    await input.press('Enter');

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs.nth(1)).toContainText('Renamed Conversation', { timeout: 10000 });

    const convs = await getConversations(session.id);
    expect(convs.find((c: any) => c.id !== convs[0].id)).toBeTruthy();
    const renamed = convs.find((c: any) => c.name === 'Renamed Conversation');
    expect(renamed).toBeTruthy();
  });

  test('the tab ⋯ menu is fully visible and clickable without scrolling the tab strip (FR-12, FR-15)', async ({ page }) => {
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });

    // Open the menu, then inspect the real layout BEFORE Playwright can
    // auto-scroll anything into view.
    await page.getByTestId('conversation-tab-group').nth(1).getByTestId('conversation-tab-menu-btn').click();
    await expect(page.locator('[role="menu"]')).toBeVisible();

    const layout = await page.evaluate(() => {
      const strip = document.querySelector('.conversation-tab-strip');
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')];
      const rects = items.map((item) => {
        const r = item.getBoundingClientRect();
        return {
          text: (item.textContent ?? '').trim(),
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          right: r.right,
          cx: r.left + r.width / 2,
          cy: r.top + r.height / 2,
        };
      });
      return {
        stripScrollHeight: strip?.scrollHeight ?? -1,
        stripClientHeight: strip?.clientHeight ?? -1,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        items: rects,
        hitTestTexts: rects.map((r) => (document.elementFromPoint(r.cx, r.cy)?.textContent ?? '').trim()),
      };
    });

    // The strip did not become vertically scrollable to reveal the menu:
    // the menu must live outside the strip's scrollport.
    expect(layout.stripScrollHeight).toBeLessThanOrEqual(layout.stripClientHeight + 1);

    // Every menu item lies fully inside the viewport.
    for (const item of layout.items) {
      expect(item.top).toBeGreaterThanOrEqual(0);
      expect(item.bottom).toBeLessThanOrEqual(layout.viewportHeight);
      expect(item.left).toBeGreaterThanOrEqual(0);
      expect(item.right).toBeLessThanOrEqual(layout.viewportWidth);
    }

    // The centre of each item hit-tests back to that item (a clipped menu
    // would resolve to something else).
    layout.items.forEach((item, i) => {
      expect(layout.hitTestTexts[i]).toContain(item.text);
    });

    // Finish the real rename flow through the open menu.
    await page.getByRole('menuitem').filter({ hasText: 'Rename' }).click();
    const input = page.getByTestId('conversation-tab-rename-input');
    await expect(input).toBeVisible();
    await input.fill('Renamed In Place');
    await input.press('Enter');
    await expect(tabs.nth(1)).toContainText('Renamed In Place', { timeout: 10000 });
  });

  test('the tab ⋯ menu renders above the mobile session overlay (FR-12, AC-7)', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 390, height: 844 });
    await seedConversation(session.id, 'Second Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    // Mobile viewport: the chat opens through the full-screen overlay.
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });
    await page.getByTestId('conversation-tab-group').nth(1).getByTestId('conversation-tab-menu-btn').click();

    const menu = page.getByTestId('conversation-tab-menu');
    await expect(menu).toBeVisible();

    // The menu must be the topmost layer at its own centre: the overlay
    // backdrop (z-index 1200) must not cover it.
    const hit = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="conversation-tab-menu"]');
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return top?.closest('[data-testid="conversation-tab-menu"]') != null;
    });
    expect(hit).toBe(true);

    // The rename flow works through the overlay, proving clickability.
    await page.getByRole('menuitem').filter({ hasText: 'Rename' }).click();
    const input = page.getByTestId('conversation-tab-rename-input');
    await expect(input).toBeVisible();
    await input.fill('Overlay Renamed');
    await input.press('Enter');
    await expect(tabs.nth(1)).toContainText('Overlay Renamed', { timeout: 10000 });
  });

  test('delete removes the tab and promotes the remaining conversation (FR-12, FR-23, AC-7)', async ({ page }) => {
    await seedConversation(session.id, 'Deletable Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });

    const menuItems = await openTabMenu(page, 1);
    page.once('dialog', (dialog) => dialog.accept());
    await menuItems.filter({ hasText: 'Delete' }).click();

    // The tab disappears and the bar collapses (single conversation).
    await expect(page.getByTestId('conversation-tabs')).toHaveCount(0, { timeout: 10000 });

    const convs = await getConversations(session.id);
    expect(convs).toHaveLength(1);
    expect(convs[0].isActive).toBe(true);
  });

  test('delete is cancelled when confirmation is dismissed', async ({ page }) => {
    await seedConversation(session.id, 'Keep Conv');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const menuItems = await openTabMenu(page, 1);
    page.once('dialog', (dialog) => dialog.dismiss());
    await menuItems.filter({ hasText: 'Delete' }).click();

    await expect(page.getByTestId('conversation-tab')).toHaveCount(2, { timeout: 10000 });
    expect(await getConversations(session.id)).toHaveLength(2);
  });

  test('cannot delete conversation while session is running', async () => {
    const conv2 = await seedConversation(session.id, 'Cannot Delete');

    const convs = await getConversations(session.id);
    const inactiveConv = convs.find((c: any) => !c.isActive);

    await updateSessionStatus(session.id, 'running');

    const response = await deleteConversationRaw(
      session.id,
      inactiveConv?.id || conv2.id
    );
    expect(response.status).toBe(400);

    const error = await response.json();
    expect(error.error).toContain('running');
  });
});

test.describe('Conversation Forking (API + tab glyphs)', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Fork Test', '/tmp/test');
    // Use session with messages for branching (need turn-final messages to branch from)
    session = await seedSessionWithMessages(project.id, {
      prompt: 'Test branch from here',
      name: 'Branch Test Session',
    });
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('creating a prompt-free branch via API records fork metadata', async () => {
    const initialConvs = await getConversations(session.id);
    const conv1 = initialConvs[0];

    const messages = await getConversationMessages(session.id, conv1.id);
    expect(messages.length).toBeGreaterThan(0);

    const finalAssistant = [...messages].reverse().find((m: any) => m.role === 'assistant');
    expect(finalAssistant).toBeTruthy();

    const branchConv = await forkViaApi(session.id, conv1.id, finalAssistant.id);

    expect(branchConv).toBeTruthy();
    expect(branchConv.parentConversationId).toBe(conv1.id);
    expect(branchConv.branchFromMessageId).toBe(finalAssistant.id);
    // forkMode is immutable and recorded: native when the SDK transcript is
    // available, replay when forking degrades to the conversation transcript.
    expect(['native', 'replay']).toContain(branchConv.forkMode);
    if (branchConv.forkMode === 'replay') {
      expect(branchConv.forkModeReason).toBeTruthy();
    }

    const convs = await getConversations(session.id);
    expect(convs.length).toBeGreaterThanOrEqual(2);
  });

  test('forked conversation shows branch and replay glyphs on its tab (FR-11, FR-28, FR-30, AC-17, AC-18)', async ({ page }) => {
    const initialConvs = await getConversations(session.id);
    const conv1 = initialConvs[0];
    const messages = await getConversationMessages(session.id, conv1.id);
    const finalAssistant = [...messages].reverse().find((m: any) => m.role === 'assistant');

    const branchConv = await forkViaApi(session.id, conv1.id, finalAssistant!.id);
    await updateSessionStatus(session.id, 'waiting');

    // View the ROOT conversation so the fork is a second tab.
    await switchConversation(session.id, conv1.id);

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(2, { timeout: 10000 });
    const forkTab = tabs.nth(1);
    // Every fork carries the branch glyph.
    await expect(forkTab.getByTestId('conversation-tab-branch-icon')).toBeVisible();
    // A degraded (replay) fork additionally carries the amber replay glyph
    // whose tooltip explains the degradation, including the recorded reason.
    if (branchConv.forkMode === 'replay') {
      const replayGlyph = forkTab.getByTestId('conversation-tab-replay-icon');
      await expect(replayGlyph).toBeVisible();
      const tooltip = await replayGlyph.getAttribute('title');
      expect(tooltip).toContain("Continues from a conversation transcript — the agent doesn't have the original tool history.");
      expect(tooltip).toContain(branchConv.forkModeReason);
    }
  });

  test('cannot branch while session is running', async ({ page }) => {
    await updateSessionStatus(session.id, 'running');

    await navigateAndWait(page, `/sessions/${session.id}/summary`);
    await openSessionOverlay(page);

    const tabs = page.getByTestId('conversation-tab');
    await expect(tabs).toHaveCount(0, { timeout: 10000 });

    const initialConvs = await getConversations(session.id);
    const conv1 = initialConvs[0];
    const messages = await getConversationMessages(session.id, conv1.id);
    const finalAssistant = [...messages].reverse().find((m: any) => m.role === 'assistant');
    const response = await forkViaApiRaw(session.id, conv1.id, finalAssistant?.id);
    expect(response.status).toBe(400);
  });
});

test.describe('Per-Conversation Token Tracking', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Token Test', '/tmp/test');
    session = await seedSession(project.id, {
      prompt: 'Test token tracking',
      name: 'Token Test Session',
      startImmediately: false,
    });
    await waitForSessionToExist(session.id);
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('new conversation starts with zero tokens', async () => {
    const newConv = await seedConversation(session.id, 'Zero Token Conv');

    const convs = await getConversations(session.id);
    const created = convs.find((c: any) => c.id === newConv.id);

    expect(created).toBeTruthy();
    expect(created.inputTokens).toBe(0);
    expect(created.outputTokens).toBe(0);
  });

  test('different conversations track independent token counts', async () => {
    const convs = await getConversations(session.id);

    // Conversations should have token tracking fields
    expect(convs[0]).toHaveProperty('inputTokens');
    expect(convs[0]).toHaveProperty('outputTokens');

    // Create a second conversation
    await seedConversation(session.id, 'Second Conv');
    const allConvs = await getConversations(session.id);
    expect(allConvs).toHaveLength(2);

    // Each conversation has independent token fields
    for (const conv of allConvs) {
      expect(conv).toHaveProperty('inputTokens');
      expect(conv).toHaveProperty('outputTokens');
      expect(typeof conv.inputTokens).toBe('number');
      expect(typeof conv.outputTokens).toBe('number');
    }
  });
});

test.describe('Per-Conversation Summaries', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Summary Test', '/tmp/test');
    session = await seedSession(project.id, {
      prompt: 'Test conversation summaries',
      name: 'Summary Test Session',
      startImmediately: false,
    });
    await waitForSessionToExist(session.id);
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('new conversation has null summary', async () => {
    const newConv = await seedConversation(session.id, 'No Summary Conv');

    const convs = await getConversations(session.id);
    const created = convs.find((c: any) => c.id === newConv.id);

    expect(created).toBeTruthy();
    expect(created.summary).toBeNull();
    expect(created.summaryGeneratedAt).toBeNull();
  });

});

test.describe('Conversation Deletion (API)', () => {
  test.describe.configure({ timeout: 60000 });

  let project: any;
  let session: any;

  test.beforeEach(async () => {
    project = await seedProject('Conv Delete Test', '/tmp/test');
    session = await seedSession(project.id, {
      prompt: 'Test conversation deletion',
      name: 'Delete Test Session',
      startImmediately: false,
    });
    await waitForSessionToExist(session.id);
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  test('can delete inactive conversation via API', async () => {
    // Create a second conversation (becomes active)
    const conv2 = await seedConversation(session.id, 'To Delete');

    const convsBefore = await getConversations(session.id);
    expect(convsBefore).toHaveLength(2);

    // The initial conversation is now inactive, delete it
    const inactiveConv = convsBefore.find((c: any) => !c.isActive);
    expect(inactiveConv).toBeTruthy();

    await deleteConversation(session.id, inactiveConv.id);

    const convsAfter = await getConversations(session.id);
    expect(convsAfter).toHaveLength(1);
    expect(convsAfter[0].id).toBe(conv2.id);
  });

  test('deleting active conversation auto-activates another', async () => {
    // Create a second conversation (becomes active)
    const conv2 = await seedConversation(session.id, 'Active To Delete');

    const convsBefore = await getConversations(session.id);
    expect(convsBefore).toHaveLength(2);

    // conv2 is active - delete it
    await deleteConversation(session.id, conv2.id);

    const convsAfter = await getConversations(session.id);
    expect(convsAfter).toHaveLength(1);
    expect(convsAfter[0].isActive).toBe(true);
  });
});
