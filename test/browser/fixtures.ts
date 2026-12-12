import AxeBuilder from '@axe-core/playwright';
import {
  test as base,
  expect,
  type BrowserContextOptions,
  type Page,
  type Response,
} from '@playwright/test';

import { host, hosts, kube } from './kube.js';
import type { User } from './stack.js';

type StorageState = Exclude<BrowserContextOptions['storageState'], string | undefined>;

interface Options {
  /** Signed in as this user; null starts signed out. */
  user: User | null;
  /** Console messages this test provokes on purpose. */
  expectedErrors: RegExp[];
}

interface Fixtures {
  /** A name no other test uses. */
  unique: string;
  /** A free host in the scratch namespace, removed after the test. */
  scratchHost: string;
  noBrowserErrors: void;
}

/** The cookies sign-in.ts got for a user. */
export function sessionOf(user: User): StorageState {
  return (JSON.parse(process.env['FORGE_SESSIONS'] ?? '{}') as Record<User, StorageState>)[user];
}

// Optional kinds the API server of the test stack does not have.
const UNSERVED = ['KubeadmControlPlane', 'KairosControlPlane', 'ClusterClass'];

/** Whether the gateway said "not served" about a kind that really is not. */
function isUnserved(r: Response): boolean {
  const body = r.request().postData() ?? '';
  return (
    r.status() === 501 &&
    /ResourceService\/(List|Get)$/.test(r.url()) &&
    UNSERVED.some((k) => body.includes(`"${k}"`))
  );
}

export const test = base.extend<Options & Fixtures>({
  user: ['oscar', { option: true }],
  expectedErrors: [[], { option: true }],

  storageState: async ({ user }, use) => {
    await use(user ? sessionOf(user) : undefined);
  },

  // eslint-disable-next-line no-empty-pattern
  unique: async ({}, use, info) => {
    const id = Math.random().toString(36).slice(2, 8);
    await use(`${info.project.name}-${info.workerIndex}-${id}`);
  },

  scratchHost: async ({ unique }, use) => {
    const { obj, status } = host(unique);
    await kube.create(hosts('scratch'), obj);
    await kube.patchStatus(hosts('scratch'), unique, status);
    await use(unique);
    if (await kube.exists(hosts('scratch'), unique)) {
      await kube.delete(hosts('scratch'), unique);
    }
  },

  // Nothing may be blocked by the Content-Security-Policy, fail to load or
  // throw while a test runs.
  noBrowserErrors: [
    async ({ page, expectedErrors }, use) => {
      const seen: string[] = [];
      page.on('response', (r) => {
        if (r.status() >= 500 && !isUnserved(r)) {
          seen.push(`response: status of ${r.status()} (${r.url()})`);
        }
      });
      page.on('pageerror', (e) => seen.push(`exception: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error') {
          seen.push(`console: ${m.text()} (${m.location().url})`);
        }
      });
      await use();
      // The browser logs every 501 without saying what it was about; the
      // response handler above has reported the unexpected ones.
      const unserved = /^console: .*status of 501 /;
      // Chromium reports any change to the machine's network interfaces, such
      // as another container starting. The console reconnects.
      const machine = /net::ERR_NETWORK_CHANGED/;
      expect(
        seen.filter((s) => ![unserved, machine, ...expectedErrors].some((e) => e.test(s))),
        'errors in the browser console',
      ).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Fails on any WCAG 2.2 A or AA violation axe can find on the page as it is now. */
export async function expectAccessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'])
    .analyze();
  const found = violations.map((v) => ({
    rule: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.map((n) => `${n.target.join(' ')}: ${n.failureSummary?.split('\n')[1]?.trim()}`),
  }));
  expect.soft(found, 'accessibility violations').toEqual([]);
}

/** Fails when the page itself scrolls sideways; wide tables scroll in their own box. */
export async function expectNoOverflow(page: Page): Promise<void> {
  const { excess, culprits } = await page.evaluate(() => {
    const root = document.documentElement;
    // Content that scrolls or is cut off inside a box of its own is fine.
    const contained = (e: Element): boolean => {
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== 'visible') {
          return true;
        }
      }
      return false;
    };
    return {
      excess: root.scrollWidth - root.clientWidth,
      culprits: [...document.querySelectorAll('body *')]
        .filter((e) => e.getBoundingClientRect().right > root.clientWidth + 1 && !contained(e))
        .slice(0, 5)
        .map((e) => `${e.tagName.toLowerCase()}.${e.className}`),
    };
  });
  expect.soft(excess, `wider than the viewport: ${culprits.join(', ')}`).toBeLessThanOrEqual(0);
}
