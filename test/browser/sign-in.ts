import { request } from '@playwright/test';

import { stack, type User } from './stack.js';

/**
 * Signs every account in once for the whole run and hands the cookies to the
 * workers. Signing in per worker would run into the gateway's limits, since
 * Playwright starts a new worker after each failure.
 */
export default async function signInAll(): Promise<void> {
  const states: Partial<Record<User, unknown>> = {};
  for (const user of Object.keys(stack.passwords) as User[]) {
    const ctx = await request.newContext({ baseURL: stack.url, ignoreHTTPSErrors: true });
    const res = await ctx.post('/auth/local/login', {
      headers: { Origin: stack.url, 'X-Forge-Login': '1' },
      data: { username: user, password: stack.passwords[user] },
    });
    if (!res.ok()) {
      throw new Error(`sign in as ${user}: ${res.status()} ${await res.text()}`);
    }
    states[user] = await ctx.storageState();
    await ctx.dispose();
  }
  process.env['FORGE_SESSIONS'] = JSON.stringify(states);
}
