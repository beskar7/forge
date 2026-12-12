import { defineConfig, devices } from '@playwright/test';

import base from './playwright.config.js';

/** Measurements: one at a time, so that they do not disturb each other. */
export default defineConfig({
  ...base,
  testDir: 'performance',
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  reporter: [['list']],
  projects: [{ name: 'chromium', use: devices['Desktop Chrome'] }],
});
