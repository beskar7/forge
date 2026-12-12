import { request, type APIRequestContext } from '@playwright/test';

import { expect, sessionOf, test } from '../fixtures.js';
import { stack, type User } from '../stack.js';

const B7 = 'infrastructure.cluster.x-k8s.io';
const LISTS = [
  { group: B7, kind: 'PhysicalHost' },
  { group: B7, kind: 'Beskar7Machine' },
  { group: 'cluster.x-k8s.io', kind: 'Cluster' },
  { group: 'cluster.x-k8s.io', kind: 'Machine' },
];

/** Everything the overview and the problems page load, page by page. */
async function openConsole(ctx: APIRequestContext, headers: Record<string, string>) {
  await Promise.all(
    LISTS.map(async (kind) => {
      let next = '';
      let items = 0;
      do {
        const res = await ctx.post('/forge.v1alpha1.ResourceService/List', {
          headers,
          data: { kind, limit: '500', continue: next },
        });
        expect(res.status(), await res.text().then((t) => t.slice(0, 200))).toBe(200);
        const body = (await res.json()) as { items: unknown[]; continue?: string };
        items += body.items.length;
        next = body.continue ?? '';
      } while (next);
      expect(items).toBeGreaterThanOrEqual(100);
    }),
  );
}

for (const size of [1, 5, 10, 15]) {
  test(`${size} users open the console at once`, async () => {
    const users = Array.from({ length: size }, (_, i) => `crowd-${String(i).padStart(2, '0')}`);
    const ready = await Promise.all(
      users.map(async (u) => {
        const ctx = await request.newContext({
          baseURL: stack.url,
          ignoreHTTPSErrors: true,
          storageState: sessionOf(u as User),
        });
        const { csrfToken } = (await (await ctx.get('/auth/session')).json()) as {
          csrfToken: string;
        };
        return { ctx, headers: { Origin: stack.url, 'X-Forge-CSRF': csrfToken } };
      }),
    );
    const times = await Promise.all(
      ready.map(async ({ ctx, headers }) => {
        const start = Date.now();
        await openConsole(ctx, headers);
        return Date.now() - start;
      }),
    );
    await Promise.all(ready.map(({ ctx }) => ctx.dispose()));
    expect(Math.max(...times)).toBeLessThan(15_000);
    console.log(`${size} users: slowest has everything after ${Math.max(...times)} ms`);
  });
}
