import { readFile } from 'node:fs/promises';

import type { Page } from '@playwright/test';

import { expect, expectAccessible, test } from '../fixtures.js';
import { deployments, events, hosts, kube, pools, secrets, templates } from '../kube.js';

const openTab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true }).click();

test('finds, filters and sorts hosts', async ({ page }) => {
  await page.goto('/hosts');
  await page.getByLabel('Namespace', { exact: true }).selectOption('metal');
  const rows = page.locator('tbody tr');
  await expect(rows).toHaveCount(6);
  await page.getByLabel('Search').fill('spare');
  await expect(rows).toHaveCount(2);
  await page.getByLabel('State').selectOption('Error');
  await expect(page.getByText('No hosts match the filters.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(rows).toHaveCount(6);
  const names = rows.locator('td:first-child');
  const order = ['broken-01', 'cp-01', 'spare-01', 'spare-02', 'worker-01', 'worker-02'];
  const header = page.getByRole('columnheader', { name: 'Name', exact: true });
  await expect(names).toHaveText(order);
  await expect(header).toHaveAttribute('aria-sort', 'ascending');
  await header.getByRole('button').click();
  await expect(names).toHaveText([...order].reverse());
  await expect(header).toHaveAttribute('aria-sort', 'descending');
});

test('shows changes made elsewhere without a reload', async ({ page, scratchHost }) => {
  await page.goto(`/hosts/scratch/${scratchHost}`);
  const head = page.getByRole('main').locator('header');
  await expect(head).toContainText('Available');
  await expect(head).toContainText('Live');
  await kube.patchStatus(hosts('scratch'), scratchHost, {
    state: 'Error',
    ready: false,
    errorMessage: 'the BMC refused the credentials',
  });
  await expect(head).toContainText('Error');
  await expect(page.getByText('the BMC refused the credentials').first()).toBeVisible();

  await page
    .getByRole('link', { name: /^Physical hosts/ })
    .first()
    .click();
  const row = page.getByRole('row').filter({ hasText: scratchHost });
  await expect(row).toContainText('Error');
  await kube.patchStatus(hosts('scratch'), scratchHost, { state: 'Available', errorMessage: null });
  await expect(row).toContainText('Available');
  await kube.delete(hosts('scratch'), scratchHost);
  await expect(row).toHaveCount(0);
});

test('streams events', async ({ page, unique }) => {
  await page.goto('/diagnostics');
  await openTab(page, 'Events');
  await expect(page.getByText('connect to the BMC timed out').first()).toBeVisible();
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  await kube.create(events('metal'), {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: unique },
    involvedObject: {
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHost',
      namespace: 'metal',
      name: 'spare-01',
    },
    type: 'Warning',
    reason: 'BrowserTest',
    message: `seen live ${unique}`,
    firstTimestamp: now,
    lastTimestamp: now,
  });
  await expect(page.getByText(`seen live ${unique}`)).toBeVisible();
  await kube.delete(events('metal'), unique);
});

test('registers a host without ever showing the password again', async ({ page, unique }) => {
  // scripts/browser-tests.sh looks for the marker in the gateway's log.
  const password = `pw-leak-marker-${unique}`;
  const answers: string[] = [];
  page.on('response', async (r) => {
    if (r.url().includes('/forge.v1alpha1.') && !r.url().endsWith('/Watch')) {
      answers.push(await r.text().catch(() => ''));
    }
  });
  await page.goto('/hosts/register');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.locator('[aria-invalid=true]').first()).toBeFocused();
  await expectAccessible(page);

  await page.locator('#namespace').selectOption('scratch');
  await page.locator('#name').fill(unique);
  await page.getByLabel('Redfish address').fill(`https://${unique}.bmc.example.test`);
  await page.getByLabel('Username').fill('admin');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('heading', { name: 'Review' })).toBeVisible();
  await expect(page.getByText('Entered (not shown)')).toBeVisible();
  await expect(page.getByText(password)).toHaveCount(0);
  await page.getByRole('button', { name: 'Register host' }).click();
  await expect(page).toHaveURL(new RegExp(`/hosts/scratch/${unique}$`));

  const made = await kube.get(hosts('scratch'), unique);
  expect(made.spec.redfishConnection).toMatchObject({
    address: `https://${unique}.bmc.example.test`,
    credentialsSecretRef: `${unique}-bmc`,
  });
  const secret = await kube.get(secrets('scratch'), `${unique}-bmc`);
  expect(Buffer.from(secret.data.password, 'base64').toString()).toBe(password);
  expect(answers.join('\n')).not.toContain(password);
  expect(answers.join('\n')).not.toContain(secret.data.password);

  await kube.delete(hosts('scratch'), unique);
  await kube.delete(secrets('scratch'), `${unique}-bmc`);
});

test('edits a host in the form, with a dry run in between', async ({ page, scratchHost }) => {
  await page.goto(`/hosts/scratch/${scratchHost}`);
  await openTab(page, 'Form');
  const address = page.getByLabel(/BMC address/);
  await address.fill(`https://changed-${scratchHost}.example.test`);
  await page.getByRole('button', { name: 'Review changes' }).click();
  await expect(page.getByText('Result of a server-side dry run')).toBeVisible();
  await expect(page.locator('app-diff-view')).toContainText(`changed-${scratchHost}`);
  await expectAccessible(page);
  const before = await kube.get(hosts('scratch'), scratchHost);
  expect(before.spec.redfishConnection.address).not.toContain('changed');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect
    .poll(async () => {
      const h = await kube.get(hosts('scratch'), scratchHost);
      return h.spec.redfishConnection.address;
    })
    .toBe(`https://changed-${scratchHost}.example.test`);
});

test.describe('YAML', () => {
  // The browser logs the gateway's refusals, which these tests provoke.
  test.use({ expectedErrors: [/status of 4\d\d .*ResourceService\/(Update|Patch|Apply)/] });

  const open = async (page: Page, name: string) => {
    await page.goto(`/hosts/scratch/${name}`);
    await openTab(page, 'YAML');
  };
  const edit = async (page: Page, change: (yaml: string) => string) => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editor = page.getByLabel('Edit YAML');
    const before = await editor.inputValue();
    const after = change(before);
    expect(after).not.toBe(before);
    await editor.fill(after);
  };

  test('is checked, shown as a diff and applied', async ({ page, scratchHost }) => {
    await open(page, scratchHost);
    await edit(page, (y) => y.replace('rack: r1', 'rack: r9'));
    await page.getByRole('button', { name: 'Review changes' }).click();
    const diff = page.locator('app-diff-view');
    await expect(diff).toContainText('rack: r9');
    await expectAccessible(page);
    expect((await kube.get(hosts('scratch'), scratchHost)).metadata.labels.rack).toBe('r1');
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByLabel('Object YAML')).toContainText('rack: r9');
    expect((await kube.get(hosts('scratch'), scratchHost)).metadata.labels.rack).toBe('r9');
  });

  test('does not overwrite what somebody else changed meanwhile', async ({ page, scratchHost }) => {
    await open(page, scratchHost);
    await edit(page, (y) => y.replace('rack: r1', 'rack: r9'));
    await kube.patch(hosts('scratch'), scratchHost, { metadata: { labels: { row: 'b' } } });
    await expect(page.getByText('The object changed since you started editing')).toBeVisible();
    await page.getByRole('button', { name: 'Review changes' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByRole('button', { name: 'Start again' }).click();
    const live = await kube.get(hosts('scratch'), scratchHost);
    expect(live.metadata.labels).toMatchObject({ rack: 'r1', row: 'b' });
  });

  test('refuses text that is not YAML and fields the controller owns', async ({
    page,
    scratchHost,
  }) => {
    await open(page, scratchHost);
    await edit(page, (y) => y.replace('spec:', 'spec: ['));
    await page.getByRole('button', { name: 'Review changes' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByLabel('Edit YAML')).toHaveAttribute('aria-invalid', 'true');

    await page.getByRole('button', { name: 'Cancel' }).click();
    await edit(page, (y) =>
      y.replace(
        'spec:',
        'spec:\n  consumerRef: {apiVersion: infrastructure.cluster.x-k8s.io/v1beta2, kind: Beskar7Machine, namespace: scratch, name: x}',
      ),
    );
    await page.getByRole('button', { name: 'Review changes' }).click();
    await expect(page.getByRole('alert')).toContainText('consumerRef');
    expect((await kube.get(hosts('scratch'), scratchHost)).spec.consumerRef).toBeUndefined();
  });
});

test('deletes a host only after its name is typed', async ({ page, scratchHost }) => {
  await page.goto(`/hosts/scratch/${scratchHost}`);
  await page.locator('[data-op=delete]').click();
  const confirm = page.locator('form.confirm');
  const go = confirm.locator('button[type=submit]');
  await expect(go).toBeDisabled();
  await expectAccessible(page);
  await confirm.getByRole('textbox').fill('something-else');
  await expect(go).toBeDisabled();
  await confirm.getByRole('textbox').fill(scratchHost);
  await go.click();
  await expect.poll(() => kube.exists(hosts('scratch'), scratchHost)).toBe(false);
});

test('asks for an inspection of a free host', async ({ page, scratchHost }) => {
  await kube.patchStatus(hosts('scratch'), scratchHost, { observedPowerState: 'Off' });
  await page.goto(`/hosts/scratch/${scratchHost}`);
  await page.locator('[data-op=inspect]').click();
  const confirm = page.locator('form.confirm');
  await expect(confirm).toContainText('turns the server on');
  await confirm.locator('#op-image').fill('not a URL');
  await expect(confirm.locator('button[type=submit]')).toBeDisabled();
  await confirm.locator('#op-image').fill('http://images.example.test/inspector');
  await expectAccessible(page);
  await confirm.locator('button[type=submit]').click();
  await expect(page.locator('#op-notice')).toContainText('Inspection requested');
  const host = await kube.get(hosts('scratch'), scratchHost);
  expect(host.spec.inspection.imageURL).toBe('http://images.example.test/inspector');
  expect(host.spec.inspection.request).toMatch(/^forge-/);
});

test('turns automatic inspection of a host on and off', async ({ page, scratchHost }) => {
  await kube.patchStatus(hosts('scratch'), scratchHost, { observedPowerState: 'Off' });
  await page.goto(`/hosts/scratch/${scratchHost}`);
  await page.locator('[data-op=auto-inspect]').click();
  const confirm = page.locator('form.confirm');
  await expect(confirm).toContainText('no machine can claim the host');
  await confirm.locator('#op-image').fill('http://images.example.test/inspector');
  await expectAccessible(page);
  await confirm.locator('button[type=submit]').click();
  await expect(page.locator('#op-notice')).toContainText('Automatic inspection is on');
  const policy = async () =>
    (await kube.get(hosts('scratch'), scratchHost)).spec.inspection.policy;
  expect(await policy()).toBe('OnRegistration');
  await page.locator('[data-op=stop-auto-inspect]').click();
  await confirm.locator('button[type=submit]').click();
  await expect.poll(policy).toBe('OnDemand');
});

test('creates a host pool', async ({ page, unique }) => {
  await page.goto('/pools/new');
  await page.locator('#name').fill(unique);
  await page.locator('#host-namespaces').fill('scratch');
  await page.getByLabel('Namespaces with these labels').check();
  await page.locator('#match-labels').fill('team=a');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByLabel('PhysicalHostPool YAML')).toContainText(unique);
  await page.getByRole('button', { name: /^Create/ }).click();
  await expect(page).toHaveURL(new RegExp(`/pools/${unique}$`));
  const made = await kube.get(pools, unique);
  expect(made.spec).toMatchObject({
    hostNamespaces: ['scratch'],
    namespaceSelector: { matchLabels: { team: 'a' } },
  });
  await kube.delete(pools, unique);
});

test('creates a machine template and clones it', async ({ page, unique }) => {
  await page.goto('/templates/new');
  await page.locator('#name').fill(unique);
  await page.locator('#namespace').fill('scratch');
  await page.locator('#targetImageURL').fill('https://images.example.test/node.raw.zst');
  await page.locator('#targetImageDigest').fill(`sha256:${'b'.repeat(64)}`);
  await page.locator('#inspectionImageURL').fill('http://boot.example.test/inspect.ipxe');
  await page.locator('#layout-generic').check();
  await expect(page.getByText('A Generic image needs')).toBeVisible();
  await page.getByRole('button', { name: 'Add a PCI device' }).click();
  await page.getByLabel('Vendor ID').fill('0x10DE');
  await page.getByLabel('Class', { exact: true }).fill('0302');
  await page.getByLabel('At least').fill('2');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByRole('button', { name: 'Create template' }).click();
  await expect(page).toHaveURL(new RegExp(`/templates/scratch/${unique}$`));
  expect((await kube.get(templates('scratch'), unique)).spec.template.spec).toMatchObject({
    targetImageURL: 'https://images.example.test/node.raw.zst',
    targetImageLayout: 'Generic',
    hardwareRequirements: { pciDevices: [{ vendorID: '10de', classCode: '0302', minCount: 2 }] },
  });
  await page.getByRole('link', { name: /clone/i }).first().click();
  await expect(page.getByRole('heading', { name: 'Clone a machine template' })).toBeVisible();
  await expect(page.locator('#targetImageURL')).toHaveValue(
    'https://images.example.test/node.raw.zst',
  );
  await expect(page.locator('#layout-generic')).toBeChecked();
  await expect(page.getByLabel('Vendor ID')).toHaveValue('10de');
  await kube.delete(templates('scratch'), unique);
});

test('finds a PCI device of an inspected host', async ({ page }) => {
  await page.goto('/hosts/metal/cp-01');
  await page.getByRole('tab', { name: 'Hardware' }).click();
  const table = page.getByRole('group', { name: 'PCI devices' });
  await expect(table.getByRole('row')).toHaveCount(4);
  await page.getByLabel('Search PCI devices').fill('10de');
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table).toContainText('3D controller');
  await expectAccessible(page);
});

test('follows a cluster to its machine and host', async ({ page }) => {
  await page.goto('/clusters');
  await page.getByRole('link', { name: 'prod', exact: true }).click();
  await page.getByRole('link', { name: 'prod-workers-a1' }).first().click();
  await expect(page).toHaveURL(/\/machines\/metal\/prod-workers-a1$/);
  await page
    .getByRole('link', { name: /worker-01/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/hosts\/metal\/worker-01$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/machines\/metal\/prod-workers-a1$/);
});

test('scales machines, and asks for the name before it takes any away', async ({
  page,
  unique,
}) => {
  const source = await kube.get(deployments('metal'), 'prod-workers');
  const labels = { 'cluster.x-k8s.io/cluster-name': 'prod', 'forge.test/name': unique };
  await kube.create(deployments('metal'), {
    apiVersion: source.apiVersion,
    kind: source.kind,
    metadata: { name: unique, labels: { 'cluster.x-k8s.io/cluster-name': 'prod' } },
    spec: {
      ...source.spec,
      selector: { matchLabels: { 'forge.test/name': unique } },
      template: { ...source.spec.template, metadata: { labels } },
    },
  });
  const replicas = async () => (await kube.get(deployments('metal'), unique)).spec.replicas;
  try {
    await page.goto('/clusters/metal/prod');
    const open = page.getByRole('button', { name: `Scale ${unique}` });
    const form = page.getByRole('form', { name: `Scale ${unique}` });
    await open.click();
    await form.getByLabel(/^Machines/).fill('3');
    await form.getByRole('button', { name: 'Scale up to 3' }).click();
    await expect.poll(replicas).toBe(3);

    await open.click();
    await form.getByLabel(/^Machines/).fill('1');
    await expectAccessible(page);
    const down = form.getByRole('button', { name: 'Scale down to 1' });
    await expect(down).toBeDisabled();
    await form.getByLabel(/to confirm/).fill(unique);
    await down.click();
    await expect.poll(replicas).toBe(1);
  } finally {
    await kube.delete(deployments('metal'), unique);
  }
});

test.describe('the YAML workspace', () => {
  // Asking whether an object exists already; the browser logs each "no".
  test.use({ expectedErrors: [/status of 404 .*ResourceService\/Get/] });

  test('applies several documents, but none while one is refused', async ({ page, unique }) => {
    const template = (name: string) => `apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: Beskar7MachineTemplate
metadata: {name: ${name}, namespace: scratch}
spec:
  template:
    spec:
      targetImageURL: https://images.example.test/node.raw.zst
      targetImageDigest: sha256:${'c'.repeat(64)}
      inspectionImageURL: http://boot.example.test/inspect.ipxe
`;
    const [a, b] = [`${unique}-a`, `${unique}-b`];
    await page.goto('/workspace');
    const text = page.getByLabel('Documents');
    await text.fill(
      `${template(a)}---\napiVersion: v1\nkind: Secret\nmetadata: {name: x, namespace: scratch}\n`,
    );
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    await expect(page.getByText('1 refused')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Apply in order' })).toBeDisabled();
    await page.getByRole('button', { name: 'Back to the text' }).click();

    await text.fill(`${template(a)}---\n${template(b)}`);
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    await expect(page.getByText('2 to create')).toBeVisible();
    await expectAccessible(page);
    expect(await kube.exists(templates('scratch'), a)).toBe(false);
    await page.getByRole('button', { name: 'Apply in order' }).click();
    await expect(page.getByText('2 applied')).toBeVisible();
    for (const name of [a, b]) {
      expect(await kube.exists(templates('scratch'), name)).toBe(true);
      await kube.delete(templates('scratch'), name);
    }
  });
});

for (const path of ['/hosts/metal/worker-01', '/machines/metal/prod-workers-a1']) {
  test(`exports ${path} with what belongs to it`, async ({ page, browserName }) => {
    // Its Linux build opens a connection for every call. The streams of these
    // pages can leave none for the export (R-11).
    test.skip(browserName === 'webkit', 'too few connections');
    await page.goto(path);
    await page.getByRole('button', { name: 'Diagnostic export…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Diagnostic export' });
    await expect(dialog.getByText(path.split('/').slice(2).join('/'))).toBeVisible();
    await dialog.getByLabel(/^Replace names/).uncheck();
    await dialog.getByRole('button', { name: 'Create the file' }).click();
    const text = dialog.getByLabel('Contents, exactly as saved');
    await expect(text).toHaveValue(/"format": "forge-diagnostic-export"/);
    const { objects } = JSON.parse(await text.inputValue());
    const names = Object.fromEntries(
      Object.entries(objects as Record<string, { name: string }[]>).map(([kind, list]) => [
        kind,
        list.map((o) => o.name),
      ]),
    );
    expect(names).toEqual({
      PhysicalHost: ['worker-01'],
      Beskar7Machine: ['prod-workers-a1'],
      Beskar7MachineTemplate: ['prod-workers'],
      Beskar7Cluster: ['prod'],
      Cluster: ['prod'],
      Machine: ['prod-workers-a1'],
      MachineDeployment: ['prod-workers'],
    });
    await expectAccessible(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
}

test('shows the diagnostic export before it is saved', async ({ page }) => {
  await page.goto('/diagnostics');
  const open = page.getByRole('button', { name: 'Export…' });
  await open.click();
  const dialog = page.getByRole('dialog', { name: 'Diagnostic export' });
  await dialog.getByRole('button', { name: 'Create the file' }).click();
  const text = dialog.getByLabel('Contents, exactly as saved');
  await expect(text).toHaveValue(/"format": "forge-diagnostic-export"/);
  const masked = await text.inputValue();
  expect(masked).toContain('<host-1>');
  expect(masked).not.toMatch(/\b(spare-01|broken-01|worker-01|metal)\b/);
  await expectAccessible(page);

  await dialog.getByLabel(/^Replace names/).uncheck();
  await expect(text).toHaveValue(/"name": "broken-01"/);
  await dialog.getByLabel('Search in the file').fill('broken-01');
  await expect(dialog.getByText(/lines found/)).toBeVisible();

  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download the file' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^forge-diagnostics-[\dT-]+Z\.json$/);
  expect(await readFile(await file.path(), 'utf8')).toBe(await text.inputValue());

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
});
