import type { Page } from '@playwright/test';

import { expect, expectAccessible, test } from '../fixtures.js';
import { kube, secrets } from '../kube.js';

// The Users page (ADR-0024): local accounts and who has which Forge profile.

const accountFile = async (): Promise<string> =>
  Buffer.from((await kube.get(secrets('forge'), 'accounts')).data['accounts.yaml'], 'base64').toString();

/**
 * Makes a change to the accounts. They share one Secret, so a change that
 * crosses one of another worker is refused, as it must be, and made again.
 */
async function save(page: Page, change: () => Promise<void>): Promise<void> {
  const saved = page.locator('#accounts-notice');
  for (let i = 0; i < 5; i++) {
    await change();
    await expect(saved.or(page.locator('#accounts-conflict'))).toBeVisible();
    if (await saved.isVisible()) {
      return;
    }
  }
  throw new Error('the accounts kept changing');
}

test.describe('an access manager', () => {
  test.use({ user: 'ada', expectedErrors: [/status of 409/] });

  test('adds, disables and deletes a local account', async ({ page, unique }) => {
    // scripts/browser-tests.sh looks for the marker in the gateway's log.
    const password = `pw-leak-marker-${unique}`;
    const answers: string[] = [];
    page.on('response', async (r) => {
      if (r.url().includes('/forge.v1alpha1.') && !r.url().endsWith('/Watch')) {
        answers.push(await r.text().catch(() => ''));
      }
    });
    await page.goto('/users');
    const form = page.locator('form');
    const row = page.getByRole('row').filter({ hasText: unique });

    await save(page, async () => {
      await page.getByRole('button', { name: 'Add account' }).first().click();
      await page.locator('#acc-username').fill(unique);
      await page.locator('#acc-groups').fill('viewers');
      await page.locator('#acc-password').fill(password);
      await page.locator('#acc-confirm').fill(password);
      await expectAccessible(page);
      await form.getByRole('button', { name: 'Add account' }).click();
    });
    await expect(row).toContainText('Enabled');
    const file = await accountFile();
    expect(file).toContain(unique);
    expect(file).not.toContain(password);

    await save(page, async () => {
      await page.getByRole('button', { name: `Edit ${unique}` }).click();
      await page.locator('#acc-disabled').check();
      await form.getByRole('button', { name: 'Save' }).click();
    });
    await expect(row).toContainText('Disabled');

    await save(page, async () => {
      await page.getByRole('button', { name: `Delete ${unique}` }).click();
      await expect(form).toContainText('can no longer sign in');
      await form.getByRole('button', { name: `Delete ${unique}` }).click();
    });
    await expect(row).toHaveCount(0);
    expect(await accountFile()).not.toContain(unique);

    // Neither the password nor any hash comes back to the browser.
    expect(answers.join('\n')).toContain(unique);
    expect(answers.join('\n')).not.toContain(password);
    expect(answers.join('\n')).not.toContain('argon2id');
  });

  test('cannot delete the own account', async ({ page }) => {
    await page.goto('/users');
    await expect(page.getByRole('button', { name: 'Delete ada' })).toBeDisabled();
  });

  test('grants a profile in one namespace and revokes it', async ({ page, unique }) => {
    const bindings = '/apis/rbac.authorization.k8s.io/v1/namespaces/scratch/rolebindings';
    const granted = async () =>
      ((await kube.get(bindings, '')).items as { subjects?: { name: string }[] }[]).filter((b) =>
        b.subjects?.some((s) => s.name === `forge:${unique}`),
      ).length;
    await page.goto('/users');
    await page.getByRole('tab', { name: 'Access' }).click();
    await page.getByRole('button', { name: 'Grant access' }).click();
    await page.locator('#grant-profile').selectOption('viewer');
    await page.locator('#grant-name').fill(unique);
    await page.locator('#grant-namespace').fill('scratch');
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(page.locator('#grant-preview')).toContainText(`forge:${unique}`);
    await expectAccessible(page);
    expect(await granted()).toBe(0);
    await page.getByRole('button', { name: 'Grant', exact: true }).click();
    const row = page.getByRole('row').filter({ hasText: unique });
    await expect(row).toContainText('scratch');
    expect(await granted()).toBe(1);

    await page.getByRole('button', { name: `Revoke viewer from forge:${unique}` }).click();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Revoke', exact: true }).click();
    await expect(row).toHaveCount(0);
    expect(await granted()).toBe(0);
  });
});

test('an operator is not offered accounts or access', async ({ page }) => {
  await page.goto('/users');
  await expect(page.getByText('Not permitted')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add account' })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Access' }).click();
  await expect(page.getByText('Not permitted')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Grant access' })).toHaveCount(0);
});
