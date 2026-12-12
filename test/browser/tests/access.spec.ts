import { expect, test } from '../fixtures.js';
import { host, hosts, kube } from '../kube.js';
import { stack } from '../stack.js';

test.describe('a viewer', () => {
  test.use({ user: 'vera' });

  test('sees the fleet but is offered no changes', async ({ page }) => {
    await page.goto('/hosts/metal/spare-01');
    await expect(
      page.getByText('You are not permitted to change or delete this host.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete' })).toBeDisabled();
    await page.getByRole('tab', { name: 'YAML' }).click();
    await expect(
      page.getByText('Read only: you are not permitted to update this object.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  });
});

test.describe('a user of one namespace', () => {
  // The lists across all namespaces are refused, and the browser logs that.
  test.use({ user: 'tessa', expectedErrors: [/status of 403/] });

  test('is told what is refused and works in the own namespace', async ({ page }) => {
    await page.goto('/hosts');
    await expect(page.getByRole('alert').first()).toContainText('could not be loaded');
    const filter = page.getByLabel('Namespace', { exact: true });
    await filter.fill('team-a');
    await filter.press('Enter');
    await expect(page.getByRole('link', { name: 'edge-01' })).toBeVisible();
    await filter.fill('metal');
    await filter.press('Enter');
    await expect(page.getByRole('link', { name: 'edge-01' })).toHaveCount(0);
    await expect(page.getByRole('alert').first()).toContainText('could not be loaded');
    await page.goto('/hosts/metal/spare-01');
    await expect(page.getByRole('alert').first()).toContainText('could not be loaded');
    await expect(page.getByText('spare-01.bmc.example.test')).toHaveCount(0);
  });
});

// The console only hides what the gateway refuses anyway.
test.describe('direct calls to the gateway', () => {
  test.use({ user: 'vera' });
  const KIND = { group: 'infrastructure.cluster.x-k8s.io', kind: 'PhysicalHost' };

  test('are refused without the CSRF token, from other origins and without the right', async ({
    page,
  }) => {
    const session = await page.request.get('/auth/session');
    const { csrfToken: token } = (await session.json()) as { csrfToken: string };
    expect(token).toBeTruthy();
    const { uid, resourceVersion } = (await kube.get(hosts('metal'), 'spare-02')).metadata;
    const remove = {
      ref: { kind: KIND, namespace: 'metal', name: 'spare-02', uid },
      resourceVersion,
    };
    const call = (headers: Record<string, string>, method = 'Delete', data: unknown = remove) =>
      page.request.post(`/forge.v1alpha1.ResourceService/${method}`, { headers, data });
    const good = { Origin: stack.url, 'X-Forge-CSRF': token };

    expect((await call({ Origin: stack.url })).status()).toBe(403);
    expect((await call({ ...good, Origin: 'https://evil.example.test' })).status()).toBe(403);
    const denied = await call(good);
    expect(denied.status()).toBe(403);
    expect(await denied.text()).toContain('permission_denied');
    // Headers that would name somebody else change nothing.
    const forged = await call({ ...good, 'Impersonate-User': 'admin', 'X-Remote-User': 'admin' });
    expect(forged.status()).toBe(403);
    // Not a kind Forge serves, whatever the user's rights are.
    const secret = await call(good, 'Get', {
      ref: { kind: { group: '', kind: 'Secret' }, namespace: 'metal', name: 'spare-02-bmc' },
    });
    expect(secret.ok()).toBe(false);
    expect(await kube.exists(hosts('metal'), 'spare-02')).toBe(true);
  });
});

test('text from the cluster is shown as text', async ({ page, unique }) => {
  const name = unique;
  const { obj, status } = host(name, 'Error');
  const evil = `<img src=x onerror="document.title='owned'"><script>document.title='owned'</script>`;
  await kube.create(hosts('scratch'), obj);
  try {
    await kube.patchStatus(hosts('scratch'), name, { ...status, errorMessage: evil });
    await page.goto(`/hosts/scratch/${name}`);
    await expect(page.getByText(evil).first()).toBeVisible();
    await expect(page).not.toHaveTitle('owned');
    await expect(page.locator('main img')).toHaveCount(0);
  } finally {
    await kube.delete(hosts('scratch'), name);
  }
});
