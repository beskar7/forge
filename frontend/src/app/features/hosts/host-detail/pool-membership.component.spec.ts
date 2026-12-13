import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../../core/api';
import type { PhysicalHost, PhysicalHostPool } from '../../../core/k8s';
import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { poolLabel } from '../../pools/pool-view';
import { PoolMembershipComponent } from './pool-membership.component';

function pool(name: string, hostNamespaces = ['hw']): PhysicalHostPool {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHostPool',
    metadata: { name, uid: `uid-${name}`, resourceVersion: '1' },
    spec: { hostNamespaces, namespaceSelector: {} },
  };
}

function host(pools: string[], claimedThrough?: string): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: {
      name: 'cp0',
      namespace: 'hw',
      uid: 'uid-cp0',
      resourceVersion: '42',
      labels: { team: 'infra', ...Object.fromEntries(pools.map((p) => [poolLabel(p), ''])) },
    },
    spec: claimedThrough
      ? {
          consumerPool: claimedThrough,
          consumerRef: { kind: 'Beskar7Machine', namespace: 'team-a', name: 'm0' },
        }
      : {},
    status: { state: 'Provisioned' },
  };
}

async function render(h: PhysicalHost, client: KindResourceClient) {
  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: RESOURCE_CLIENT, useValue: client.asClient() }],
  });
  const f = TestBed.createComponent(PoolMembershipComponent);
  f.componentRef.setInput('host', h);
  document.body.appendChild(f.nativeElement);
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
  };
  await settle();
  const button = (text: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
  const type = (id: string, value: string) => {
    const i = el.querySelector<HTMLInputElement>(`#${id}`)!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
  };
  return { f, el, settle, button, type };
}

function labelsOf(write: { body: unknown }) {
  return (write.body as PhysicalHost).metadata.labels;
}

describe('PoolMembershipComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('shows each pool with what the label means for this host', async () => {
    const client = new KindResourceClient({
      PhysicalHostPool: [pool('rack-a'), pool('rack-b', ['lab'])],
    });
    const { el, settle } = await render(host(['rack-a', 'rack-b', 'gone'], 'rack-a'), client);
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('No such pool');
    });
    const items = [...el.querySelectorAll('li.pool')].map((li) =>
      li.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(items[0]).toContain('gone');
    expect(items[1]).toMatch(/rack-a\s*Member\s*Claimed through this pool/);
    expect(items[2]).toContain('Ignored');
  });

  it('adds a pool with one update that changes only that label', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { el, settle, button, type } = await render(host([]), client);
    expect(el.textContent).toContain('Not in any pool');
    type('pool-add', 'rack-a');
    await settle();
    button('Add')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#pool-notice')?.textContent).toContain('Added to rack-a');
    });
    expect(client.writes).toHaveLength(1);
    expect(client.writes[0].op).toBe('update');
    expect(labelsOf(client.writes[0])).toEqual({ team: 'infra', [poolLabel('rack-a')]: '' });
    // Pinned to the version the user saw.
    expect((client.writes[0].body as PhysicalHost).metadata.resourceVersion).toBe('42');
    expect(document.activeElement).toBe(el.querySelector('#pool-notice'));
  });

  it('warns before adding a pool that ignores this namespace or does not exist', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('lab-pool', ['lab'])] });
    const { el, settle, type } = await render(host([]), client);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#pool-candidates option')).not.toBeNull();
    });
    type('pool-add', 'lab-pool');
    await settle();
    expect(el.querySelector('#pool-add-warning')?.textContent).toContain(
      'does not take hosts from namespace hw',
    );
    type('pool-add', 'later');
    await settle();
    expect(el.querySelector('#pool-add-warning')?.textContent).toContain('No pool named later');
  });

  it('says that adding a free host that was never wiped wipes it', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const free = host([]);
    free.spec = { cleaning: { mode: 'Metadata' } };
    free.status = { state: 'Available' };
    const { f, el, settle, button, type } = await render(free, client);
    const warning = () => el.querySelector('#pool-add-warning')!.textContent;
    expect(warning()).not.toContain('wipes');
    type('pool-add', 'rack-a');
    await settle();
    expect(button('Add and wipe')).toBeTruthy();
    expect(warning()).toContain('What is on its disks is lost');

    const change = async (edit: (h: PhysicalHost) => void) => {
      const h = structuredClone(free);
      edit(h);
      f.componentRef.setInput('host', h);
      await settle();
      return button('Add and wipe') !== undefined;
    };
    const wiped = { type: 'HostCleaned', status: 'True' as const, reason: 'HostCleaned' };
    expect(await change((h) => (h.status!.conditions = [wiped]))).toBe(false);
    expect(await change((h) => (h.spec = {}))).toBe(false);
    expect(await change((h) => (h.metadata.annotations = { 'cluster.x-k8s.io/paused': '' }))).toBe(
      false,
    );
    expect(await change(() => undefined)).toBe(true);
    // Being wiped anyway: adding the pool starts nothing new.
    expect(await change((h) => (h.status!.state = 'Ready'))).toBe(false);
    // A failed BMC contact only delays it.
    expect(await change((h) => (h.status!.state = 'Error'))).toBe(true);
    expect(warning()).toContain('as soon as its BMC answers');
    await change(() => undefined);
    type('pool-add', 'Not_A_Name');
    await settle();
    expect(button('Add and wipe')).toBeUndefined();
    expect(client.writes).toHaveLength(0);
  });

  it('refuses invalid names without writing', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [] });
    const { el, settle, button, type } = await render(host(['rack-a']), client);
    type('pool-add', 'Bad_Name');
    await settle();
    button('Add')!.click();
    await settle();
    expect(el.querySelector('#pool-add')?.getAttribute('aria-invalid')).toBe('true');
    expect(el.querySelector('#pool-add-error')?.textContent).toContain('lowercase');
    type('pool-add', 'rack-a');
    await settle();
    expect(el.querySelector('#pool-add-error')?.textContent).toContain('already in this pool');
    expect(client.writes).toEqual([]);
  });

  it('removes an unclaimed pool at once', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { el, settle } = await render(host(['rack-a']), client);
    el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('Removed from rack-a');
    });
    expect(labelsOf(client.writes[0])).toEqual({ team: 'infra' });
  });

  it('needs the pool name typed to remove the pool a claim was made through', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { el, settle, button, type } = await render(host(['rack-a'], 'rack-a'), client);
    el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#pool-confirm'));
    expect(el.textContent).toContain('team-a/m0');
    expect(el.textContent).toContain('PoolGrantRevoked');
    const confirm = button('Revoke claim and remove from rack-a')!;
    expect(confirm.disabled).toBe(true);
    type('pool-confirm', 'rack-');
    await settle();
    expect(confirm.disabled).toBe(true);
    button('Cancel')!.click();
    await settle();
    expect(el.querySelector('#pool-confirm')).toBeNull();
    expect(client.writes).toEqual([]);

    el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await settle();
    type('pool-confirm', 'rack-a');
    await settle();
    button('Revoke claim and remove from rack-a')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('Removed from rack-a');
    });
    expect(labelsOf(client.writes[0])).toEqual({ team: 'infra' });
  });

  it('shows a refused update, such as a host that changed meanwhile', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    client.failWrite = Code.Aborted;
    const { el, settle, button, type } = await render(host([]), client);
    type('pool-add', 'rack-a');
    button('Add')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#pool-error')?.textContent).toContain('refused');
    });
    expect(document.activeElement).toBe(el.querySelector('#pool-error'));
    // The typed name is kept so the user can retry.
    expect(el.querySelector<HTMLInputElement>('#pool-add')!.value).toBe('rack-a');
  });

  it('disables editing when updating the host is denied', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    client.allowed = false;
    const { el, settle } = await render(host(['rack-a']), client);
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('not permitted to update this host');
    });
    expect(el.querySelector<HTMLInputElement>('#pool-add')!.disabled).toBe(true);
    expect(el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.disabled).toBe(true);
    expect(client.checks).toContainEqual({
      kind: { group: 'infrastructure.cluster.x-k8s.io', kind: 'PhysicalHost' },
      namespace: 'hw',
      name: 'cp0',
      verb: 'update',
    });
  });

  it('drops an open confirmation when the page switches to another host', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { f, el, settle } = await render(host(['rack-a'], 'rack-a'), client);
    el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await settle();
    expect(el.querySelector('#pool-confirm')).not.toBeNull();
    const other = host(['rack-a'], 'rack-a');
    other.metadata.name = 'cp1';
    other.metadata.uid = 'uid-cp1';
    f.componentRef.setInput('host', other);
    await settle();
    expect(el.querySelector('#pool-confirm')).toBeNull();
    // A status update of the same host keeps it open.
    el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await settle();
    f.componentRef.setInput('host', { ...other, status: { state: 'Available' } });
    await settle();
    expect(el.querySelector('#pool-confirm')).not.toBeNull();
  });

  async function openConfirm(client: KindResourceClient, h = host(['rack-a'], 'rack-a')) {
    const r = await render(h, client);
    r.el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await r.settle();
    return r;
  }

  it('withdraws the confirmation when the claim changes meanwhile', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { f, el, settle, type } = await openConfirm(client);
    type('pool-confirm', 'rack-a');
    const next = host(['rack-a'], 'rack-a');
    next.metadata.resourceVersion = '43';
    next.spec!.consumerRef = { kind: 'Beskar7Machine', namespace: 'team-b', name: 'm1' };
    f.componentRef.setInput('host', next);
    await settle();
    expect(el.querySelector('#pool-confirm')).toBeNull();
    expect(el.querySelector('#pool-notice')?.textContent).toContain('claim on this host changed');
    expect(client.writes).toEqual([]);
  });

  it('pins a confirmed removal to the host as it was when the confirmation opened', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { f, el, settle, button, type } = await openConfirm(client);
    // A status change keeps the confirmation, but the write still names version 42,
    // so the API server refuses it if anything changed.
    f.componentRef.setInput('host', {
      ...host(['rack-a'], 'rack-a'),
      metadata: { ...host(['rack-a'], 'rack-a').metadata, resourceVersion: '43' },
      status: { state: 'Error' },
    });
    await settle();
    type('pool-confirm', 'rack-a');
    await settle();
    button('Revoke claim and remove from rack-a')!.click();
    await vi.waitFor(() => expect(client.writes).toHaveLength(1));
    const body = client.writes[0].body as PhysicalHost;
    expect(body.metadata.resourceVersion).toBe('42');
    // Status is never sent with an update.
    expect(body.status).toBeUndefined();
    expect(el).toBeTruthy();
  });

  it('removes at once when the claim does not depend on the pool', async () => {
    const sameNs = host(['rack-a'], 'rack-a');
    sameNs.spec!.consumerRef!.namespace = 'hw';
    const stale = host(['rack-a'], 'rack-a');
    stale.spec!.consumerRef = undefined;
    for (const h of [sameNs, stale]) {
      const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
      const { el, settle } = await render(h, client);
      expect(el.textContent).not.toContain('Claimed through this pool');
      el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
      await vi.waitFor(async () => {
        await settle();
        expect(el.textContent).toContain('Removed from rack-a');
      });
      expect(el.querySelector('#pool-confirm')).toBeNull();
      TestBed.resetTestingModule();
    }
  });

  it('says only "Labelled" when the pools cannot be listed', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    client.failList = { kinds: ['PhysicalHostPool'], code: Code.PermissionDenied };
    const { el, settle } = await render(host(['rack-a', 'gone']), client);
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('Pool details are unavailable');
    });
    const badges = [...el.querySelectorAll('li.pool .b7-badge')].map((b) => b.textContent?.trim());
    expect(badges).toEqual(['Labelled', 'Labelled']);
  });

  it('cancels the confirmation with Escape', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const { el, settle } = await openConfirm(client);
    el.querySelector('#pool-confirm')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await settle();
    expect(el.querySelector('#pool-confirm')).toBeNull();
    expect(document.activeElement).toBe(el.querySelector('[data-remove="rack-a"]'));
  });

  it('sends one write for a double submit and abandons it when the host is left', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    let release!: () => void;
    client.gate = new Promise<void>((r) => (release = r));
    const { f, el, settle, type } = await render(host([]), client);
    type('pool-add', 'rack-a');
    await settle();
    const form = el.querySelector('form')!;
    form.dispatchEvent(new Event('submit'));
    form.dispatchEvent(new Event('submit'));
    await settle();
    expect(client.writes).toHaveLength(1);
    expect(el.querySelector<HTMLInputElement>('#pool-add')!.disabled).toBe(true);
    const other = host([]);
    other.metadata.name = 'cp1';
    other.metadata.uid = 'uid-cp1';
    f.componentRef.setInput('host', other);
    await settle();
    release();
    await new Promise((r) => setTimeout(r));
    await settle();
    expect(el.querySelector('#pool-notice')).toBeNull();
    expect(el.querySelector('#pool-error')).toBeNull();
    expect(el.querySelector<HTMLInputElement>('#pool-add')!.disabled).toBe(false);
  });

  it('closes the confirmation when the API server refuses the removal', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    client.failWrite = Code.Aborted;
    const { el, settle, button, type } = await openConfirm(client);
    type('pool-confirm', 'rack-a');
    await settle();
    button('Revoke claim and remove from rack-a')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#pool-confirm')).toBeNull();
    });
    expect(el.querySelector('#pool-error')?.textContent).toContain('confirm again');
    expect(document.activeElement).toBe(el.querySelector('#pool-error'));
    // A new attempt takes a fresh snapshot and a freshly typed name.
    el.querySelector<HTMLButtonElement>('[data-remove="rack-a"]')!.click();
    await settle();
    expect(el.querySelector<HTMLInputElement>('#pool-confirm')!.value).toBe('');
  });
});
