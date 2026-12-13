import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import { CapabilitiesService } from '../../core/capabilities.service';
import type { KubeObject, PhysicalHost, PhysicalHostPool } from '../../core/k8s';
import { NamespaceService } from '../../core/namespace.service';
import { Capability_State, type GetCapabilitiesResponse } from '../../gen/forge/v1alpha1/system_pb';
import { KindResourceClient } from '../../../testing/kind-resource-client';
import { PoolCreateComponent } from './pool-create/pool-create.component';
import { PoolDetailComponent } from './pool-detail/pool-detail.component';
import { PoolListComponent } from './pool-list/pool-list.component';
import { poolLabel } from './pool-view';

function pool(
  name: string,
  claimed = 0,
  grant: PhysicalHostPool['spec'] = undefined,
): PhysicalHostPool {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHostPool',
    metadata: {
      name,
      uid: `uid-${name}`,
      resourceVersion: '7',
      creationTimestamp: '2026-12-01T00:00:00Z',
    },
    spec: grant ?? {
      hostNamespaces: ['hw'],
      namespaceSelector: { matchLabels: { team: 'infra' } },
    },
    status: { members: 2, available: 1, claimed },
  };
}

function host(namespace: string, name: string, pools: string[]): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: {
      name,
      namespace,
      uid: `${namespace}-${name}`,
      resourceVersion: '1',
      labels: Object.fromEntries(pools.map((p) => [poolLabel(p), ''])),
    },
    status: { state: 'Available' },
  };
}

function setCapability(state: Capability_State, reason = '') {
  TestBed.inject(CapabilitiesService).capabilities.set({
    capabilities: [{ id: 'beskar7.hostpools', state, reason }],
  } as unknown as GetCapabilitiesResponse);
}

function configure(client: KindResourceClient) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
    ],
  });
}

async function render<T>(type: Type<T>, inputs: Record<string, unknown> = {}) {
  const f = TestBed.createComponent(type);
  for (const [k, v] of Object.entries(inputs)) {
    f.componentRef.setInput(k, v);
  }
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
  return { f, el, settle, button };
}

describe('PoolListComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists pools with counts and flags a grant to every namespace', async () => {
    const client = new KindResourceClient({
      PhysicalHostPool: [
        pool('rack-b', 2),
        pool('rack-a', 0, { hostNamespaces: ['hw', 'hw2'], namespaceSelector: {} }),
      ],
    });
    configure(client);
    const { el, settle } = await render(PoolListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('tbody tr').length).toBe(2);
    });
    const rows = [...el.querySelectorAll('tbody tr')].map((r) =>
      [...r.querySelectorAll('td')].map((td) => td.textContent?.replace(/\s+/g, ' ').trim()),
    );
    expect(rows[0].slice(0, 6)).toEqual(['rack-a', 'hw, hw2', 'All namespaces', '2', '1', '0']);
    expect(rows[1].slice(0, 6)).toEqual(['rack-b', 'hw', 'team=infra', '2', '1', '2']);
    expect(el.querySelector('a[href="/pools/new"]')).not.toBeNull();
  });

  it('hides Create when creating is denied and explains a missing controller flag', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [] });
    client.allowed = false;
    configure(client);
    setCapability(Capability_State.DEGRADED, 'runs without --enable-host-pools');
    const { el, settle } = await render(PoolListComponent);
    await settle();
    expect(el.querySelector('a[href="/pools/new"]')).toBeNull();
    expect(el.textContent).toContain('No controller acts on host pools');
    expect(el.textContent).toContain('--enable-host-pools');
    expect(el.textContent).toContain('No host pools');
  });

  it('explains when the cluster does not serve pools', async () => {
    configure(new KindResourceClient({ PhysicalHostPool: [] }));
    setCapability(Capability_State.UNAVAILABLE, 'the management cluster does not serve it');
    const { el, settle } = await render(PoolListComponent);
    await settle();
    expect(el.textContent).toContain('Host pools are not available');
    expect(el.textContent).toContain('v0.14.0 or later');
  });
});

describe('PoolDetailComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function detail(p: PhysicalHostPool, hosts: KubeObject[] = []) {
    const client = new KindResourceClient({
      PhysicalHostPool: [p, pool('other')],
      PhysicalHost: hosts,
    });
    configure(client);
    const r = await render(PoolDetailComponent, { name: p.metadata.name });
    await vi.waitFor(async () => {
      await r.settle();
      expect(r.el.querySelector('[role=tablist]')).not.toBeNull();
    });
    return { client, ...r };
  }

  it('shows members, marking hosts in namespaces the pool ignores', async () => {
    const { el, settle } = await detail(pool('rack-a'), [
      host('hw', 'cp0', ['rack-a']),
      host('lab', 'stray', ['rack-a']),
      host('hw', 'other', ['rack-b']),
    ]);
    [...el.querySelectorAll<HTMLButtonElement>('[role=tab]')]
      .find((t) => t.id === 'tab-members')!
      .click();
    await settle();
    const rows = [...el.querySelectorAll('tbody tr')].map((r) =>
      r.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('cp0');
    expect(rows[0]).toContain('Member');
    expect(rows[1]).toContain('stray');
    expect(rows[1]).toContain('Ignored');
    expect(el.textContent).toContain('1 host carries the membership label in a namespace');
    // The tab badge counts what the pool counts, not the ignored host.
    expect(el.querySelector('#tab-members .b7-badge')?.textContent?.trim()).toBe('1');
  });

  it('reads members in the only host namespace when listing all namespaces is refused', async () => {
    const hosts = [host('hw', 'cp0', ['rack-a']), host('lab', 'stray', ['rack-a'])];
    const members = async (p: PhysicalHostPool) => {
      const client = new KindResourceClient({ PhysicalHostPool: [p], PhysicalHost: hosts });
      client.namespacedOnly = ['PhysicalHost'];
      configure(client);
      const r = await render(PoolDetailComponent, { name: 'rack-a' });
      await vi.waitFor(async () => {
        await r.settle();
        expect(r.el.querySelector('#tab-members')).not.toBeNull();
      });
      r.el.querySelector<HTMLButtonElement>('#tab-members')!.click();
      await vi.waitFor(async () => {
        await r.settle();
        expect(r.el.querySelector('tbody tr, .b7-tone-error')).not.toBeNull();
      });
      return r.el;
    };
    let el = await members(pool('rack-a'));
    expect([...el.querySelectorAll('tbody tr')]).toHaveLength(1);
    expect(el.textContent).toContain('cp0');
    expect(el.textContent).toContain('Read in namespace hw only');
    TestBed.resetTestingModule();

    // With more than one namespace the refusal is shown as it is.
    const two = pool('rack-a');
    two.spec!.hostNamespaces = ['hw', 'lab'];
    el = await members(two);
    expect(el.textContent).toContain('Members could not be listed');
  });

  it('keeps reading all namespaces after a failure that is not a refusal', async () => {
    const client = new KindResourceClient({
      PhysicalHostPool: [pool('rack-a')],
      PhysicalHost: [host('hw', 'cp0', ['rack-a']), host('lab', 'stray', ['rack-a'])],
    });
    const list = client.list.bind(client);
    const namespaces: (string | undefined)[] = [];
    client.list = async (req) => {
      if (req.kind?.kind === 'PhysicalHost') {
        namespaces.push(req.namespace);
        if (namespaces.length === 1) {
          throw new ConnectError('gateway restarts', Code.Unavailable);
        }
      }
      return list(req);
    };
    configure(client);
    const f = TestBed.createComponent(PoolDetailComponent);
    f.componentRef.setInput('name', 'rack-a');
    const el = f.nativeElement as HTMLElement;
    // Let the page react to the failure before the list is tried again.
    await vi.waitFor(() => {
      f.detectChanges();
      el.querySelector<HTMLButtonElement>('#tab-members')!.click();
      f.detectChanges();
      expect(el.querySelector('.b7-tone-error')).not.toBeNull();
    });
    expect(namespaces).toEqual(['']);
    await f.whenStable();
    f.detectChanges();
    expect(namespaces).toEqual(['', '']);
    expect(el.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(el.textContent).not.toContain('not permitted to list hosts');
  });

  it('asks for all namespaces again when another pool is opened', async () => {
    const client = new KindResourceClient({
      PhysicalHostPool: [pool('rack-a'), pool('rack-b')],
      PhysicalHost: [host('lab', 'stray', ['rack-b'])],
    });
    client.namespacedOnly = ['PhysicalHost'];
    configure(client);
    const { f, el, settle } = await render(PoolDetailComponent, { name: 'rack-a' });
    const members = async (check: () => void) =>
      vi.waitFor(async () => {
        await settle();
        el.querySelector<HTMLButtonElement>('#tab-members')!.click();
        await settle();
        check();
      });
    await members(() => expect(el.textContent).toContain('Read in namespace hw only'));
    client.namespacedOnly = [];
    f.componentRef.setInput('name', 'rack-b');
    await members(() => expect(el.querySelector('tbody')?.textContent).toContain('stray'));
  });

  it('marks a free member that was not wiped', async () => {
    const free = host('hw', 'cp0', ['rack-a']);
    free.status = { state: 'Available' };
    const { el, settle } = await detail(pool('rack-a'), [free]);
    el.querySelector<HTMLButtonElement>('#tab-members')!.click();
    await settle();
    expect(el.querySelector('tbody')?.textContent).toContain('Not wiped: no claims through a pool');
  });

  it('withdraws the confirmation when the pool is replaced under the same name', async () => {
    const { el, client, settle, button } = await detail(pool('rack-a'));
    button('Delete pool')!.click();
    await settle();
    const input = el.querySelector<HTMLInputElement>('#delete-confirm')!;
    input.value = 'rack-a';
    input.dispatchEvent(new Event('input'));
    await settle();
    const replaced = pool('rack-a');
    replaced.metadata.uid = 'uid-new';
    await vi.waitFor(() => expect(client.watching('PhysicalHostPool')).toBe(true));
    client.emit('PhysicalHostPool', 'DELETED', pool('rack-a'));
    client.emit('PhysicalHostPool', 'ADDED', replaced);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-confirm')).toBeNull();
    });
    expect(el.textContent).toContain('was deleted or replaced');
    // The new pool is shown, and deleting it starts a fresh confirmation.
    expect(button('Delete pool')?.disabled).toBe(false);
    expect(client.writes).toEqual([]);
  });

  it('says a deletion cannot finish when no controller acts on pools', async () => {
    const p = pool('rack-a');
    p.metadata.finalizers = ['physicalhostpool.infrastructure.cluster.x-k8s.io'];
    const client = new KindResourceClient({ PhysicalHostPool: [p] });
    configure(client);
    setCapability(Capability_State.DEGRADED, 'no flag');
    const { el, settle, button } = await render(PoolDetailComponent, { name: 'rack-a' });
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    await vi.waitFor(async () => {
      await settle();
      expect(button('Delete pool')).toBeTruthy();
    });
    button('Delete pool')!.click();
    await settle();
    expect(el.querySelector('#delete-consequence')?.textContent).toContain(
      'stays in deletion until one does',
    );
    const input = el.querySelector<HTMLInputElement>('#delete-confirm')!;
    input.value = 'rack-a';
    input.dispatchEvent(new Event('input'));
    await settle();
    button('Delete rack-a')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(document.activeElement).toBe(el.querySelector('#delete-requested'));
    });
    expect(nav).not.toHaveBeenCalled();
  });

  it('does not query the API server for a name that cannot be a pool', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    const list = vi.spyOn(client, 'list');
    configure(client);
    const { el, settle } = await render(PoolDetailComponent, { name: 'a,b' });
    await settle();
    expect(el.textContent).toContain('Not a valid pool name');
    expect(list.mock.calls.length).toBeGreaterThan(0);
    for (const [req] of list.mock.calls) {
      expect(req.fieldSelector ?? '').not.toContain('a,b');
      expect(req.labelSelector ?? '').not.toContain('a,b');
      // Every list is scoped to match nothing, never an unscoped list of all hosts.
      expect(req.fieldSelector).toBe('metadata.name=');
    }
  });

  it('deletes only after the name is typed, pinned to uid and resourceVersion', async () => {
    const { el, client, settle, button } = await detail(pool('rack-a'));
    const router = TestBed.inject(Router);
    const nav = vi.spyOn(router, 'navigate');
    button('Delete pool')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#delete-confirm'));
    expect(el.textContent).toContain('claimed through it is 0');
    const submit = button('Delete rack-a')!;
    expect(submit.disabled).toBe(true);
    const input = el.querySelector<HTMLInputElement>('#delete-confirm')!;
    input.value = 'rack-a';
    input.dispatchEvent(new Event('input'));
    await settle();
    expect(submit.disabled).toBe(false);
    submit.click();
    await vi.waitFor(() => expect(nav).toHaveBeenCalledWith(['/pools']));
    expect(client.writes).toEqual([
      {
        op: 'delete',
        dryRun: false,
        body: {
          ref: {
            kind: { group: 'infrastructure.cluster.x-k8s.io', kind: 'PhysicalHostPool' },
            name: 'rack-a',
            uid: 'uid-rack-a',
          },
          resourceVersion: '7',
        },
      },
    ]);
  });

  it('warns that a pool with claims stays until they end, and stays on the page', async () => {
    const { el, settle, button } = await detail(pool('rack-a', 3));
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    button('Delete pool')!.click();
    await settle();
    expect(el.textContent).toContain('3 hosts are claimed through this pool');
    const input = el.querySelector<HTMLInputElement>('#delete-confirm')!;
    input.value = 'rack-a';
    input.dispatchEvent(new Event('input'));
    await settle();
    button('Delete rack-a')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-confirm')).toBeNull();
    });
    expect(document.activeElement).toBe(el.querySelector('#delete-requested'));
    expect(nav).not.toHaveBeenCalled();
  });

  it('shows a refused delete and keeps the confirmation open', async () => {
    const { el, client, settle, button } = await detail(pool('rack-a'));
    client.failWrite = Code.PermissionDenied;
    button('Delete pool')!.click();
    await settle();
    const input = el.querySelector<HTMLInputElement>('#delete-confirm')!;
    input.value = 'rack-a';
    input.dispatchEvent(new Event('input'));
    await settle();
    button('Delete rack-a')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-error')?.textContent).toContain('refused');
    });
    expect(document.activeElement).toBe(el.querySelector('#delete-error'));
  });

  it('disables delete when it is denied', async () => {
    const client = new KindResourceClient({ PhysicalHostPool: [pool('rack-a')] });
    client.allowed = false;
    configure(client);
    const { el, settle, button } = await render(PoolDetailComponent, { name: 'rack-a' });
    await vi.waitFor(async () => {
      await settle();
      expect(button('Delete pool')?.disabled).toBe(true);
    });
    expect(el.textContent).toContain('not permitted to delete');
    expect(client.checks).toContainEqual({
      kind: { group: 'infrastructure.cluster.x-k8s.io', kind: 'PhysicalHostPool' },
      name: 'rack-a',
      verb: 'delete',
    });
  });
});

describe('PoolCreateComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function create(client = new KindResourceClient()) {
    configure(client);
    TestBed.inject(NamespaceService).selected.set('hw');
    const r = await render(PoolCreateComponent);
    const type = (id: string, value: string) => {
      const i = r.el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;
      i.value = value;
      i.dispatchEvent(new Event('input'));
    };
    return { client, type, ...r };
  }

  it('reviews, dry-runs, creates and opens the new pool', async () => {
    const { el, client, settle, button, type } = await create();
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    expect(el.querySelector<HTMLInputElement>('#host-namespaces')!.value).toBe('hw');
    type('name', 'rack-a');
    type('match-labels', 'team=infra');
    await settle();
    expect(el.textContent).toContain(poolLabel('rack-a'));
    button('Review')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#review-title'));
    button('Create pool')!.click();
    await vi.waitFor(() => expect(nav).toHaveBeenCalledWith(['/pools', 'rack-a']));
    expect(client.writes.map((w) => w.dryRun)).toEqual([true, false]);
    expect(client.writes[1].body).toEqual({
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHostPool',
      metadata: { name: 'rack-a' },
      spec: { hostNamespaces: ['hw'], namespaceSelector: { matchLabels: { team: 'infra' } } },
    });
  });

  it('blocks review until the form is valid and points at the first problem', async () => {
    const { el, client, settle, button } = await create();
    button('Review')!.click();
    await settle();
    expect(el.querySelector('#review-title')).toBeNull();
    expect(document.activeElement).toBe(el.querySelector('#name'));
    expect(el.querySelector('#err-match-labels')?.textContent).toContain('explicitly');
    expect(client.writes).toEqual([]);
  });

  it('grants every namespace only when chosen, with a warning', async () => {
    const { el, client, settle, button, type } = await create();
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    type('name', 'shared');
    el.querySelectorAll<HTMLInputElement>('input[name=grant]')[1].click();
    await settle();
    expect(el.textContent).toContain('including ones created later');
    button('Review')!.click();
    await settle();
    button('Create pool')!.click();
    await vi.waitFor(() => expect(nav).toHaveBeenCalled());
    expect((client.writes[1].body as PhysicalHostPool).spec?.namespaceSelector).toEqual({});
  });

  it('writes nothing when the dry run is refused', async () => {
    const client = new KindResourceClient();
    client.failDryRun = Code.AlreadyExists;
    const { el, settle, button, type } = await create(client);
    type('name', 'rack-a');
    type('match-labels', 'team=infra');
    button('Review')!.click();
    await settle();
    button('Create pool')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('[role=alert]')?.textContent).toContain('refused');
    });
    expect(client.writes.map((w) => w.dryRun)).toEqual([true]);
  });
});
