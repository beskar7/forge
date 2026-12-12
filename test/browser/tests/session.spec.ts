import { expect, expectAccessible, test } from '../fixtures.js';
import { stack } from '../stack.js';

test.describe('signed out', () => {
  // The browser logs the gateway's refusals.
  test.use({ user: null, expectedErrors: [/status of 401/] });

  test('a deep link leads to sign-in and back, and signing out ends the session', async ({
    page,
    context,
  }) => {
    await page.goto('/hosts/metal/spare-01');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Username').fill('vera');
    await page.getByLabel('Password').fill('not the password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('alert')).toBeVisible();

    await page.getByLabel('Password').fill(stack.passwords.vera);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/hosts\/metal\/spare-01$/);
    await expect(page.getByRole('heading', { name: 'spare-01' })).toBeVisible();

    // Nothing that could be replayed is within a script's reach.
    const cookies = await context.cookies();
    const session = cookies.filter((c) => c.httpOnly);
    expect(session).toHaveLength(1);
    expect(session[0]).toMatchObject({ secure: true, path: '/' });
    expect(session[0].name).toMatch(/^__Host-/);
    const stored = await page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]),
    );
    expect(stored).not.toContain(session[0].value);
    expect(stored).not.toContain(stack.passwords.vera);

    await page.getByRole('button', { name: /^Account/ }).click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // The old cookie is worth nothing, also when put back.
    await context.addCookies(session);
    await page.goto('/hosts');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });
});

test.describe('a tab from before an upgrade', () => {
  // Firefox does not say what the logged error is.
  test.use({
    expectedErrors: [/status of 404|module script|imported module|ERROR JSHandle@object/i],
  });

  test('opens pages whose scripts are gone', async ({ page }) => {
    await page.goto('/overview');
    await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
    // The old files are gone until the page comes from the server again.
    let gone = true;
    await page.route('**/*.js', (r) =>
      gone ? r.fulfill({ status: 404, body: '' }) : r.continue(),
    );
    await page.route('**/clusters', (r) => {
      gone = false;
      return r.continue();
    });
    const menu = page.getByRole('navigation', { name: 'Main navigation' });
    await menu.getByRole('link', { name: 'Clusters' }).click();
    await expect(page.getByRole('heading', { name: 'Clusters', level: 1 })).toBeVisible();
    await expect(page).toHaveURL(/\/clusters$/);
    expect(gone).toBe(false);
  });

  for (const { what, missing, shows } of [
    { what: 'a page', missing: (named: boolean) => !named, shows: /could not be loaded/ },
    { what: 'the console', missing: (named: boolean) => named, shows: /has not started yet/ },
  ]) {
    test(`says so when the scripts of ${what} are missing`, async ({ page }) => {
      // The scripts that the first page names start the console.
      const html = await (await page.request.get('/')).text();
      await page.route('**/*.js', (r) =>
        missing(html.includes(new URL(r.request().url()).pathname.slice(1)))
          ? r.fulfill({ status: 404, body: '' })
          : r.continue(),
      );
      await page.goto('/hosts?q=worker-01');
      await expect(page.getByText(shows)).toBeVisible({ timeout: 10_000 });
      await expectAccessible(page);

      // Once the scripts are back, the page is the one that was asked for.
      await page.unroute('**/*.js');
      const again = page.getByRole('button', { name: 'Load again' });
      await ((await again.isVisible()) ? again.click() : page.reload());
      await expect(page.getByRole('link', { name: 'worker-01' })).toBeVisible();
      await expect(page).toHaveURL(/\/hosts\?q=worker-01$/);
    });
  }

  test.describe('signed out', () => {
    test.use({
      user: null,
      expectedErrors: [/status of (404|401)|module script|imported module|ERROR JSHandle@object/i],
    });

    test('a crafted link cannot lead to another site', async ({ page }) => {
      let left = false;
      await page.route(/^https?:\/\/evil/, (r) => {
        left = true;
        return r.fulfill({ status: 200, body: 'evil' });
      });
      await page.goto('/login?redirect=%2F(%2F%2Fevil.example');
      await page.getByLabel('Username').fill('vera');
      await page.getByLabel('Password').fill(stack.passwords.vera);
      let gone = true;
      await page.route('**/*.js', (r) =>
        gone ? r.fulfill({ status: 404, body: '' }) : r.continue(),
      );
      await page.route('**/', (r) => {
        gone = gone && r.request().resourceType() !== 'document';
        return r.continue();
      });
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
      expect(left).toBe(false);
    });
  });

  test('does not remember that a script was missing', async ({ page }) => {
    for (const path of ['/chunk-OTHERVERSION.js', '/logos/other.svg']) {
      const r = await page.request.get(path);
      expect(r.status()).toBe(404);
      expect(r.headers()['cache-control']).toBe('no-store');
      expect(r.headers()['x-content-type-options']).toBe('nosniff');
    }
  });
});

test('the theme follows the choice and survives a reload', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/overview');
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const light = await background();
  await page.getByRole('button', { name: 'Theme: system' }).click();
  await page.getByRole('button', { name: 'Theme: light' }).click();
  await expect(page.getByRole('button', { name: 'Theme: dark' })).toBeVisible();
  expect(await background()).not.toBe(light);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Theme: dark' })).toBeVisible();
  expect(await background()).not.toBe(light);
});

test('the namespace filter applies to every list and survives a reload', async ({ page }) => {
  await page.goto('/hosts');
  await expect(page.getByRole('link', { name: 'worker-01' })).toBeVisible();
  await page.getByLabel('Namespace', { exact: true }).selectOption('team-a');
  await expect(page.getByRole('link', { name: 'edge-01' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'worker-01' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('link', { name: 'edge-01' })).toBeVisible();
  await page.getByRole('link', { name: /^Clusters/ }).click();
  await expect(page.getByRole('heading', { name: 'Clusters', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'prod', exact: true })).toHaveCount(0);
});

test('the keyboard reaches every tab of a host', async ({ page }) => {
  await page.goto('/hosts/metal/worker-01');
  const tabs = page.getByRole('tab');
  await expect(tabs.first()).toBeVisible();
  await tabs.first().focus();
  for (let i = 1; i < (await tabs.count()); i++) {
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(i)).toBeFocused();
    await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'true');
  }
});
