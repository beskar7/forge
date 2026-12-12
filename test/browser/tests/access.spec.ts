import { request, type APIResponse } from '@playwright/test';

import { expect, sessionOf, test } from '../fixtures.js';
import { host, hosts, kube, secrets } from '../kube.js';
import { stack, type User } from '../stack.js';

/** Calls the gateway as a script holding the user's cookie would. */
async function directCalls(user: User) {
  const ctx = await request.newContext({
    baseURL: stack.url,
    ignoreHTTPSErrors: true,
    storageState: sessionOf(user),
  });
  const { csrfToken } = (await (await ctx.get('/auth/session')).json()) as { csrfToken: string };
  expect(csrfToken).toBeTruthy();
  return {
    csrf: csrfToken,
    call: (method: string, data: unknown, headers: Record<string, string>) =>
      ctx.post(`/forge.v1alpha1.ResourceService/${method}`, { headers, data }),
    close: () => ctx.dispose(),
  };
}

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

// The console only hides what the gateway refuses anyway. Each refusal is
// checked by its reason, and the same call then succeeds without the flaw.
test('the gateway itself refuses forged and unauthorized calls', async ({ scratchHost }) => {
  const HOST = { group: 'infrastructure.cluster.x-k8s.io', kind: 'PhysicalHost' };
  const { uid, resourceVersion } = (await kube.get(hosts('scratch'), scratchHost)).metadata;
  const remove = {
    ref: { kind: HOST, namespace: 'scratch', name: scratchHost, uid },
    resourceVersion,
  };
  const oscar = await directCalls('oscar');
  const vera = await directCalls('vera');
  const refused = async (res: APIResponse, status: number, why: RegExp) => {
    expect(res.status()).toBe(status);
    expect(await res.text()).toMatch(why);
  };
  const good = { Origin: stack.url, 'X-Forge-CSRF': oscar.csrf };

  await refused(await oscar.call('Delete', remove, { Origin: stack.url }), 403, /CSRF token/);
  await refused(
    await oscar.call('Delete', remove, { ...good, 'X-Forge-CSRF': vera.csrf }),
    403,
    /CSRF token/,
  );
  await refused(
    await oscar.call('Delete', remove, { ...good, Origin: 'https://evil.example.test' }),
    403,
    /origin not allowed/,
  );

  // A viewer stays one, also when naming somebody who may.
  const viewer = { Origin: stack.url, 'X-Forge-CSRF': vera.csrf };
  const denied = /forge:vera.*cannot delete/;
  await refused(await vera.call('Delete', remove, viewer), 403, denied);
  const forged = {
    ...viewer,
    'Impersonate-User': 'forge:oscar',
    'Impersonate-Group': 'forge:infra-admins',
    'X-Remote-User': 'forge:oscar',
    'X-Forwarded-User': 'forge:oscar',
  };
  await refused(await vera.call('Delete', remove, forged), 403, denied);

  expect(await kube.exists(hosts('scratch'), scratchHost)).toBe(true);
  expect((await oscar.call('Delete', remove, good)).status()).toBe(200);
  expect(await kube.exists(hosts('scratch'), scratchHost)).toBe(false);
  await Promise.all([oscar.close(), vera.close()]);
});

test('a Secret stays unreadable for someone who may read it with kubectl', async ({ unique }) => {
  await kube.create(secrets('scratch'), {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name: unique },
    stringData: { password: 'do-not-show' },
  });
  const oscar = await directCalls('oscar');
  try {
    const kind = { group: '', kind: 'Secret' };
    const headers = { Origin: stack.url, 'X-Forge-CSRF': oscar.csrf };
    for (const [method, message] of [
      ['Get', { ref: { kind, namespace: 'scratch', name: unique } }],
      ['List', { kind, namespace: 'scratch' }],
    ] as const) {
      const res = await oscar.call(method, message, headers);
      expect(res.status()).toBe(400);
      const text = await res.text();
      // Forge's own answer, not the API server's: that one would allow it.
      expect(text).toMatch(/Secret is not available through Forge/);
      expect(text).not.toContain('do-not-show');
    }
  } finally {
    await oscar.close();
    await kube.delete(secrets('scratch'), unique);
  }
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
