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
    const confirm = button('Remove from rack-a')!;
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
    button('Remove from rack-a')!.click();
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
});
