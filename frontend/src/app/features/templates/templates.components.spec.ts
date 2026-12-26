import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import type { Beskar7MachineTemplate } from '../../core/k8s';
import { NamespaceService } from '../../core/namespace.service';
import { KindResourceClient } from '../../../testing/kind-resource-client';
import { TemplateCreateComponent } from './template-create/template-create.component';
import { TemplateDetailComponent } from './template-detail/template-detail.component';
import { TemplateListComponent } from './template-list/template-list.component';
import { cloned, deployment, template } from '../../../testing/template-fixtures';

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
    const i = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
  };
  return { f, el, settle, button, type };
}

function acknowledge(el: HTMLElement) {
  const ack = el.querySelector<HTMLInputElement>('#delete-ack')!;
  ack.checked = true;
  ack.dispatchEvent(new Event('change'));
}

const ref = {
  apiGroup: 'infrastructure.cluster.x-k8s.io',
  kind: 'Beskar7MachineTemplate',
  name: 'workers-v1',
};

describe('TemplateListComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('lists templates with image, verification, pool, selector and machine count', async () => {
    configure(
      new KindResourceClient({
        Beskar7MachineTemplate: [template()],
        Beskar7Machine: [cloned('m1'), cloned('m2'), cloned('m3', 'other')],
      }),
    );
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle } = await render(TemplateListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('tbody tr').length).toBe(1);
      const cells = [...el.querySelectorAll('tbody td')].map((td) =>
        td.textContent?.replace(/\s+/g, ' ').trim(),
      );
      expect(cells.slice(0, 6)).toEqual([
        'workers-v1',
        'kairos.raw',
        'Digest',
        'rack-a',
        expect.stringContaining('rack=b'),
        '2',
      ]);
    });
    expect(el.querySelector('a[href="/templates/new"]')).not.toBeNull();
  });

  it('hides Create when it is not permitted', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [] });
    client.allowed = false;
    configure(client);
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle } = await render(TemplateListComponent);
    await vi.waitFor(async () => {
      await settle();
      expect(el.textContent).toContain('No Beskar7 machine templates');
      expect(el.querySelector('a[href="/templates/new"]')).toBeNull();
    });
  });
});

describe('TemplateDetailComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function detail(t: Beskar7MachineTemplate, client?: KindResourceClient) {
    client ??= new KindResourceClient({ Beskar7MachineTemplate: [t] });
    configure(client);
    const r = await render(TemplateDetailComponent, {
      namespace: t.metadata.namespace,
      name: t.metadata.name,
    });
    await vi.waitFor(async () => {
      await r.settle();
      expect(r.el.querySelector('[role=tablist]')).not.toBeNull();
      expect(r.el.textContent).not.toContain('Looking for machine deployments');
    });
    return { client, ...r };
  }

  it('shows image, placement, users, machines and the clone link', async () => {
    const client = new KindResourceClient({
      Beskar7MachineTemplate: [template()],
      Beskar7Machine: [cloned('m1')],
      MachineDeployment: [deployment('md-1', ref)],
    });
    const { el, button } = await detail(template(), client);
    const text = el.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('https://images.example/kairos.raw');
    expect(text).toMatch(/Minimum memory\s*32 GB/);
    expect(text).toMatch(/Checked at\s*Claim/);
    expect(text).toContain('MachineDeployment md-1');
    expect(el.querySelector('a[href="/machines/team-a/m1"]')).not.toBeNull();
    expect(el.querySelector('a[href="/pools/rack-a"]')).not.toBeNull();
    expect(el.querySelector('a[href="/templates/new?from=team-a%2Fworkers-v1"]')).not.toBeNull();
    // In use: delete is blocked.
    expect(text).toContain('cannot be deleted while it is in use');
    expect(button('Delete template')!.disabled).toBe(true);
  });

  it('keeps the YAML read-only', async () => {
    const { el, settle } = await detail(template());
    el.querySelector<HTMLButtonElement>('#tab-yaml')!.click();
    await settle();
    expect(el.textContent).toContain('Read only: Templates are not edited in place');
    expect([...el.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Edit')).toBe(
      false,
    );
  });

  it('deletes an unused template after the name is typed, pinned to uid and resourceVersion', async () => {
    const { el, client, settle, button, type } = await detail(template());
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    button('Delete template')!.click();
    await settle();
    type('delete-confirm', 'workers-v1');
    await settle();
    // Control planes of unchecked kinds: the operator must acknowledge.
    expect(button('Delete workers-v1')!.disabled).toBe(true);
    const ack = el.querySelector<HTMLInputElement>('#delete-ack')!;
    ack.checked = true;
    ack.dispatchEvent(new Event('change'));
    await settle();
    button('Delete workers-v1')!.click();
    await vi.waitFor(() => expect(nav).toHaveBeenCalledWith(['/templates']));
    expect(client.writes).toEqual([
      {
        op: 'delete',
        dryRun: false,
        body: {
          ref: {
            kind: { group: 'infrastructure.cluster.x-k8s.io', kind: 'Beskar7MachineTemplate' },
            namespace: 'team-a',
            name: 'workers-v1',
            uid: 'uid-t1',
          },
          resourceVersion: '5',
        },
      },
    ]);
  });

  it('checks users again before deleting and refuses when one appeared', async () => {
    const { el, client, settle, button, type } = await detail(template());
    button('Delete template')!.click();
    await settle();
    type('delete-confirm', 'workers-v1');
    acknowledge(el);
    await settle();
    // A deployment starts naming the template while the operator confirms.
    client.objects['MachineDeployment'] = [deployment('md-new', ref)];
    button('Delete workers-v1')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(document.activeElement).toBe(el.querySelector('#delete-withdrawn'));
    });
    expect(el.textContent).toContain('now uses this template, so it was not deleted');
    expect(el.textContent).toContain('MachineDeployment md-new');
    expect(client.writes).toEqual([]);
  });

  it('withdraws the confirmation when the template is replaced', async () => {
    const { el, client, settle, button, type } = await detail(template());
    button('Delete template')!.click();
    await settle();
    type('delete-confirm', 'workers-v1');
    await vi.waitFor(() => expect(client.watching('Beskar7MachineTemplate')).toBe(true));
    client.emit('Beskar7MachineTemplate', 'DELETED', template());
    client.emit(
      'Beskar7MachineTemplate',
      'ADDED',
      template({ uid: 'uid-new', resourceVersion: '6' }),
    );
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#delete-confirm')).toBeNull();
    });
    expect(el.textContent).toContain('Nothing was deleted');
    expect(client.writes).toEqual([]);
  });

  it('does not offer delete while users cannot be checked', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    client.failList = { kinds: ['MachineDeployment'], code: Code.PermissionDenied };
    const { el, button } = await detail(template(), client);
    expect(el.textContent).toContain('Not checked: MachineDeployments could not be listed');
    expect(el.textContent).toContain(
      'cannot be deleted from here while its users cannot be checked',
    );
    expect(button('Delete template')!.disabled).toBe(true);
  });

  it('treats a user kind the cluster does not serve as no users', async () => {
    // Installs without the Kairos provider: the gateway answers Unimplemented.
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    client.failList = { kinds: ['KairosControlPlane'], code: Code.Unimplemented };
    const { el, button } = await detail(template(), client);
    expect(el.textContent).not.toContain('Not checked');
    expect(button('Delete template')!.disabled).toBe(false);
  });

  it('still blocks delete when a core Cluster API kind answers Unimplemented', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    client.failList = { kinds: ['MachineDeployment'], code: Code.Unimplemented };
    const { el, button } = await detail(template(), client);
    expect(el.textContent).toContain('Not checked: MachineDeployments');
    expect(button('Delete template')!.disabled).toBe(true);
  });

  it('refuses the delete when the users cannot be read again', async () => {
    const { el, client, settle, button, type } = await detail(template());
    button('Delete template')!.click();
    await settle();
    type('delete-confirm', 'workers-v1');
    acknowledge(el);
    await settle();
    client.failList = { kinds: ['KubeadmControlPlane'], code: Code.Unavailable };
    button('Delete workers-v1')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(document.activeElement).toBe(el.querySelector('#delete-withdrawn'));
    });
    expect(el.textContent).toContain('could not be checked again (KubeadmControlPlanes)');
    expect(client.writes).toEqual([]);
  });

  it('withdraws the confirmation when the template is modified, and sends the confirmed version', async () => {
    const { el, client, settle, button, type } = await detail(template());
    button('Delete template')!.click();
    await settle();
    type('delete-confirm', 'workers-v1');
    await vi.waitFor(() => expect(client.watching('Beskar7MachineTemplate')).toBe(true));
    const owned = template({
      resourceVersion: '7',
      ownerReferences: [
        { apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Cluster', name: 'prod', uid: 'c' },
      ],
    });
    client.emit('Beskar7MachineTemplate', 'MODIFIED', owned);
    await vi.waitFor(async () => {
      await settle();
      expect(document.activeElement).toBe(el.querySelector('#delete-withdrawn'));
    });
    expect(client.writes).toEqual([]);
    // Now owned by a Cluster: the operator must also acknowledge its control plane.
    expect(el.textContent).toContain('Owned by Cluster prod');
    button('Delete template')!.click();
    await settle();
    type('delete-confirm', 'workers-v1');
    await settle();
    expect(button('Delete workers-v1')!.disabled).toBe(true);
    const ack = el.querySelector<HTMLInputElement>('#delete-ack')!;
    ack.checked = true;
    ack.dispatchEvent(new Event('change'));
    await settle();
    button('Delete workers-v1')!.click();
    await vi.waitFor(() => expect(client.writes.length).toBe(1));
    expect((client.writes[0].body as { resourceVersion: string }).resourceVersion).toBe('7');
  });

  it('sends topology-managed templates to the ClusterClass instead of cloning', async () => {
    const t = template({ labels: { 'topology.cluster.x-k8s.io/owned': '' } });
    const { el } = await detail(t);
    expect(el.textContent).toContain('change it through the ClusterClass');
    expect(el.querySelector('a[href^="/templates/new"]')).toBeNull();
  });
});

describe('TemplateCreateComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('validates, reviews, dry-runs and creates a template', async () => {
    const client = new KindResourceClient({});
    configure(client);
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { el, settle, button, type } = await render(TemplateCreateComponent);
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate');
    button('Review')!.click();
    await settle();
    expect(el.querySelector('#name')!.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(el.querySelector('#name'));
    type('name', 'workers-v1');
    type('targetImageURL', 'https://i.example/x.raw');
    type('targetImageDigest', 'sha256:' + 'c'.repeat(64));
    type('inspectionImageURL', 'https://i.example/i.ipxe');
    type('hostLabels', 'rack=b');
    type('minCPUCores', '4');
    await settle();
    button('Review')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#review-title'));
    expect(el.querySelector('pre')!.textContent).toContain('minCPUCores: 4');
    button('Create template')!.click();
    await vi.waitFor(() =>
      expect(nav).toHaveBeenCalledWith(['/templates', 'team-a', 'workers-v1']),
    );
    expect(client.writes.map((w) => [w.op, w.dryRun])).toEqual([
      ['create', true],
      ['create', false],
    ]);
  });

  it('clones a template under the next name, carrying what the form does not edit', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    configure(client);
    const { el, settle, button } = await render(TemplateCreateComponent, {
      from: 'team-a/workers-v1',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector<HTMLInputElement>('#name')!.value).toBe('workers-v2');
    });
    expect(el.textContent).toContain('A copy of team-a/workers-v1');
    expect(el.textContent).toContain('the labels and annotations given to each machine');
    expect(el.textContent).toContain('set-based host selector rules');
    button('Review')!.click();
    await settle();
    expect(el.textContent).toContain('point the machine deployment or control plane at workers-v2');
    button('Create template')!.click();
    await vi.waitFor(() => expect(client.writes.length).toBe(2));
    const body = client.writes[1].body as Beskar7MachineTemplate;
    expect(body.metadata.name).toBe('workers-v2');
    expect(body.spec).toEqual(template().spec);
  });

  it('asks for the image layout, and claims none for one it does not know', async () => {
    const t = template();
    t.spec!.template.spec.targetImageLayout = 'Later';
    const client = new KindResourceClient({ Beskar7MachineTemplate: [t] });
    configure(client);
    const { el, settle, button } = await render(TemplateCreateComponent, {
      from: 'team-a/workers-v1',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector<HTMLInputElement>('#name')!.value).toBe('workers-v2');
    });
    const [kairos, generic] = el.querySelectorAll<HTMLInputElement>('input[name=layout]');
    expect([kairos.checked, generic.checked]).toEqual([false, false]);
    expect(el.textContent).toContain('spec.targetImageLayout');
    expect(el.textContent).not.toContain('A Generic image needs');
    generic.click();
    await settle();
    expect(el.textContent).toContain('A Generic image needs');
    expect(el.textContent).not.toContain('spec.targetImageLayout');
    kairos.click();
    await settle();
    button('Review')!.click();
    await settle();
    // Back to the default, not to the layout of the source.
    expect(el.querySelector('pre')!.textContent).not.toContain('targetImageLayout');
  });

  it('adds, checks and removes required PCI devices', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    configure(client);
    const { el, settle, button, type } = await render(TemplateCreateComponent, {
      from: 'team-a/workers-v1',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector<HTMLInputElement>('#name')!.value).toBe('workers-v2');
    });
    expect(el.textContent).not.toContain('Before you require PCI devices');
    button('Add a PCI device')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#pci-0-vendorID'));
    expect(el.textContent).toContain('Before you require PCI devices');
    // The source checks hardware at claim time.
    expect(el.textContent).toContain('With the check at claim');
    button('Review')!.click();
    await settle();
    const first = el.querySelector('#pci-0-vendorID')!;
    expect(document.activeElement).toBe(first);
    expect(first.getAttribute('aria-describedby')).toBe('err-pci-0-vendorID');
    expect(el.querySelector('#err-pci-0-vendorID')!.textContent).toContain('remove this entry');

    type('pci-0-vendorID', '15b3');
    button('Add a PCI device')!.click();
    await settle();
    type('pci-1-classCode', '0302');
    type('pci-1-minCount', '2');
    await settle();
    el.querySelector<HTMLButtonElement>('#pci-0-remove')!.click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#pci-0-remove'));
    expect(el.querySelector<HTMLInputElement>('#pci-0-vendorID')!.value).toBe('');
    expect(el.querySelector<HTMLInputElement>('#pci-0-classCode')!.value).toBe('0302');
    button('Review')!.click();
    await settle();
    // Unquoted, YAML would read the class as a number.
    expect(el.querySelector('pre')!.textContent).toContain('classCode: "0302"');
    button('Create template')!.click();
    await vi.waitFor(() => expect(client.writes.length).toBe(2));
    const body = client.writes[1].body as Beskar7MachineTemplate;
    expect(body.spec!.template.spec.hardwareRequirements!.pciDevices).toEqual([
      { classCode: '0302', minCount: 2 },
    ]);
  });

  it('allows 16 kinds of PCI device', async () => {
    const t = template();
    t.spec!.template.spec.hardwareRequirements = {
      pciDevices: Array.from({ length: 15 }, () => ({ classCode: '03', minCount: 1, later: 'x' })),
    };
    configure(new KindResourceClient({ Beskar7MachineTemplate: [t] }));
    const { el, settle, button } = await render(TemplateCreateComponent, {
      from: 'team-a/workers-v1',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelectorAll('.pci').length).toBe(15);
    });
    expect(el.textContent!.split('spec.hardwareRequirements.pciDevices[].later').length).toBe(2);
    button('Add a PCI device')!.click();
    await settle();
    expect(el.querySelectorAll('.pci').length).toBe(16);
    expect(button('Add a PCI device')!.disabled).toBe(true);
  });

  it('checks create permission once per namespace, not per keystroke', async () => {
    const client = new KindResourceClient({});
    configure(client);
    TestBed.inject(NamespaceService).selected.set('team-a');
    const { settle, type } = await render(TemplateCreateComponent);
    for (const v of ['w', 'wo', 'wor']) {
      type('name', v);
      type('targetImageURL', 'https://x/' + v);
      await settle();
    }
    await new Promise((r) => setTimeout(r, 500));
    expect(client.checks.filter((c) => c.verb === 'create').length).toBe(1);
    type('namespace', 'team-b');
    await settle();
    await new Promise((r) => setTimeout(r, 500));
    expect(client.checks.filter((c) => c.verb === 'create').length).toBe(2);
  });

  it('returns to an empty form when the clone source is cleared', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    configure(client);
    const { el, f, settle, button } = await render(TemplateCreateComponent, {
      from: 'team-a/workers-v1',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector<HTMLInputElement>('#name')!.value).toBe('workers-v2');
    });
    f.componentRef.setInput('from', undefined);
    await settle();
    expect(el.querySelector<HTMLInputElement>('#name')!.value).toBe('');
    expect(el.textContent).not.toContain('A copy of');
    expect(button('Review')!.disabled).toBe(false);
  });

  it('shows a refused create and a missing source', async () => {
    const client = new KindResourceClient({ Beskar7MachineTemplate: [template()] });
    client.failDryRun = Code.InvalidArgument;
    configure(client);
    const { el, settle, button } = await render(TemplateCreateComponent, {
      from: 'team-a/workers-v1',
    });
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector<HTMLInputElement>('#name')!.value).toBe('workers-v2');
    });
    button('Review')!.click();
    await settle();
    button('Create template')!.click();
    await vi.waitFor(async () => {
      await settle();
      expect(document.activeElement).toBe(el.querySelector('#create-error'));
    });
    expect(client.writes.map((w) => w.dryRun)).toEqual([true]);
    TestBed.resetTestingModule();

    configure(new KindResourceClient({ Beskar7MachineTemplate: [] }));
    const m = await render(TemplateCreateComponent, { from: 'team-a/gone' });
    await vi.waitFor(async () => {
      await m.settle();
      expect(m.el.textContent).toContain('Template team-a/gone was not found');
    });
  });
});
