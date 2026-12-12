import { defineConfig, devices } from '@playwright/test';

import { stack } from './stack.js';

const ci = !!process.env['CI'];

export default defineConfig({
  testDir: 'tests',
  globalSetup: './sign-in.ts',
  forbidOnly: ci,
  // A page test checks up to 20 views, which takes a CI machine over 30 seconds.
  timeout: ci ? 90_000 : 30_000,
  // A test that passes only on the second try still fails the run.
  retries: 0,
  workers: 3,
  fullyParallel: true,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: stack.url,
    // The edge has a throwaway certificate.
    ignoreHTTPSErrors: true,
    locale: 'en-GB',
    timezoneId: 'UTC',
    screenshot: ci ? 'off' : 'only-on-failure',
    // Traces hold passwords and cookies, if only of a throwaway stack: they
    // stay on the machine of whoever runs the tests.
    trace: ci ? 'off' : 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'] },
    { name: 'firefox', use: devices['Desktop Firefox'] },
    // No screenshots: see tests/pages.spec.ts.
    { name: 'webkit', use: { ...devices['Desktop Safari'], screenshot: 'off' } },
  ],
});
