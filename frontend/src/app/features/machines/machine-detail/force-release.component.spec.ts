import { TestBed } from '@angular/core/testing';
import { Code } from '@connectrpc/connect';

import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { HOST_OPERATIONS_CLIENT, RESOURCE_CLIENT } from '../../../core/api';
import type { Beskar7Machine, PhysicalHost } from '../../../core/k8s';
import { DELETE_FOR_MOVE, MACHINE_FINALIZER, beingReleased } from '../machine-view';
import { ForceReleaseComponent } from './force-release.component';

function machine(over: Partial<Beskar7Machine['metadata']> = {}): Beskar7Machine {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'Beskar7Machine',
    metadata: {
      name: 'm0',
      namespace: 'team-a',
      uid: 'uid-m0',
      resourceVersion: '7',
      deletionTimestamp: '2026-01-01T00:00:00Z',
      finalizers: [MACHINE_FINALIZER],
      ownerReferences: [
        { apiVersion: 'cluster.x-k8s.io/v1beta2', kind: 'Machine', name: 'm0', uid: 'o' },
      ],
      ...over,
    },
  };
}

describe('beingReleased', () => {
  it('holds only while Beskar7 would act on the annotation', () => {
    expect(beingReleased(machine())).toBe(true);
    expect(beingReleased(machine({ deletionTimestamp: undefined }))).toBe(false);
    expect(beingReleased(machine({ finalizers: [] }))).toBe(false);
    expect(beingReleased(machine({ ownerReferences: [] }))).toBe(false);
    expect(beingReleased(machine({ annotations: { [DELETE_FOR_MOVE]: '' } }))).toBe(false);
  });
});

describe('ForceReleaseComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('needs the server to be off and the name typed', async () => {
    const client = new KindResourceClient();
    TestBed.configureTestingModule({
      providers: [
        { provide: RESOURCE_CLIENT, useValue: client.asClient() },
        { provide: HOST_OPERATIONS_CLIENT, useValue: client.asHostClient() },
      ],
    });
    const f = TestBed.createComponent(ForceReleaseComponent);
    f.componentRef.setInput('machine', machine());
    const el = f.nativeElement as HTMLElement;
    const settle = async () => {
      f.detectChanges();
      await f.whenStable();
      f.detectChanges();
    };
    await settle();
    el.querySelector<HTMLButtonElement>('#force-start')!.click();
    await settle();
    // The host is not visible, so nothing is claimed about its cleaning setting.
    expect(el.querySelector('#force-effects')?.textContent).toContain('You cannot see the host');
    const submit = () => el.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const name = el.querySelector<HTMLInputElement>('#force-confirm')!;
    name.value = 'm0';
    name.dispatchEvent(new Event('input'));
    await settle();
    expect(submit().disabled).toBe(true);
    el.querySelector<HTMLInputElement>('#force-off')!.click();
    await settle();
    client.failWrite = Code.FailedPrecondition;
    submit().click();
    await settle();
    expect(el.querySelector('#force-error')).not.toBeNull();
    client.failWrite = null;
    submit().click();
    await settle();
    expect(client.writes[1]).toMatchObject({
      op: 'forceReleaseHost',
      body: { ref: { namespace: 'team-a', name: 'm0', uid: 'uid-m0' }, resourceVersion: '7' },
    });
    expect(el.querySelector('#force-confirm')).toBeNull();
    expect(el.querySelector('#force-start')).toBeNull();
    expect(el.querySelector('#force-sent')).not.toBeNull();
  });

  const host = (mode: string): PhysicalHost => ({
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name: 'cp0', namespace: 'hw', uid: 'uid-cp0', resourceVersion: '1' },
    spec: { cleaning: { mode } },
  });

  async function confirmed(client: KindResourceClient) {
    TestBed.configureTestingModule({
      providers: [
        { provide: RESOURCE_CLIENT, useValue: client.asClient() },
        { provide: HOST_OPERATIONS_CLIENT, useValue: client.asHostClient() },
      ],
    });
    const f = TestBed.createComponent(ForceReleaseComponent);
    f.componentRef.setInput('machine', machine());
    f.componentRef.setInput('host', host('Metadata'));
    const el = f.nativeElement as HTMLElement;
    const settle = async () => {
      f.detectChanges();
      await f.whenStable();
      f.detectChanges();
    };
    await settle();
    el.querySelector<HTMLButtonElement>('#force-start')!.click();
    await settle();
    el.querySelector<HTMLInputElement>('#force-off')!.click();
    const name = el.querySelector<HTMLInputElement>('#force-confirm')!;
    name.value = 'm0';
    name.dispatchEvent(new Event('input'));
    await settle();
    return { f, el, settle };
  }

  it('says a host with cleaning on stays in Cleaning', async () => {
    const { el } = await confirmed(new KindResourceClient());
    const text = el.querySelector('#force-effects')?.textContent ?? '';
    expect(text).toContain('Cleaning is on for this host');
    expect(text).not.toContain('Another machine can then claim');
  });

  it('withdraws when the cleaning setting it described changes', async () => {
    const client = new KindResourceClient();
    const { f, el, settle } = await confirmed(client);
    f.componentRef.setInput('host', host('Disabled'));
    await settle();
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('Nothing was done');
    expect(client.writes).toHaveLength(0);
  });

  it('withdraws when that changes while a refused request is on its way', async () => {
    const client = new KindResourceClient();
    const { f, el, settle } = await confirmed(client);
    let answer!: () => void;
    client.gate = new Promise((resolve) => (answer = resolve));
    client.failWrite = Code.Aborted;
    el.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    f.detectChanges();
    f.componentRef.setInput('host', host('Disabled'));
    f.detectChanges();
    answer();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#force-withdrawn')).not.toBeNull();
    });
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('The host changed meanwhile');
    expect(client.writes).toHaveLength(1);
  });
});
