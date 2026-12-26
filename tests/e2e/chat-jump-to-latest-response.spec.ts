import { test, expect, type Page } from '@playwright/test';
import { seedProject, seedSession, seedConversationHistory, seedUserMessage, seedAssistantMessage, cleanupCreatedResources, navigateAndWait, waitForSessionToExist, updateSessionStatus, waitForSessionStatus, openSessionOverlay } from './helpers';
import { API_READY } from './timeouts';

const start = 'LATEST_AGENT_RESPONSE_START';
let session: any;

test.beforeEach(async () => {
  const project = await seedProject('Jump to response', '/tmp/jump-response');
  session = await seedSession(project.id, { prompt: 'Prompt', name: 'Jump session' });
  await waitForSessionToExist(session.id);
  await updateSessionStatus(session.id, 'waiting');
  await waitForSessionStatus(session.id, 'waiting', API_READY);
  seedConversationHistory(session.id, 20);
  seedUserMessage(session.id, 'Follow-up before the long answer');
  seedAssistantMessage(session.id, `${start}\n\n${Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: A long response with enough text to occupy the viewport and verify the scroll position.`).join('\n\n')}\n\nLATEST_AGENT_RESPONSE_END`);
  seedUserMessage(session.id, `TRAILING_USER_MESSAGE after the latest agent response\n\n${Array.from({ length: 40 }, (_, i) => `Trailing paragraph ${i}: More text below the latest response to permit scrolling past it.`).join('\n\n')}`);
});
test.afterEach(async () => { await cleanupCreatedResources(); });

async function stable(read: () => Promise<number>) {
  await expect.poll(async () => {
    const first = await read();
    await new Promise(resolve => setTimeout(resolve, 100));
    return Math.abs(first - await read());
  }).toBeLessThan(1);
  return read();
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const body = document.querySelector('.overlay-body') as HTMLElement;
    const header = document.querySelector('.overlay-header') as HTMLElement;
    const assistants = document.querySelectorAll('[data-testid="message-assistant"]');
    const users = document.querySelectorAll('[data-testid="message-user"]');
    const rect = (el: Element) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; };
    return { latest: rect(assistants[assistants.length - 1]), previous: rect(assistants[assistants.length - 2]), trailing: rect(users[users.length - 1]), body: rect(body), bodyScroll: body.scrollTop, header: rect(header), pinnedTop: parseFloat(getComputedStyle(header).top), height: innerHeight, max: document.documentElement.scrollHeight - document.documentElement.clientHeight };
  });
}

test('embedded tablet jumps from below and above to the unobscured latest response', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 1024 });
  await navigateAndWait(page, `/sessions/${session.id}/chat`, { waitFor: '[data-testid="session-detail"][data-ready="true"]' });
  await expect(page.locator('.session-chat-content--embedded')).toBeVisible();
  await expect(page.locator('[data-testid="message-assistant"]').filter({ hasText: start })).toBeAttached();
  const read = () => page.evaluate(() => window.scrollY);
  await stable(read);
  for (const fromBottom of [true, false]) {
    await page.evaluate(bottom => window.scrollTo({ top: bottom ? document.documentElement.scrollHeight : 0, behavior: 'instant' }), fromBottom);
    const before = await stable(read);
    const initial = await measure(page);
    if (fromBottom) {
      expect(before).toBeGreaterThanOrEqual(initial.max - 2);
      expect(initial.latest.bottom).toBeLessThanOrEqual(0);
    } else expect(initial.latest.top).toBeGreaterThanOrEqual(initial.height);
    await page.locator('.session-chat-content--embedded .scroll-to-claude-btn').click();
    const after = await stable(read);
    const result = await measure(page);
    if (fromBottom) expect(after).toBeLessThan(before);
    expect(Math.abs(result.header.top - result.pinnedTop)).toBeLessThan(2);
    expect(result.latest.top).toBeGreaterThanOrEqual(result.header.bottom - 2);
    expect(result.latest.top).toBeLessThanOrEqual(result.header.bottom + 24);
    expect(result.trailing.top).toBeGreaterThanOrEqual(result.height);
    expect(result.previous.bottom).toBeLessThanOrEqual(result.header.bottom + 2);
    expect(result.bodyScroll).toBe(0);
  }
});

test('phone overlay scrolls its own container to the latest response', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await navigateAndWait(page, `/sessions/${session.id}`, { waitFor: '.session-detail' });
  const overlay = await openSessionOverlay(page);
  await expect(overlay.locator('[data-testid="message-assistant"]').filter({ hasText: start })).toBeAttached();
  const body = overlay.locator('.overlay-body');
  const read = () => body.evaluate(el => el.scrollTop);
  await stable(read);
  await body.evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));
  const before = await stable(read);
  const documentBefore = await page.evaluate(() => window.scrollY);
  expect((await measure(page)).latest.top).toBeLessThan((await measure(page)).body.top);
  await overlay.locator('.scroll-to-claude-btn').click();
  const after = await stable(read);
  const result = await measure(page);
  expect(after).toBeLessThan(before);
  expect(result.latest.top - result.body.top).toBeGreaterThanOrEqual(-2);
  expect(result.latest.top - result.body.top).toBeLessThanOrEqual(24);
  expect(result.trailing.top).toBeGreaterThanOrEqual(result.body.bottom);
  expect(result.previous.bottom).toBeLessThanOrEqual(result.body.top + 2);
  expect(await page.evaluate(() => window.scrollY)).toBe(documentBefore);
});
