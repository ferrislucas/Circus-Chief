import { test, expect, type Locator, type Page, type Route } from '@playwright/test';
import { cleanupCreatedResources, seedProject } from './helpers';

/**
 * Provider usage dialog scrolling on a small device.
 *
 * The battery trigger in the top nav is the token usage indicator; it opens the
 * "Provider usage" dialog (ProviderAllowanceIndicators.vue). This modal is the
 * one place the app shows per-model token/credit usage, and with a realistic
 * number of providers its content is several times taller than a phone
 * viewport, so the dialog body scrolls.
 *
 * Reported bug: on a small device the user reads the dialog to its bottom edge,
 * and then cannot reliably get back to the top to press close. The mechanism is
 * scroll leakage: the dialog has no scroll containment of its own
 * (`overscroll-behavior` unset, no body scroll lock while it is open, backdrop
 * not scrollable), so once the dialog's internal scroll bottoms out the same
 * gesture chains into the document behind the dimmed backdrop. The page jumps
 * behind the open modal, which is the reported "unable to scroll the modal
 * back to the top to close it" experience. A position:fixed dialog is not
 * moved by document scroll. These tests pin the containment contract that
 * prevents it.
 */

const snapshots = Array.from({ length: 10 }, (_, i) =>
  allowanceSnapshot(`usage-dialog-scroll-${i}`, `Provider ${i + 1} for dialog scroll`, i));

function allowanceSnapshot(providerId: string, providerName: string, lastUsedAt: number) {
  return {
    providerId,
    providerName,
    providerKind: 'openai',
    status: 'warning',
    allowances: Array.from({ length: 3 }, (_, w) => ({
      key: `window-${w}`,
      label: `Requests window ${w + 1} of three long-labeled allowance rows`,
      remaining: 40 + w, limit: 100, remainingPercent: 40 + w,
      unit: 'requests', resetsAt: 1_800_000_000_000,
    })),
    source: 'provider', updatedAt: 1_799_999_000_000 + lastUsedAt,
    staleAt: 1_800_001_000_000, lastUsedAt, unavailableReason: null,
  };
}

test.describe('Provider usage dialog scrolling on a small device', () => {
  // Serial matches the sibling allowance spec. cleanupCreatedResources deletes
  // only this worker's in-memory createdResources set, not every resource whose
  // name shares a prefix (that sweep is cleanupAll / cleanupAllBroadly).
  test.describe.configure({ mode: 'serial' });
  // Small-device viewport (below the 480px bottom-sheet breakpoint).
  test.use({ viewport: { width: 390, height: 667 } });

  test.beforeEach(async () => {
    await cleanupCreatedResources();
    // The Projects page behind the modal must be scrollable for scroll chaining
    // to have anywhere to leak into; seed enough cards to guarantee that even
    // on an otherwise empty test database (compact empty-project cards are
    // short, so a handful is not enough at 667px).
    for (let i = 0; i < 10; i++) {
      await seedProject(`Usage dialog scroll ${i}`, '/tmp/usage-dialog-scroll');
    }
  });

  test.afterEach(async () => {
    await cleanupCreatedResources();
  });

  async function openUsageDialog(page: Page) {
    // The REST contract is the full ProviderAllowanceListResponse envelope.
    await page.route('**/api/providers/allowances', (route: Route) => route.fulfill({
      json: { snapshots, activeProviderIds: [] },
    }));
    await page.goto('/');
    await expect(page.getByTestId('provider-allowance-indicators')).toBeVisible();

    // Wait for the seeded projects to actually render before measuring — the
    // projects fetch resolves after the header (and its indicators) mounts.
    await expect(page.locator('.project-name').filter({ hasText: 'Usage dialog scroll 0' }))
      .toBeVisible({ timeout: 15000 });

    // Precondition: the page behind the modal has somewhere to scroll.
    const pageScrollable = await page.evaluate(
      () => document.documentElement.scrollHeight > window.innerHeight,
    );
    expect(pageScrollable, 'precondition: page behind the dialog must be scrollable').toBe(true);

    await page.getByTestId('provider-allowance-trigger').click();
    const dialog = page.getByRole('dialog', { name: 'Provider usage' });
    await expect(dialog).toBeVisible();

    // Precondition: the dialog content is taller than the dialog (the
    // "modal tall enough to go past the bottom of the screen" scenario), so it
    // scrolls internally.
    const { scrollHeight, clientHeight } = await dialog.evaluate(
      (el: HTMLElement) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }),
    );
    expect(scrollHeight).toBeGreaterThan(clientHeight);
    return dialog;
  }

  async function wheelDialogToBottom(page: Page, dialog: Locator) {
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    // Wheel down in small ticks, stopping as soon as the dialog's internal
    // scroll bottoms out — like a user reading every provider to the end.
    // Deliberately minimal overshoot: a tick that crosses the boundary leaks
    // its remainder into the page behind, and this setup phase must not
    // exhaust the page's own scroll before the assertions below measure it.
    for (let i = 0; i < 100; i++) {
      const bottomed = await dialog.evaluate(
        (el: HTMLElement) => el.scrollTop + el.clientHeight >= el.scrollHeight,
      );
      if (bottomed) break;
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(20);
    }
    await expect.poll(() =>
      dialog.evaluate((el: HTMLElement) => el.scrollTop + el.clientHeight - el.scrollHeight),
    ).toBeGreaterThanOrEqual(0);
  }

  test('scrolling the tall usage dialog must not scroll the page behind it', async ({ page }) => {
    const dialog = await openUsageDialog(page);
    await wheelDialogToBottom(page, dialog);

    // Continuing the same downward gesture at the dialog's bottom edge must be
    // contained by the dialog. Today the gesture chains into the document and
    // the page jumps behind the open modal.
    const docTopBefore = await page.evaluate(() => document.documentElement.scrollTop);
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, 240);
    }
    const docTopAfter = await page.evaluate(() => document.documentElement.scrollTop);
    expect(docTopAfter, [
      'scrolling past the bottom edge of the usage dialog scrolled the page',
      `behind it (${docTopBefore} -> ${docTopAfter}); the dialog must contain the gesture`,
      '(no overscroll-behavior containment / body scroll lock while it is open).',
    ].join(' ')).toBe(docTopBefore);
  });

  test('usage dialog can be scrolled back to the top and closed after reading', async ({ page }) => {
    const dialog = await openUsageDialog(page);
    await wheelDialogToBottom(page, dialog);

    // Scroll back up through the dialog to its header.
    await page.mouse.move(
      (await dialog.boundingBox())!.x + 100,
      (await dialog.boundingBox())!.y + 100,
    );
    for (let i = 0; i < 40; i++) {
      await page.mouse.wheel(0, -300);
    }
    await expect.poll(() => dialog.evaluate((el: HTMLElement) => el.scrollTop)).toBe(0);

    // The upward gesture must not leave the page behind displaced either.
    await expect.poll(() =>
      page.evaluate(() => document.documentElement.scrollTop),
    ).toBe(0);

    const closeButton = dialog.getByRole('button', { name: 'Close provider usage' });
    await expect(closeButton).toBeVisible();
    await closeButton.click();
    await expect(dialog).toBeHidden();
  });

  test('wheeling the dimmed backdrop must not scroll the page behind the dialog', async ({ page }) => {
    const dialog = await openUsageDialog(page);
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    // Bottom sheet at 390×667 leaves a strip of dimmed backdrop above the dialog.
    const x = box!.x + box!.width / 2;
    const y = box!.y / 2;
    expect(y, 'hit point must sit in the strip above the dialog').toBeLessThan(box!.y);

    const topmostIsBackdrop = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y);
      return el?.matches('.dialog-backdrop') ?? false;
    }, { x, y });
    expect(topmostIsBackdrop, 'wheel target must be .dialog-backdrop, not the dialog').toBe(true);

    await page.mouse.move(x, y);
    const docTopBefore = await page.evaluate(() => document.documentElement.scrollTop);
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, 240);
    }
    const docTopAfter = await page.evaluate(() => document.documentElement.scrollTop);
    expect(docTopAfter, [
      'wheeling the dimmed backdrop scrolled the page behind the dialog',
      `(${docTopBefore} -> ${docTopAfter}); the backdrop must contain the gesture`,
    ].join(' ')).toBe(docTopBefore);
  });
});
