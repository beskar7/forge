import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Code } from '@connectrpc/connect';

import { cluster, group } from '../../../../testing/cluster-fixtures';
import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { RESOURCE_CLIENT } from '../../../core/api';
import type { CapiCluster, CapiMachineGroup } from '../cluster-view';
import { PauseClusterComponent } from './pause-cluster.component';
import { ScaleDeploymentComponent } from './scale-deployment.component';

async function render<T>(component: Type<T>, client: KindResourceClient, input: object) {
  TestBed.configureTestingModule({
    providers: [{ provide: RESOURCE_CLIENT, useValue: client.asClient() }],
  });
  const f = TestBed.createComponent(component);
  for (const [k, v] of Object.entries(input)) {
    f.componentRef.setInput(k, v);
  }
  document.body.appendChild(f.nativeElement);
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
  const type = async (part: string, value: string) => {
    const i = el.querySelector<HTMLInputElement>(`[data-part=${part}]`)!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
    await settle();
  };
  const submit = () => el.querySelector<HTMLButtonElement>('button[type=submit]')!;
  return { f, el, settle, type, submit };
}

describe('ScaleDeploymentComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  const listed = () => group('MachineDeployment', 'workers');
  /** What the API server has now: scaled to 3 since the page listed it. */
  const live = (): CapiMachineGroup => {
    const d = listed();
    d.metadata.resourceVersion = '9';
    d.spec!.replicas = 3;
    return d;
  };

  it('starts from the current count and scales up without the name', async () => {
    const client = new KindResourceClient({ MachineDeployment: [live()] });
    const { f, el, settle, type, submit } = await render(ScaleDeploymentComponent, client, {
      deployment: listed(),
    });
    let emitted = 0;
    f.componentInstance.scaled.subscribe(() => emitted++);
    el.querySelector<HTMLButtonElement>('[data-part=start]')!.click();
    await settle();
    expect(el.querySelector<HTMLInputElement>('[data-part=count]')!.value).toBe('3');
    expect(submit().disabled).toBe(true);
    await type('count', '4');
    expect(el.querySelector('[data-part=confirm]')).toBeNull();
    submit().click();
    await settle();
    expect(client.writes).toHaveLength(1);
    expect(client.writes[0].body).toMatchObject({
      metadata: { resourceVersion: '9' },
      spec: { replicas: 4, clusterName: 'prod' },
    });
    expect(emitted).toBe(1);
    expect(document.activeElement?.getAttribute('data-part')).toBe('done');
  });

  it('needs the name to scale down, for that number only', async () => {
    const client = new KindResourceClient({ MachineDeployment: [live()] });
    const { el, settle, type, submit } = await render(ScaleDeploymentComponent, client, {
      deployment: listed(),
    });
    el.querySelector<HTMLButtonElement>('[data-part=start]')!.click();
    await settle();
    await type('count', '2');
    expect(submit().disabled).toBe(true);
    await type('confirm', 'workers');
    expect(submit().disabled).toBe(false);
    await type('count', '0');
    expect(submit().disabled).toBe(true);
    expect(client.writes).toHaveLength(0);
  });

  it('shows the new state after a conflict and asks again', async () => {
    const client = new KindResourceClient({ MachineDeployment: [live()] });
    const { el, settle, type, submit } = await render(ScaleDeploymentComponent, client, {
      deployment: listed(),
    });
    el.querySelector<HTMLButtonElement>('[data-part=start]')!.click();
    await settle();
    await type('count', '2');
    await type('confirm', 'workers');
    const changed = live();
    changed.metadata.resourceVersion = '10';
    changed.spec!.replicas = 5;
    client.objects['MachineDeployment'] = [changed];
    client.failWrite = Code.Aborted;
    submit().click();
    await settle();
    expect(el.querySelector('[data-part=error]')).not.toBeNull();
    expect(el.textContent).toContain('now 5');
    expect(el.textContent).toContain('picks 3 machines');
    expect(submit().disabled).toBe(true);
  });
});

describe('ScaleDeploymentComponent while things change', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function typed() {
    const client = new KindResourceClient({
      MachineDeployment: [group('MachineDeployment', 'workers')],
    });
    const r = await render(ScaleDeploymentComponent, client, {
      deployment: group('MachineDeployment', 'workers'),
      clusterPaused: true,
    });
    r.el.querySelector<HTMLButtonElement>('[data-part=start]')!.click();
    await r.settle();
    await r.type('count', '0');
    await r.type('confirm', 'workers');
    return { client, ...r };
  }

  it('withdraws the confirmation when the cluster is resumed', async () => {
    const { client, f, el, settle } = await typed();
    f.componentRef.setInput('clusterPaused', false);
    await settle();
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('The count was not changed');
    expect(client.writes).toHaveLength(0);
  });

  it('does not claim that nothing changed after a lost answer', async () => {
    const { client, f, el, settle, submit } = await typed();
    client.failWrite = Code.Unavailable;
    submit().click();
    await settle();
    expect(el.querySelector('[data-part=error]')).not.toBeNull();
    f.componentRef.setInput('clusterPaused', false);
    await settle();
    expect(el.querySelector('[data-part=withdrawn]')).not.toBeNull();
    expect(el.textContent).not.toContain('was not changed');
  });

  it('sends one request however often it is submitted', async () => {
    const { client, f, el, settle } = await typed();
    let answer!: () => void;
    client.gate = new Promise((resolve) => (answer = resolve));
    const form = el.querySelector('form')!;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    f.detectChanges();
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    f.componentRef.setInput('clusterPaused', false);
    f.detectChanges();
    expect(el.textContent).not.toContain('The count was not changed');
    answer();
    await settle();
    expect(client.writes).toHaveLength(1);
    expect(el.querySelector('[data-part=done]')).not.toBeNull();
  });
});

describe('PauseClusterComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('pauses after a confirmation, and closes when the state changes', async () => {
    const client = new KindResourceClient();
    const { f, el, settle, submit } = await render(PauseClusterComponent, client, {
      cluster: cluster(),
    });
    el.querySelector<HTMLButtonElement>('#pause-start')!.click();
    await settle();
    expect(client.writes).toHaveLength(0);
    submit().click();
    await settle();
    expect(client.writes[0]).toMatchObject({ op: 'update', body: { spec: { paused: true } } });
    expect(el.querySelector('#pause-saved')?.textContent).toContain('was paused');

    el.querySelector<HTMLButtonElement>('#pause-start')!.click();
    await settle();
    expect(el.querySelector('form')).not.toBeNull();
    const paused: CapiCluster = cluster();
    paused.spec!.paused = true;
    f.componentRef.setInput('cluster', paused);
    await settle();
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('Resume');
  });

  it('drops its result when somebody else changes the state back', async () => {
    const client = new KindResourceClient();
    const { f, el, settle, submit } = await render(PauseClusterComponent, client, {
      cluster: cluster(),
    });
    el.querySelector<HTMLButtonElement>('#pause-start')!.click();
    await settle();
    submit().click();
    await settle();
    const paused = cluster();
    paused.spec!.paused = true;
    f.componentRef.setInput('cluster', paused);
    await settle();
    expect(el.querySelector('#pause-saved')).not.toBeNull();
    f.componentRef.setInput('cluster', cluster());
    await settle();
    expect(el.querySelector('#pause-saved')).toBeNull();
  });

  it('does not resume a cluster that is being deleted', async () => {
    const c = cluster();
    c.spec!.paused = true;
    c.metadata.deletionTimestamp = '2026-01-01T00:00:00Z';
    const { el } = await render(PauseClusterComponent, new KindResourceClient(), { cluster: c });
    expect(el.querySelector('button')).toBeNull();
    expect(el.textContent).toContain('deletion does not finish');
  });
});
