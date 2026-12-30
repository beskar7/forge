import { expect, test } from '../fixtures.js';

const POD = 'beskar7-controller-manager-7d9f-abcde';

test('an operator reads the log of a controller, without the secret in it', async ({ page }) => {
  await page.goto('/diagnostics');
  await page.getByRole('tab', { name: 'Components' }).click();
  await page.getByRole('link', { name: `Log of ${POD}` }).click();
  await expect(page).toHaveURL(/\/diagnostics\/logs\?namespace=capb7-system&deployment=.*&pod=/);
  const log = page.getByRole('region', { name: 'Log lines' });
  await expect(log.getByText('Reconciler error')).toBeVisible(); // Scrolled to the newest line.
  await expect(log.getByRole('listitem').last()).toHaveText(
    /^\s*[-0-9]+ [0-9:.]+ error Reconciler error .*error=connect to https:\/\/\[redacted\]@broken-01.*401 \{"Password":\[redacted\]/,
  );
  await expect(page.getByRole('main')).not.toContainText('planted-secret');
  await expect(page.getByText('500 lines of container manager')).toBeVisible();
  await expect(page.getByText('Treat it as confidential')).toBeVisible();

  await page.getByRole('searchbox', { name: 'Filter these lines' }).fill('broken-01');
  await expect(log.getByRole('listitem')).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Filter these lines' }).fill('');
  await page.getByRole('combobox', { name: 'Lines' }).selectOption('1000');
  await expect(page.getByText('701 lines of container manager')).toBeVisible();
  await page.getByRole('combobox', { name: 'Container run' }).selectOption('previous');
  await expect(log).toContainText('panic: runtime error');
  await expect(log).not.toContainText('Reconciler error');
});

// Not by a reload: WebKit on Linux runs out of connections while it closes the
// streams of the page before (R-11).
test('the address of a log leads to it', async ({ page }) => {
  await page.goto(
    `/diagnostics/logs?namespace=capb7-system&deployment=beskar7-controller-manager&pod=${POD}`,
  );
  await expect(
    page.getByRole('region', { name: 'Log lines' }).getByText('Reconciler error'),
  ).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Pod', exact: true })).toHaveValue(POD);
});

test.describe('without the right', () => {
  test.use({ user: 'ada' });
  test('Components says what is missing, and the page shows no log', async ({ page }) => {
    await page.goto('/diagnostics');
    await page.getByRole('tab', { name: 'Components' }).click();
    await expect(page.getByText(POD)).toBeVisible();
    await expect(page.getByText('with the logs role of the Forge chart')).toBeVisible();
    await expect(page.getByRole('link', { name: /^Log of/ })).toHaveCount(0);
    await page.goto('/diagnostics/logs');
    await expect(page.getByText('You may not read the logs of the controllers')).toBeVisible();
  });
});
