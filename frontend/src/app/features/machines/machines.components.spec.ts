import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import type { Beskar7Machine, PhysicalHost } from '../../core/k8s';
import { NamespaceService } from '../../core/namespace.service';
import { KindResourceClient } from '../../../testing/kind-resource-client';
import { MachineDetailComponent } from './machine-detail/machine-detail.component';
import { MachineListComponent } from './machine-list/machine-list.component';
import { machine } from './machine-view.spec';

function configure(client: KindResourceClient) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
    ],
  });
}

async function render<T>(component: Type<T>, inputs: Record<string, unknown> = {}) {
  const f = TestBed.createComponent(component);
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
  const type = (id: string, value: string) => {
    const i = el.querySelector<HTMLInputElement>(`#${id}`)!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
  };
  return { f, el, settle, button, type };
}

const orphan = (finalizers: string[] = []) => machine({ ownerReferences: [], finalizers });

describe('MachineListComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists machines with phase, cluster, host link, pool and image', async () => {
    const failed = machine(
      { name: 'wk-1', uid: 'u2' },
      {
        spec: { targetImageURL: 'https://i.example/w.raw' },
        status: {
          phase: 'Failed',
          conditions: [{ type: 'Ready', status: 'False', reason: 'NoHost', message: 'none' }],
        },
      },
    );
    configure(new KindResourceClient({ Beskar7Machine: [failed, machine()] }));
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle } = await render(MachineListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('tbody tr').length).toBe(2);
    });
    const rows = [...el.querySelectorAll('tbody tr')].map((r) =>
      [...r.querySelectorAll('td')].map((td) => td.textContent?.replace(/\s+/g, ' ').trim()),
    );
    expect(rows[0]).toEqual([
      'cp-abc',
      'Provisioned',
      'prod',
      'hw/cp0',
      'rack-a',
      'v3.2+k8s.raw',
      expect.any(String),
    ]);
    expect(rows[1].slice(0, 2)).toEqual(['wk-1', 'Failed!']);
    expect(el.querySelector('a[href="/hosts/hw/cp0"]')).not.toBeNull();
    expect(el.querySelector('[aria-label="Problem: NoHost: none"]')).not.toBeNull();
  });

  it('filters by phase and text', async () => {
    configure(
      new KindResourceClient({
        Beskar7Machine: [
          machine(),
          machine({ name: 'wk-1', uid: 'u2' }, { status: { phase: 'Pending' } }),
        ],
      }),
    );
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle } = await render(MachineListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('tbody tr').length).toBe(2);
    });
    const select = el.querySelector<HTMLSelectElement>('select')!;
    select.value = 'Pending';
    select.dispatchEvent(new Event('change'));
    await settle();
    expect(el.querySelectorAll('tbody tr').length).toBe(1);
    expect(el.textContent).toContain('1 of 2');
  });

  it('explains an empty list', async () => {
    configure(new KindResourceClient({ Beskar7Machine: [] }));
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle } = await render(MachineListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('No Beskar7 machines');
    });
  });
});

describe('MachineDetailComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function detail(
    m: Beskar7Machine,
    hosts: PhysicalHost[] = [],
    client?: KindResourceClient,
  ) {
    client ??= new KindResourceClient({ Beskar7Machine: [m], PhysicalHost: hosts });
    configure(client);
    const r = await render(MachineDetailComponent, {
      namespace: m.metadata.namespace,
      name: m.metadata.name,
    });
    await vi.waitFor(async () => {
      await r.settle();
      expect(r.el.querySelector('[role=tablist]')).not.toBeNull();
    });
    return { client, ...r };
  }

  it('shows lifecycle, host, image and requirements', async () => {
    const claimed = {
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHost',
      metadata: { name: 'cp0', namespace: 'hw', uid: 'h1', resourceVersion: '1' },
      spec: { consumerRef: { kind: 'Beskar7Machine', namespace: 'team-a', name: 'cp-abc' } },
      status: { state: 'InUse' },
    } as PhysicalHost;
    const m = machine();
    m.spec!.hostSelector = { matchLabels: { rack: 'b' } };
    const { el } = await detail(m, [claimed]);
    await vi.waitFor(() => expect(el.querySelector('a[href="/hosts/hw/cp0"]')).not.toBeNull());
    const text = el.textContent!.replace(/\s+/g, ' ');
    expect(text).toMatch(/Owner Machine\s*prod-cp-xyz/);
    expect(el.querySelector('a[href="/hosts/hw/cp0"]')).not.toBeNull();
    expect(el.querySelector('a[href="/pools/rack-a"]')).not.toBeNull();
    expect(text).toMatch(/Host selector\s*rack=b/);
    expect(text).toContain('sha256:aaaa');
  });

  it('sends an owned machine to Cluster API instead of offering delete', async () => {
    const { el, client, button } = await detail(machine());
    expect(el.textContent).toContain('Release the host through Cluster API');
    expect(button('Delete machine')).toBeUndefined();
    expect(client.writes).toEqual([]);
  });

  it('keeps the YAML read-only', async () => {
    const { el, settle } = await detail(machine());
    el.querySelector<HTMLButtonElement>('#tab-yaml')!.click();
    await settle();
    expect(el.textContent).toContain('Read only: Beskar7Machine specs are not edited in place');
    expect([...el.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Edit')).toBe(
      false,
    );
  });

  it('deletes an inert machine after the name is typed, pinned to uid and resourceVersion', async () => {
    const { el, client, settle, button, type } = await detail(orphan());
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    expect(el.textContent).toContain('Deleting it removes only this object');
    button('Delete machine')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#delete-confirm'));
    expect(button('Delete cp-abc')!.disabled).toBe(true);
    type('delete-confirm', 'cp-abc');
    await settle();
    button('Delete cp-abc')!.click();
    await vi.waitFor(() => expect(nav).toHaveBeenCalledWith(['/machines']));
    expect(client.writes).toEqual([
      {
        op: 'delete',
        dryRun: false,
        body: {
          ref: {
            kind: { group: 'infrastructure.cluster.x-k8s.io', kind: 'Beskar7Machine' },
            namespace: 'team-a',
            name: 'cp-abc',
            uid: 'uid-cp-abc',
          },
          resourceVersion: '9',
        },
      },
    ]);
  });

  it('warns that an ownerless machine with the finalizer stays in deletion', async () => {
    const { el, settle, button, type } = await detail(
      orphan(['beskar7machine.infrastructure.cluster.x-k8s.io']),
    );
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    expect(el.textContent).toContain('does not finish until an owner Machine is set again');
    button('Delete machine')!.click();
    await settle();
    type('delete-confirm', 'cp-abc');
    await settle();
    button('Delete cp-abc')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(document.activeElement).toBe(el.querySelector('#delete-requested'));
    });
    expect(nav).not.toHaveBeenCalled();
  });

  it('withdraws the confirmation when the machine gains an owner', async () => {
    const m = orphan();
    const { el, client, settle, button, type } = await detail(m);
    button('Delete machine')!.click();
    await settle();
    type('delete-confirm', 'cp-abc');
    await vi.waitFor(() => expect(client.watching('Beskar7Machine')).toBe(true));
    client.emit('Beskar7Machine', 'MODIFIED', machine({ resourceVersion: '10' }));
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-confirm')).toBeNull();
    });
    expect(el.textContent).toContain('Nothing was deleted');
    expect(el.textContent).toContain('Release the host through Cluster API');
    expect(client.writes).toEqual([]);
  });

  it('shows a refused delete and disables delete when it is denied', async () => {
    const client = new KindResourceClient({ Beskar7Machine: [orphan()] });
    client.failWrite = Code.PermissionDenied;
    const { el, settle, button, type } = await detail(orphan(), [], client);
    button('Delete machine')!.click();
    await settle();
    type('delete-confirm', 'cp-abc');
    await settle();
    button('Delete cp-abc')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-error')?.textContent).toContain('refused');
    });
    TestBed.resetTestingModule();

    const denied = new KindResourceClient({ Beskar7Machine: [orphan()] });
    denied.allowed = false;
    const d = await detail(orphan(), [], denied);
    await vi.waitFor(async () => {
      await d.settle();
      expect(d.button('Delete machine')?.disabled).toBe(true);
    });
    expect(d.el.textContent).toContain('not permitted to delete this machine');
  });
});
