import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { HOST_OPERATIONS_CLIENT, RESOURCE_CLIENT } from '../../../core/api';
import { CapabilitiesService } from '../../../core/capabilities.service';
import type { KubeObject, PhysicalHost } from '../../../core/k8s';
import { PAUSED_ANNOTATION } from '../../../core/k8s';
import {
  Capability_State,
  type GetCapabilitiesResponse,
} from '../../../gen/forge/v1alpha1/system_pb';
import { HostOperationsComponent } from './host-operations.component';

function host(claimed = false, rv = '42'): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name: 'cp0', namespace: 'hw', uid: 'uid-cp0', resourceVersion: rv },
    spec: claimed
      ? { consumerRef: { kind: 'Beskar7Machine', namespace: 'team-a', name: 'm0' } }
      : {},
    status: { state: claimed ? 'Ready' : 'Available' },
  };
}
const machine = {
  kind: 'Beskar7Machine',
  metadata: { name: 'm0', namespace: 'team-a' },
} as KubeObject;

async function render(h: PhysicalHost, client: KindResourceClient) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
      { provide: HOST_OPERATIONS_CLIENT, useValue: client.asHostClient() },
    ],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const f = TestBed.createComponent(HostOperationsComponent);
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
  const click = async (text: string) => {
    button(text)!.click();
    await settle();
  };
  const type = async (value: string) => {
    const i = el.querySelector<HTMLInputElement>('#op-confirm')!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
    await settle();
  };
  return { f, el, settle, button, click, type, navigate };
}

function inspects(state: Capability_State, id = 'beskar7.reinspect') {
  TestBed.inject(CapabilitiesService).capabilities.set({
    capabilities: [{ id, state, reason: '' }],
  } as unknown as GetCapabilitiesResponse);
}
const template = (name: string, inspectionImageURL: string, namespace = 'hw') =>
  ({
    kind: 'Beskar7MachineTemplate',
    metadata: { name, namespace },
    spec: { template: { spec: { inspectionImageURL } } },
  }) as unknown as KubeObject;

describe('HostOperationsComponent', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    document.body.replaceChildren();
  });

  it('inspects a free host with the inspector the templates use', async () => {
    const client = new KindResourceClient({
      Beskar7MachineTemplate: [
        template('a', 'http://img/i'),
        template('b', 'http://img/i'),
        // Whoever may write templates there has no say over this server.
        template('c', 'http://elsewhere/i', 'other'),
      ],
    });
    const h = host();
    h.status!.observedPowerState = 'Off';
    const { el, settle, click, button } = await render(h, client);
    expect(button('Inspect now')).toBeUndefined();
    inspects(Capability_State.UNAVAILABLE);
    await settle();
    expect(button('Inspect now')).toBeUndefined();
    inspects(Capability_State.AVAILABLE);
    await settle();
    await click('Inspect now');
    await settle();
    expect(el.querySelector<HTMLInputElement>('#op-image')!.value).toBe('http://img/i');
    expect(el.innerHTML).not.toContain('elsewhere');
    // A server that is off needs no typed name.
    expect(el.querySelector('#op-confirm')).toBeNull();
    expect(el.textContent).not.toContain('Forge cannot tell');
    await click('Inspect host');
    expect(client.writes).toHaveLength(1);
    const sent = client.writes[0].body as PhysicalHost;
    expect(sent.metadata.resourceVersion).toBe('42');
    expect(sent.spec?.inspection?.imageURL).toBe('http://img/i');
    expect(sent.spec?.inspection?.request).toMatch(/^forge-/);
  });

  it('does not offer an inspection to a Beskar7 known to be too old', async () => {
    const { f, el, settle, click, button } = await render(host(), new KindResourceClient());
    inspects(Capability_State.UNAVAILABLE);
    const caps = TestBed.inject(CapabilitiesService);
    caps.error.set('the gateway did not answer');
    await settle();
    expect(button('Inspect now')).toBeUndefined();
    // Found out while the form is open.
    inspects(Capability_State.UNSPECIFIED);
    await settle();
    await click('Inspect now');
    expect(button('Inspect host')).toBeDefined();
    inspects(Capability_State.UNAVAILABLE);
    await settle();
    expect(button('Inspect host')).toBeUndefined();
    expect(el.textContent).toContain('Nothing was done');
    f.destroy();
  });

  it('turns automatic inspection on, with the name of a server that may be on, and off', async () => {
    const policy = 'beskar7.inspection-policy';
    const client = new KindResourceClient({
      Beskar7MachineTemplate: [template('a', 'http://img/i')],
    });
    const { f, el, settle, click, type, button } = await render(host(), client);
    expect(button('Inspect automatically')).toBeUndefined();
    inspects(Capability_State.UNSPECIFIED, policy);
    await settle();
    await click('Inspect automatically');
    await settle();
    expect(el.textContent).toContain('Before v0.17');
    expect(el.querySelector<HTMLInputElement>('#op-image')!.value).toBe('http://img/i');
    const go = () => el.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(go().disabled).toBe(true);
    await type('cp0');
    expect(go().disabled).toBe(false);
    go().click();
    await settle();
    const sent = client.writes[0].body as PhysicalHost;
    expect(sent.spec?.inspection).toEqual({ imageURL: 'http://img/i', policy: 'OnRegistration' });

    f.componentRef.setInput('host', sent);
    await settle();
    await click('Stop automatic inspection');
    expect(el.querySelector('#op-image')).toBeNull();
    expect(el.querySelector('#op-confirm')).toBeNull();
    go().click();
    await settle();
    expect((client.writes[1].body as PhysicalHost).spec?.inspection?.policy).toBe('OnDemand');
  });

  it('withdraws automatic inspection when Beskar7 turns out to be too old', async () => {
    const policy = 'beskar7.inspection-policy';
    const { el, settle, click } = await render(host(), new KindResourceClient());
    inspects(Capability_State.AVAILABLE, policy);
    await settle();
    await click('Inspect automatically');
    inspects(Capability_State.UNAVAILABLE, policy);
    await settle();
    expect(el.textContent).toContain('does not inspect hosts by itself');
  });

  it('withdraws an inspection when the host is claimed or asked elsewhere meanwhile', async () => {
    const { f, settle, click, button } = await render(host(), new KindResourceClient());
    inspects(Capability_State.AVAILABLE);
    await settle();
    const asked = host();
    asked.spec = { inspection: { imageURL: 'http://img/i', request: 'other' } };
    for (const changed of [host(true), asked]) {
      f.componentRef.setInput('host', host());
      await settle();
      await click('Inspect now');
      f.componentRef.setInput('host', changed);
      await settle();
      expect(button('Inspect host')).toBeUndefined();
    }
  });

  it('asks for the name once the server turns out to be on', async () => {
    const off = host();
    off.status!.observedPowerState = 'Off';
    const on = host();
    on.status!.observedPowerState = 'On';
    const { f, el, settle, click } = await render(off, new KindResourceClient());
    inspects(Capability_State.AVAILABLE);
    await settle();
    await click('Inspect now');
    expect(el.querySelector('#op-confirm')).toBeNull();
    f.componentRef.setInput('host', on);
    await settle();
    expect(el.querySelector('#op-confirm')).not.toBeNull();
  });

  it('wants an inspector URL, and the name of a server that may be on', async () => {
    const client = new KindResourceClient({
      Beskar7MachineTemplate: [template('a', 'http://img/1'), template('b', 'http://img/2')],
    });
    const { el, settle, click, type, button } = await render(host(), client);
    inspects(Capability_State.UNSPECIFIED);
    await settle();
    await click('Inspect now');
    await settle();
    expect(el.textContent).toContain('Forge cannot tell which version');
    expect(el.querySelectorAll('#op-images option')).toHaveLength(2);
    await type('cp0');
    expect(button('Inspect host')!.disabled).toBe(true);
    const url = el.querySelector<HTMLInputElement>('#op-image')!;
    expect(url.value).toBe('');
    url.value = 'http://img/2';
    url.dispatchEvent(new Event('input'));
    await settle();
    expect(button('Inspect host')!.disabled).toBe(false);
    await type('cp');
    expect(button('Inspect host')!.disabled).toBe(true);
  });

  it('deletes a free host once its name is typed, pinned to what is shown', async () => {
    const client = new KindResourceClient();
    const { click, type, button, navigate } = await render(host(), client);
    await click('Delete host');
    expect(document.activeElement?.id).toBe('op-title');
    await type('cp');
    expect(button('Delete host')!.disabled).toBe(true);
    await type('cp0');
    await click('Delete host');
    expect(client.writes).toHaveLength(1);
    expect(client.writes[0].op).toBe('delete');
    expect(client.writes[0].body).toMatchObject({
      ref: { namespace: 'hw', name: 'cp0', uid: 'uid-cp0' },
      resourceVersion: '42',
    });
    expect(navigate).toHaveBeenCalledWith(['/hosts']);
  });

  it('blocks deleting a claimed host until that is overridden', async () => {
    const client = new KindResourceClient({ Beskar7Machine: [machine] });
    const { el, click, type, settle, button } = await render(host(true), client);
    await click('Delete host');
    await settle();
    expect(el.textContent).toContain('This host is claimed by team-a/m0');
    expect(el.querySelector('a')?.getAttribute('href')).toBe('/machines/team-a/m0');
    expect(el.querySelector('#op-confirm')).toBeNull();
    expect(button('Delete host')!.disabled).toBe(true);
    el.querySelector<HTMLInputElement>('#op-override')!.click();
    await settle();
    expect(button('Delete host')!.disabled).toBe(true);
    await type('cp0');
    await click('Delete host');
    expect(client.writes).toHaveLength(1);
    expect(client.writes[0].op).toBe('deleteClaimedHost');
    expect(client.writes[0].body).toMatchObject({
      ref: { namespace: 'hw', name: 'cp0', uid: 'uid-cp0' },
      resourceVersion: '42',
    });
  });

  it('says when the claiming machine is gone', async () => {
    const { el, click, settle } = await render(host(true), new KindResourceClient());
    await click('Delete host');
    await settle();
    expect(el.textContent).toContain('No such machine exists in this cluster');
    expect(el.textContent).not.toContain('Open the machine');
    expect(el.textContent).not.toContain('can claim another available host');
  });

  it('withdraws the confirmation when a machine claims the host meanwhile', async () => {
    const client = new KindResourceClient();
    const { f, el, click, type, settle } = await render(host(), client);
    await click('Delete host');
    await type('cp0');
    f.componentRef.setInput('host', host(false, '43')); // only a newer version: stays open
    await settle();
    expect(el.querySelector('#op-confirm')).not.toBeNull();
    f.componentRef.setInput('host', host(true, '44'));
    await settle();
    expect(el.querySelector('#op-confirm')).toBeNull();
    expect(el.textContent).toContain('Nothing was done');
    expect(client.writes).toHaveLength(0);
  });

  it('withdraws when the host changed while a refused request was on its way', async () => {
    const client = new KindResourceClient();
    const { f, el, click, type, settle, button } = await render(host(), client);
    await click('Delete host');
    await type('cp0');
    let answer!: () => void;
    client.gate = new Promise((resolve) => (answer = resolve));
    client.failWrite = Code.Aborted;
    button('Delete host')!.click();
    f.detectChanges();
    f.componentRef.setInput('host', host(true, '43'));
    f.detectChanges();
    answer();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#op-notice')).not.toBeNull();
    });
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('The host changed meanwhile');
    expect(client.writes).toHaveLength(1);
  });

  it('does not say nothing was done when a failed request took effect after all', async () => {
    const client = new KindResourceClient();
    client.failWrite = Code.DeadlineExceeded;
    const { f, el, click, settle } = await render(host(), client);
    await click('Pause');
    await click('Pause host');
    expect(el.querySelector('#op-error')).not.toBeNull();
    const paused = host(false, '43');
    paused.metadata.annotations = { [PAUSED_ANNOTATION]: 'true' };
    f.componentRef.setInput('host', paused);
    await settle();
    expect(el.querySelector('form')).toBeNull();
    expect(el.textContent).toContain('changed after the request failed');
    expect(el.textContent).not.toContain('Nothing was done');
  });

  it('drops a notice once the host has moved on', async () => {
    const { f, el, click, settle } = await render(host(), new KindResourceClient());
    await click('Pause');
    await click('Pause host');
    const paused = host(false, '43');
    paused.metadata.annotations = { [PAUSED_ANNOTATION]: 'true' };
    f.componentRef.setInput('host', paused);
    await settle();
    expect(el.textContent).toContain('The host is paused.');
    (document.activeElement as HTMLElement).blur();
    f.componentRef.setInput('host', host(false, '44'));
    await settle();
    expect(el.querySelector('#op-notice')).toBeNull();
  });

  it('pauses with one update and reports a refusal', async () => {
    const client = new KindResourceClient();
    const { el, click } = await render(host(), client);
    await click('Pause');
    client.failWrite = Code.PermissionDenied;
    await click('Pause host');
    expect(el.querySelector('#op-error')).not.toBeNull();
    client.failWrite = null;
    await click('Pause host');
    const sent = client.writes[1].body as PhysicalHost;
    expect(sent.metadata.annotations).toEqual({ [PAUSED_ANNOTATION]: 'true' });
    expect(sent.metadata.resourceVersion).toBe('42');
    expect(el.textContent).toContain('The host is paused.');
  });

  it('disables what the user may not do, and says so', async () => {
    const client = new KindResourceClient();
    client.allowed = false;
    const { el, button } = await render(host(), client);
    expect(button('Delete host')!.disabled).toBe(true);
    expect(button('Pause')!.disabled).toBe(true);
    expect(el.textContent).toContain('You are not permitted to change or delete this host.');
  });

  it('wants the name before a resume that wipes the host', async () => {
    const h = host();
    h.metadata.annotations = { [PAUSED_ANNOTATION]: 'true' };
    h.spec = { cleaning: { mode: 'Metadata' } };
    h.status = { state: 'Ready', observedPowerState: 'Off' };
    const { click, button, type } = await render(h, new KindResourceClient());
    await click('Resume');
    expect(button('Resume host')!.disabled).toBe(true);
    await type('cp0');
    expect(button('Resume host')!.disabled).toBe(false);
  });
});
