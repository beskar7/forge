import { expect, expectAccessible, expectNoOverflow, test } from '../fixtures.js';
import type { User } from '../stack.js';

// Every page, with data, in both themes and three sizes.
const PAGES: { path: string; shows: string; signedOut?: true; user?: User }[] = [
  { path: '/login', shows: 'Use the Forge account', signedOut: true },
  { path: '/no/such/page', shows: 'Page not found' },
  { path: '/overview', shows: 'connect to the BMC timed out' },
  { path: '/hosts', shows: 'worker-02' },
  { path: '/hosts/register', shows: 'Redfish address' },
  { path: '/hosts/metal/worker-01', shows: 'prod-workers-a1' },
  { path: '/hosts/metal/broken-01', shows: 'connect to the BMC timed out' },
  { path: '/pools', shows: 'general' },
  { path: '/pools/new', shows: 'Create a host pool' },
  { path: '/pools/general', shows: 'metal' },
  { path: '/machines', shows: 'prod-workers-a2' },
  { path: '/machines/metal/prod-workers-a2', shows: 'The image is being written' },
  { path: '/templates', shows: 'prod-workers' },
  { path: '/templates/new', shows: 'Create a machine template' },
  { path: '/templates/metal/prod-workers', shows: 'images.example.test' },
  { path: '/clusters', shows: 'prod' },
  { path: '/clusters/provision', shows: 'Provision a node' },
  { path: '/clusters/metal/prod', shows: 'prod-workers-a1' },
  { path: '/workspace', shows: 'YAML workspace' },
  { path: '/diagnostics', shows: 'BMCUnreachable' },
  { path: '/diagnostics/logs', shows: 'Reconciler error' },
  { path: '/configuration', shows: 'v0.17.0' },
  { path: '/users', shows: 'oscar', user: 'ada' },
];

const SIZES = [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
];

for (const { path, shows, signedOut, user } of PAGES) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test.describe(() => {
      if (signedOut) {
        test.use({ user: null, expectedErrors: [/status of 401/] });
      } else if (user) {
        test.use({ user });
      }
      test(`${path} is accessible and fits, ${colorScheme}`, async ({
        page,
        browserName,
      }, info) => {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
        await page.goto(path);
        const main = page.getByRole('main');
        await expect(main.getByText(shows).first()).toBeVisible();
        const check = async (view: string) => {
          // What could not be loaded; only the seeded host error is expected.
          const errors = main
            .getByRole('alert')
            .filter({ hasNotText: 'Controller reported an error' });
          await expect.soft(errors, `errors on ${view}`).toHaveCount(0);
          for (const size of SIZES) {
            await page.setViewportSize(size);
            await expectNoOverflow(page);
            await expectAccessible(page);
            // For people to look at, so not in CI, where nobody does and
            // Firefox at times never finishes them. In WebKit, Playwright adds
            // a stylesheet for each, which the Content-Security-Policy blocks
            // and the browser then logs.
            if (!process.env['CI'] && browserName !== 'webkit') {
              await info.attach(`${view} ${size.width}px`, {
                body: await page.screenshot({ fullPage: true }),
                contentType: 'image/png',
              });
            }
          }
        };
        const tabs = await main.getByRole('tab').all();
        if (!tabs.length) {
          await check('page');
        }
        for (const tab of tabs) {
          await tab.click();
          await expect(tab).toHaveAttribute('aria-selected', 'true');
          await expect(main.getByText(/^(Loading|Checking).*…$/)).toHaveCount(0);
          await check((await tab.textContent())!.trim());
        }
      });
    });
  }
}
