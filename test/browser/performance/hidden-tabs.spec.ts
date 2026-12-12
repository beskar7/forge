import type { Page } from '@playwright/test';

import { expect, test } from '../fixtures.js';

test.use({ user: 'vera' });

/** Headless tabs never count as hidden, so this says so for them. */
async function show(page: Page, state: 'visible' | 'hidden'): Promise<void> {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// The test edge speaks HTTP/1.1, where a browser opens six connections to a
// host and one page holds three or more of them.
test('tabs out of sight leave the connections to the others', async ({ context }) => {
  test.setTimeout(240_000); // each tab is out of sight for 30 seconds
  const tabs: Page[] = [];
  const open = new Map<Page, number>();
  for (let i = 0; i < 3; i++) {
    const page = await context.newPage();
    const watch = (url: string) => url.endsWith('/Watch');
    open.set(page, 0);
    page.on('request', (r) => watch(r.url()) && open.set(page, open.get(page)! + 1));
    const ended = (r: { url(): string }) => watch(r.url()) && open.set(page, open.get(page)! - 1);
    page.on('requestfailed', ended);
    page.on('requestfinished', ended);
    await page.goto('/hosts');
    await expect(page.getByRole('main').getByText('site-00-h000')).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => open.get(page)).toBeGreaterThan(0);
    await show(page, 'hidden');
    await expect.poll(() => open.get(page), { timeout: 40_000 }).toBe(0);
    tabs.push(page);
  }
  await show(tabs[0], 'visible');
  await expect.poll(() => open.get(tabs[0])).toBeGreaterThan(0);
  await expect(tabs[0].getByText('Live', { exact: true }).first()).toBeVisible();
});
