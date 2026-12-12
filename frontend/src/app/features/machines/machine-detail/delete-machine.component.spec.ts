import { TestBed } from '@angular/core/testing';
import { Code } from '@connectrpc/connect';

import { b7machine, capiMachine, cluster } from '../../../../testing/cluster-fixtures';
import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { RESOURCE_CLIENT } from '../../../core/api';
import { DeleteMachineComponent } from './delete-machine.component';

async function opened(client: KindResourceClient) {
  TestBed.configureTestingModule({
    providers: [{ provide: RESOURCE_CLIENT, useValue: client.asClient() }],
  });
  const m = b7machine({ name: 'md-0-b7', namespace: 'team-a' });
  m.metadata.ownerReferences = [
    { apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Machine', name: 'md-0', uid: 'uid-md-0' },
  ];
  const f = TestBed.createComponent(DeleteMachineComponent);
  f.componentRef.setInput('machine', m);
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      f.detectChanges();
      await f.whenStable();
      await new Promise((r) => setTimeout(r));
    }
    f.detectChanges();
  };
  await settle();
  el.querySelector<HTMLButtonElement>('#del-start')!.click();
  await settle();
  const type = async (value: string) => {
    const i = el.querySelector<HTMLInputElement>('#del-confirm')!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
    await settle();
  };
  const submit = () => el.querySelector<HTMLButtonElement>('button[type=submit]')!;
  return { f, el, settle, type, submit };
}

describe('DeleteMachineComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('deletes the Cluster API Machine it showed, after its name is typed', async () => {
    const worker = capiMachine('md-0', {}, { owner: ['MachineSet', 'workers-abc'] });
    const client = new KindResourceClient({ Machine: [worker] });
    const { el, settle, type, submit } = await opened(client);
    expect(el.textContent).toContain('creates a replacement');
    await type('md-0-b7');
    expect(submit().disabled).toBe(true);
    await type('md-0');
    client.failWrite = Code.Aborted;
    submit().click();
    await settle();
    expect(el.querySelector('#del-error')).not.toBeNull();
    expect(submit().disabled).toBe(true);
    client.failWrite = null;
    await type('md-0');
    submit().click();
    await settle();
    expect(client.writes[1]).toMatchObject({
      op: 'delete',
      body: {
        ref: { kind: { kind: 'Machine' }, name: 'md-0', uid: 'uid-md-0' },
        resourceVersion: '1',
      },
    });
    expect(el.querySelector('#del-sent')).not.toBeNull();
  });

  it('does not offer it for a machine a control plane manages', async () => {
    const cp = capiMachine('md-0');
    cp.metadata.ownerReferences = [
      {
        apiVersion: 'controlplane.cluster.x-k8s.io/v1beta2',
        kind: 'KubeadmControlPlane',
        name: 'cp',
        uid: 'u',
      },
    ];
    const { el } = await opened(new KindResourceClient({ Machine: [cp] }));
    expect(el.querySelector('button[type=submit]')).toBeNull();
    expect(el.textContent).toContain('KubeadmControlPlane cp manages this machine');
  });

  it('says that the deletion runs when only the answer was lost', async () => {
    const client = new KindResourceClient({ Machine: [capiMachine('md-0')] });
    const { el, settle, type, submit } = await opened(client);
    await type('md-0');
    const going = capiMachine('md-0');
    going.metadata.deletionTimestamp = '2026-01-01T00:00:00Z';
    client.objects['Machine'] = [going];
    client.failWrite = Code.Unavailable;
    submit().click();
    await settle();
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelector('#del-sent')).not.toBeNull();
  });

  it('refuses a Machine recreated under the same name', async () => {
    const other = capiMachine('md-0');
    other.metadata.uid = 'uid-new';
    const { el } = await opened(new KindResourceClient({ Machine: [other] }));
    expect(el.querySelector('form')).toBeNull();
    expect(el.querySelector('#del-error')?.textContent).toContain('recreated');
  });

  it('reads whether the cluster is paused', async () => {
    const c = cluster();
    c.spec!.paused = true;
    const { el } = await opened(
      new KindResourceClient({ Machine: [capiMachine('md-0')], Cluster: [c] }),
    );
    expect(el.textContent).toContain('The cluster was paused when this opened');
  });

  it('sends one request, and drops its result for another machine', async () => {
    const client = new KindResourceClient({ Machine: [capiMachine('md-0')] });
    const { f, el, settle, type } = await opened(client);
    await type('md-0');
    let answer!: () => void;
    client.gate = new Promise((resolve) => (answer = resolve));
    const form = el.querySelector('form')!;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    f.detectChanges();
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    f.componentRef.setInput('machine', b7machine({ name: 'other', namespace: 'team-a' }));
    f.detectChanges();
    answer();
    await settle();
    expect(client.writes).toHaveLength(1);
    expect(el.querySelector('#del-sent')).toBeNull();
  });

  it('says why when the Machine cannot be read', async () => {
    const { el } = await opened(new KindResourceClient());
    expect(el.querySelector('#del-error')).not.toBeNull();
    expect(el.querySelector('form')).toBeNull();
  });
});
