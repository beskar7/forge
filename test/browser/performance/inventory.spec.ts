import type { Page } from '@playwright/test';

import { expect, expectAccessible, test } from '../fixtures.js';
import { hosts, kube } from '../kube.js';

test.use({ user: 'vera' });

/** Reports how long the main thread was blocked, and the longest block. */
async function watchBlocking(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { blocked: number[] };
    w.blocked = [];
    new PerformanceObserver((l) =>
      l.getEntries().forEach((e) => w.blocked.push(e.duration)),
    ).observe({ type: 'longtask', buffered: true });
  });
}

/** No measurement may exceed these; docs/performance.md has the usual values. */
const BUDGET = { ms: 5000, longest: 500, nodes: 8000 };

async function report(page: Page, what: string, ms: number): Promise<void> {
  const s = await page.evaluate(() => {
    const w = window as unknown as { blocked: number[] };
    const all = w.blocked.splice(0);
    const bytes = performance
      .getEntriesByType('resource')
      .reduce((n, r) => n + (r as PerformanceResourceTiming).transferSize, 0);
    const heap = (performance as unknown as { memory: { usedJSHeapSize: number } }).memory;
    return {
      longest: Math.max(0, ...all),
      nodes: document.querySelectorAll('*').length,
      bytes,
      heap: heap.usedJSHeapSize,
    };
  });
  console.log(
    `${what.padEnd(34)} ${Math.round(ms).toString().padStart(6)} ms, longest block ${Math.round(s.longest)} ms, ` +
      `${s.nodes} elements, ${Math.round(s.bytes / 1024)} KiB loaded, heap ${Math.round(s.heap / 1048576)} MiB`,
  );
  expect.soft(ms, `${what}: time`).toBeLessThan(BUDGET.ms);
  expect.soft(s.longest, `${what}: longest block`).toBeLessThan(BUDGET.longest);
  expect.soft(s.nodes, `${what}: elements`).toBeLessThan(BUDGET.nodes);
}

const PAGES: { path: string; shows: string | RegExp }[] = [
  { path: '/overview', shows: /1,?00\d/ },
  { path: '/hosts', shows: 'site-00-h000' },
  { path: '/pools', shows: 'pool-site-00-c00' },
  { path: '/machines', shows: 'site-00-c00-m0' },
  { path: '/templates', shows: 'site-00-c00-workers' },
  { path: '/clusters', shows: 'site-00-c00' },
  { path: '/clusters/site-05/site-05-c05', shows: 'site-05-c05-m3' },
  { path: '/hosts/site-05/site-05-h055', shows: 'site-05-c05-m5' },
  { path: '/pools/pool-site-05-c05', shows: 'site-05' },
  { path: '/diagnostics', shows: 'BMCUnreachable' },
];

for (const { path, shows } of PAGES) {
  test(`opens ${path}`, async ({ page }) => {
    await watchBlocking(page);
    const start = Date.now();
    await page.goto(path);
    await expect(page.getByRole('main').getByText(shows).first()).toBeVisible({ timeout: 60_000 });
    const ms = Date.now() - start;
    await page.waitForTimeout(1500);
    await report(page, path, ms);
  });
}

test('opens the events', async ({ page }) => {
  await watchBlocking(page);
  await page.goto('/diagnostics');
  const tab = page.getByRole('tab', { name: 'Events' });
  await expect(tab).toBeVisible({ timeout: 60_000 });
  const start = Date.now();
  await tab.click();
  // Only the large inventory has this host.
  await expect(
    page
      .getByRole('tabpanel')
      .getByText(/site-0\d-h\d{3}/)
      .first(),
  ).toBeVisible({
    timeout: 60_000,
  });
  const ms = Date.now() - start;
  await page.waitForTimeout(1500);
  await report(page, '1,000 events', ms);
});

test('filters and sorts hosts', async ({ page }) => {
  await watchBlocking(page);
  await page.goto('/hosts');
  const main = page.getByRole('main');
  await expect(main.getByText('site-00-h000')).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => (window as unknown as { blocked: number[] }).blocked.splice(0));
  let start = Date.now();
  await main.getByRole('searchbox').fill('site-07-h042');
  await expect(main.getByText('site-00-h000')).toHaveCount(0);
  await expect(main.getByRole('link', { name: 'site-07-h042' })).toBeVisible();
  await report(page, 'filter to one host', Date.now() - start);
  start = Date.now();
  await main.getByRole('searchbox').fill('');
  await expect(main.getByText('site-00-h000')).toBeVisible();
  await report(page, 'clear the filter', Date.now() - start);
  await expectAccessible(page);
  await page.evaluate(() => (window as unknown as { blocked: number[] }).blocked.splice(0));
  start = Date.now();
  await main.getByRole('button', { name: 'Show more' }).click();
  await expect(main.getByRole('row')).toHaveCount(401);
  await report(page, 'show 200 more', Date.now() - start);
  start = Date.now();
  await main.getByRole('button', { name: 'Name', exact: true }).click();
  await expect(main.locator('th[aria-sort=descending]')).toBeVisible();
  await report(page, 'sort the other way', Date.now() - start);
});

test('shows a burst of changes', async ({ page }) => {
  await watchBlocking(page);
  await page.goto('/hosts');
  const main = page.getByRole('main');
  await expect(main.getByText('site-00-h000')).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(1500);
  await page.evaluate(() => (window as unknown as { blocked: number[] }).blocked.splice(0));
  const start = Date.now();
  const names = Array.from({ length: 100 }, (_, i) => `site-00-h${String(i).padStart(3, '0')}`);
  await Promise.all(
    names.map((n) => kube.patchStatus(hosts('site-00'), n, { state: 'Maintenance' })),
  );
  await expect
    .poll(() => main.getByRole('cell', { name: 'Maintenance' }).count(), { timeout: 60_000 })
    .toBeGreaterThan(0);
  await page.waitForTimeout(1000);
  await report(page, '100 hosts change at once', Date.now() - start);
});
