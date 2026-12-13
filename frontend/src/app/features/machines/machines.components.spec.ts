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
import { machine } from '../../../testing/machine-fixtures';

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
    expect(rows[1].slice(0, 2)).toEqual(['wk-1', 'FailedNoHost: none']);
    expect(el.querySelector('a[href="/hosts/hw/cp0"]')).not.toBeNull();
    expect(el.querySelector('.reason')?.textContent).toBe('NoHost: none');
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
      metadata: { name: 'cp0', namespace: 'team-a', uid: 'h1', resourceVersion: '1' },
      spec: {
        consumerRef: {
          apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
          kind: 'Beskar7Machine',
          namespace: 'team-a',
          name: 'cp-abc',
        },
      },
      status: { state: 'InUse' },
    } as PhysicalHost;
    const m = machine();
    // Before providerID is set, the host is found by its consumerRef.
    delete m.spec!.providerID;
    m.spec!.hostSelector = { matchLabels: { rack: 'b' } };
    const { el } = await detail(m, [claimed]);
    await vi.waitFor(() => expect(el.querySelector('a[href="/hosts/team-a/cp0"]')).not.toBeNull());
    const text = el.textContent!.replace(/\s+/g, ' ');
    expect(text).toMatch(/Managed by\s*Machine prod-cp-xyz/);
    expect(text).toContain('InUse');
    expect(el.querySelector('a[href="/pools/rack-a"]')).not.toBeNull();
    expect(text).toMatch(/Host selector\s*rack=b/);
    expect(text).toContain('sha256:aaaa');
  });

  it('shows the provisioning steps from the machine and its claimed host', async () => {
    const m = machine();
    m.status = {
      phase: 'Provisioning',
      conditions: [
        {
          type: 'PhysicalHostAssociated',
          status: 'True',
          lastTransitionTime: '2026-12-11T10:01:00Z',
        },
        { type: 'BootstrapDataReady', status: 'True', lastTransitionTime: '2026-12-11T10:02:00Z' },
      ],
    };
    const claimed = {
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHost',
      metadata: { name: 'cp0', namespace: 'hw', uid: 'h1', resourceVersion: '1' },
      spec: { consumerRef: { kind: 'Beskar7Machine', namespace: 'team-a', name: 'cp-abc' } },
      status: {
        state: 'Deploying',
        inspectionPhase: 'Complete',
        deployingTimestamp: '2026-12-11T10:08:00Z',
      },
    } as PhysicalHost;
    const { el } = await detail(m, [claimed]);
    await vi.waitFor(() => expect(el.querySelectorAll('ol.lifecycle li').length).toBe(6));
    const steps = [...el.querySelectorAll('ol.lifecycle li')].map(
      (li) =>
        `${li.querySelector('.title')!.textContent!.trim()} ${li.querySelector('app-status-plate')!.textContent!.trim()}`,
    );
    expect(steps).toEqual([
      'Host claimed Done',
      'Bootstrap data Done',
      'Inspection Done',
      'Hardware check Done',
      'Image written In progress',
      'Machine ready Not reached',
    ]);
    expect(el.querySelector('ol.lifecycle li[aria-current=step]')?.textContent).toContain(
      'Image written',
    );
  });

  it('sends an owned machine to Cluster API instead of offering delete', async () => {
    const { el, client, button } = await detail(machine());
    expect(el.textContent).toContain('Release the host through Cluster API');
    expect(button('Delete machine')).toBeUndefined();
    expect(button('Delete Cluster API Machine')).toBeDefined();
    expect(client.writes).toEqual([]);
  });

  it('treats a machine a MachineSet created as managed by Cluster API', async () => {
    const m = machine({
      ownerReferences: [
        {
          apiVersion: 'cluster.x-k8s.io/v1beta2',
          kind: 'MachineSet',
          name: 'ms-1',
          uid: 'ms',
          controller: true,
        },
      ],
      annotations: { 'infrastructure.cluster.x-k8s.io/force-release': 'true' },
    });
    const { el, button } = await detail(m);
    expect(el.textContent).toContain('Cluster API manages this machine (MachineSet ms-1)');
    expect(el.textContent).toContain('force-release is set');
    expect(button('Delete machine')).toBeUndefined();
  });

  it('says the host is unknown when hosts cannot be listed', async () => {
    const client = new KindResourceClient({ Beskar7Machine: [], PhysicalHost: [] });
    const m = machine();
    delete m.spec!.providerID;
    client.failList = { kinds: ['PhysicalHost'], code: Code.PermissionDenied };
    const c = new KindResourceClient({ Beskar7Machine: [m] });
    c.failList = client.failList;
    const { el, settle } = await detail(m, [], c);
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('Unknown: hosts in this namespace cannot be listed');
    });
    expect(el.textContent).not.toContain('Not claimed');
  });

  it('builds the steps from the phase when the claimed host cannot be read', async () => {
    const m = machine();
    m.status = {
      phase: 'Inspecting',
      conditions: [
        {
          type: 'PhysicalHostAssociated',
          status: 'True',
          lastTransitionTime: '2026-12-11T10:01:00Z',
        },
        { type: 'BootstrapDataReady', status: 'True', lastTransitionTime: '2026-12-11T10:02:00Z' },
      ],
    };
    const c = new KindResourceClient({ Beskar7Machine: [m] });
    c.failList = { kinds: ['PhysicalHost'], code: Code.PermissionDenied };
    const { el, settle } = await detail(m, [], c);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('ol.lifecycle li[aria-current=step] .title')?.textContent).toContain(
        'Inspection',
      );
    });
    // No host-side time without the host, and the page says why.
    expect(el.querySelector('ol.lifecycle li[aria-current=step] time')).toBeNull();
    expect(el.textContent).toContain('host-side times are missing');
  });

  it('does not call an unclaimed host hidden', async () => {
    const m = machine();
    delete m.spec!.providerID;
    m.status = { phase: 'Pending', conditions: [] };
    const { el } = await detail(m, []);
    await vi.waitFor(() => expect(el.querySelector('ol.lifecycle')).not.toBeNull());
    expect(el.textContent).not.toContain('host-side times are missing');
  });

  it('flags only failed machines, not ones still provisioning', async () => {
    const provisioning = machine(
      {},
      {
        status: {
          phase: 'Provisioning',
          conditions: [{ type: 'Ready', status: 'False', reason: 'Provisioning' }],
        },
      },
    );
    const p = await detail(provisioning);
    expect(p.el.querySelector('.b7-tone-error')).toBeNull();
    expect(p.el.textContent).toContain('(Provisioning)');
    TestBed.resetTestingModule();
    const f = await detail(machine({}, { status: { phase: 'Failed' } }));
    expect(f.el.querySelector('.b7-alert.b7-tone-error')?.textContent).toContain(
      'Failed: not retried in place',
    );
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

  it('stays on the page when other finalizers hold the deletion', async () => {
    const { el, settle, button, type } = await detail(orphan(['example.com/hold']));
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    expect(el.textContent).toContain('Other finalizers hold it');
    button('Delete machine')!.click();
    await settle();
    type('delete-confirm', 'cp-abc');
    await settle();
    button('Delete cp-abc')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-requested')).not.toBeNull();
    });
    expect(nav).not.toHaveBeenCalled();
  });

  it('withdraws the confirmation when someone else deletes the machine', async () => {
    const { el, client, settle, button, type } = await detail(orphan(['example.com/hold']));
    button('Delete machine')!.click();
    await settle();
    type('delete-confirm', 'cp-abc');
    await vi.waitFor(() => expect(client.watching('Beskar7Machine')).toBe(true));
    const gone = orphan(['example.com/hold']);
    gone.metadata.resourceVersion = '10';
    gone.metadata.deletionTimestamp = new Date().toISOString();
    client.emit('Beskar7Machine', 'MODIFIED', gone);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-confirm')).toBeNull();
    });
    expect(el.textContent).toContain('Nothing was deleted');
    expect(client.writes).toEqual([]);
  });

  it('drops the outcome of a delete still running when the route changes', async () => {
    const other = machine({ name: 'wk-9', uid: 'u9', ownerReferences: [], finalizers: [] });
    const client = new KindResourceClient({ Beskar7Machine: [orphan(), other] });
    let release!: () => void;
    client.gate = new Promise((r) => (release = r));
    const { el, f, settle, button, type } = await detail(orphan(), [], client);
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    button('Delete machine')!.click();
    await settle();
    type('delete-confirm', 'cp-abc');
    await settle();
    button('Delete cp-abc')!.click();
    await settle();
    f.componentRef.setInput('name', 'wk-9');
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('wk-9');
    });
    release();
    await settle();
    await settle();
    expect(nav).not.toHaveBeenCalled();
    expect(button('Delete machine')?.disabled).toBeFalsy();
    expect(el.querySelector('#delete-requested')).toBeNull();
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
