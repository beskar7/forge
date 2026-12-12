import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import type { KubeObject } from '../../core/k8s';
import { NamespaceService } from '../../core/namespace.service';
import { KindResourceClient } from '../../../testing/kind-resource-client';
import { ClusterDetailComponent } from './cluster-detail/cluster-detail.component';
import { ClusterListComponent } from './cluster-list/cluster-list.component';
import { b7machine, capiMachine, cluster, group } from '../../../testing/cluster-fixtures';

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
  const text = () => el.textContent?.replace(/\s+/g, ' ') ?? '';
  const button = (t: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === t);
  return { f, el, settle, text, button };
}

const docker = () =>
  cluster({
    metadata: { name: 'kind', namespace: 'team-a', uid: 'u-kind', resourceVersion: '1' },
    spec: {
      infrastructureRef: {
        apiGroup: 'infrastructure.cluster.x-k8s.io',
        kind: 'DockerCluster',
        name: 'kind',
      },
    },
    status: {},
  });

const kairosCP = {
  apiVersion: 'controlplane.cluster.x-k8s.io/v1beta2',
  kind: 'KairosControlPlane',
  metadata: { name: 'prod-cp', namespace: 'team-a', uid: 'u-cp', resourceVersion: '1' },
  spec: {
    replicas: 1,
    version: 'v1.34.8',
    distribution: 'k3s',
    machineTemplate: {
      infrastructureRef: {
        apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
        kind: 'Beskar7MachineTemplate',
        name: 'cp-v1',
      },
    },
  },
  status: { replicas: 1, readyReplicas: 1, initialization: { controlPlaneInitialized: true } },
};

const b7cluster = {
  apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
  kind: 'Beskar7Cluster',
  metadata: { name: 'prod', namespace: 'team-a', uid: 'u-b7c', resourceVersion: '1' },
  spec: { setNodeProviderID: true },
  status: {
    ready: true,
    controlPlaneEndpoint: { host: '192.0.2.10', port: 6443 },
    failureDomains: [{ name: 'rack-a', controlPlane: true }],
  },
};

describe('ClusterListComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists clusters and filters to Beskar7 infrastructure', async () => {
    configure(new KindResourceClient({ Cluster: [cluster(), docker()] }));
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle, text } = await render(ClusterListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('tbody tr').length).toBe(2);
    });
    expect(text()).toContain('KairosControlPlane');
    expect(text()).toContain('1 of 2 ready');
    expect(text()).toContain('Other provider');
    const only = el.querySelector<HTMLInputElement>('.toolbar input[type=checkbox]')!;
    only.checked = true;
    only.dispatchEvent(new Event('change'));
    await settle();
    const rows = [...el.querySelectorAll('tbody tr')];
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toContain('prod');
  });

  it('explains an empty list', async () => {
    configure(new KindResourceClient({ Cluster: [] }));
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { settle, text } = await render(ClusterListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('No clusters');
    });
  });
});

describe('ClusterDetailComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  function full() {
    return new KindResourceClient({
      Cluster: [cluster()],
      Beskar7Cluster: [b7cluster as KubeObject],
      KairosControlPlane: [kairosCP as KubeObject],
      Machine: [
        capiMachine('cp-0', { 'cluster.x-k8s.io/control-plane': '' }),
        capiMachine('md-0', {}, { owner: ['MachineSet', 'workers-abc'] }),
        capiMachine('other', {}, { cluster: 'staging' }),
      ],
      MachineSet: [group('MachineSet', 'workers-abc', { owner: ['MachineDeployment', 'workers'] })],
      MachineDeployment: [group('MachineDeployment', 'workers')],
      Beskar7Machine: [b7machine({ name: 'cp-0-b7', namespace: 'team-a' })],
    });
  }

  it('shows infrastructure, control plane and the machine tree down to hosts', async () => {
    configure(full());
    const { el, settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('MachineDeployment workers');
    });
    const t = text();
    expect(t).toContain('Beskar7 infrastructure');
    expect(t).toContain('192.0.2.10:6443');
    expect(t).toContain('rack-a');
    expect(t).toMatch(/Sets node provider IDs\s*Yes/);
    expect(t).toContain('KairosControlPlane');
    expect(t).toContain('k3s');
    expect(t).not.toContain('other');
    const links = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toContain('/machines/team-a/cp-0-b7');
    expect(links).toContain('/hosts/hw/cp0');
    expect(links).toContain('/templates/team-a/cp-v1');
    expect(links).toContain('/templates/team-a/workers-v1');
    // md-0's Beskar7Machine is not visible: named, marked not found.
    expect(t).toContain('Beskar7Machine md-0-b7');
    expect(t).toContain('Not found');
  });

  it('scales a deployment and pauses the cluster from the page', async () => {
    const client = full();
    // Answer lists late, as a server does, so the page is drawn meanwhile.
    const list = client.list.bind(client);
    client.list = async (req) => {
      await new Promise((r) => setTimeout(r, 20));
      return list(req);
    };
    configure(client);
    const { f, el, settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    const there = (selector: string) =>
      vi.waitFor(async () => {
        await settle();
        const found = el.querySelector<HTMLElement>(selector);
        expect(found).not.toBeNull();
        return found!;
      });
    (await there('app-pause-cluster #pause-start')).click();
    (await there('app-pause-cluster button[type=submit]')).click();
    await there('#pause-saved');
    (await there('app-scale-deployment [data-part=start]')).click();
    const count = (await there('app-scale-deployment [data-part=count]')) as HTMLInputElement;
    count.value = '3';
    count.dispatchEvent(new Event('input'));
    await settle();
    (await there('app-scale-deployment button[type=submit]')).click();
    // The page reads the machines again without losing the result or focus.
    // Draw while that is under way: settle() would wait until it is over.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 5));
      f.detectChanges();
    }
    expect(text()).toContain('Set to 3');
    expect(document.activeElement?.getAttribute('data-part')).toBe('done');
    expect(client.writes.map((w) => (w.body as KubeObject).kind)).toEqual([
      'Cluster',
      'MachineDeployment',
    ]);
  });

  it('tells the scale form that the cluster is paused', async () => {
    const client = full();
    const c = cluster();
    c.spec!.paused = true;
    client.objects['Cluster'] = [c];
    configure(client);
    const { el, settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('app-scale-deployment [data-part=start]')).not.toBeNull();
    });
    el.querySelector<HTMLButtonElement>('app-scale-deployment [data-part=start]')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('app-scale-deployment [data-part=count]')).not.toBeNull();
    });
    const count = el.querySelector<HTMLInputElement>('app-scale-deployment [data-part=count]')!;
    count.value = '3';
    count.dispatchEvent(new Event('input'));
    await settle();
    expect(text()).toContain('it happens once the cluster is resumed');
  });

  it('says the node sets its own provider ID when Beskar7 does not', async () => {
    const client = full();
    client.objects['Beskar7Cluster'] = [{ ...b7cluster, spec: {} } as KubeObject];
    configure(client);
    const { settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('No: the node sets its own (in its image or cloud-config)');
    });
  });

  it('says when lists could not be read and the tree may be incomplete', async () => {
    const client = full();
    client.failList = { kinds: ['MachineSet'], code: Code.PermissionDenied };
    configure(client);
    const { settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('Could not be listed completely: MachineSets');
    });
  });

  it('shows a cluster of another provider without Beskar7 sections', async () => {
    configure(new KindResourceClient({ Cluster: [docker()] }));
    const { settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'kind',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('not Beskar7');
    });
    expect(text()).not.toContain('Beskar7 infrastructure');
    expect(text()).toContain('No machines belong to this cluster yet');
  });

  it('reports a missing cluster', async () => {
    configure(new KindResourceClient({ Cluster: [] }));
    const { settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'gone',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('Cluster not found');
    });
  });

  it('lists each machine under its group, with named tables', async () => {
    configure(full());
    const { el, settle } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('section.machines table').length).toBe(2);
    });
    const tables = [...el.querySelectorAll('section.machines table')];
    const names = (t: Element) =>
      [...t.querySelectorAll('tbody tr td:first-child')].map((td) => td.textContent?.trim());
    expect(tables[0].querySelector('caption')?.textContent?.trim()).toBe('Control plane machines');
    expect(names(tables[0])).toEqual(['cp-0']);
    expect(tables[1].querySelector('caption')?.textContent?.trim()).toBe('Machines of workers');
    expect(names(tables[1])).toEqual(['md-0']);
  });

  it('says "Not read", not "Not found", when Beskar7Machines could not be listed', async () => {
    const client = full();
    client.failList = { kinds: ['Beskar7Machine'], code: Code.PermissionDenied };
    configure(client);
    const { settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toMatch(/Beskar7Machine cp-0-b7\s*Not read/);
    });
    expect(text()).not.toContain('Not found');
  });

  it('does not claim the cluster has no machines when they could not be listed', async () => {
    const client = new KindResourceClient({ Cluster: [cluster()] });
    client.failList = { kinds: ['Machine'], code: Code.PermissionDenied };
    configure(client);
    const { settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('Could not be listed completely: Machines');
    });
    expect(text()).not.toContain('No machines belong');
  });

  it('reads v1beta1 readiness flags and says when none are reported', async () => {
    configure(
      new KindResourceClient({
        Cluster: [
          cluster({ status: { infrastructureReady: true, controlPlaneReady: false } }),
          cluster({
            metadata: { name: 'bare', namespace: 'team-a', uid: 'u-bare', resourceVersion: '1' },
            status: {},
          }),
        ],
      }),
    );
    const { f, settle, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toMatch(/Infrastructure provisioned\s*Yes\s*Control plane initialized\s*No/);
    });
    f.componentRef.setInput('name', 'bare');
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toMatch(
        /Infrastructure provisioned\s*Not reported\s*Control plane initialized\s*Not reported/,
      );
    });
  });

  it('shows only the new cluster after the route changes, and re-reads on Refresh', async () => {
    const client = full();
    client.objects['Cluster'].push(
      cluster({
        metadata: { name: 'staging', namespace: 'team-a', uid: 'u-st', resourceVersion: '1' },
      }),
    );
    configure(client);
    const { f, settle, text, button } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('cp-0');
    });
    f.componentRef.setInput('name', 'staging');
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('other');
    });
    expect(text()).not.toContain('cp-0');
    expect(text()).not.toContain('md-0');
    client.objects['Machine'].push(capiMachine('late', {}, { cluster: 'staging' }));
    button('Refresh')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(text()).toContain('late');
    });
  });

  it('shows the YAML read-only', async () => {
    configure(full());
    const { el, settle, button, text } = await render(ClusterDetailComponent, {
      namespace: 'team-a',
      name: 'prod',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(button('YAML')).toBeDefined();
    });
    button('YAML')!.click();
    await settle();
    expect(text()).toContain('Forge does not edit Clusters, apart from pausing');
    expect(el.querySelector('button[type=submit]')).toBeNull();
  });
});
