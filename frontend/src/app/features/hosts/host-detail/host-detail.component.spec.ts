import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { CREDENTIALS_CLIENT, RESOURCE_CLIENT } from '../../../core/api';
import type { KubeEvent } from '../../../core/k8s';
import { FakeResourceClient } from '../../../../testing/fake-resource-client';
import { PRE_BOOT_HOOK_PREFIX } from '../../../core/k8s';
import { inspectedHost } from '../../../../testing/fixtures';
import { HostDetailComponent } from './host-detail.component';

function event(name: string, reason: string, last: string): KubeEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name, namespace: 'lab', uid: `ev-${name}`, resourceVersion: '1' },
    type: 'Normal',
    reason,
    message: `${reason} message`,
    lastTimestamp: last,
  };
}

async function setup(client: FakeResourceClient) {
  TestBed.configureTestingModule({
    imports: [HostDetailComponent],
    providers: [
      provideRouter([]),
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
      { provide: CREDENTIALS_CLIENT, useValue: {} },
    ],
  });
  const f = TestBed.createComponent(HostDetailComponent);
  f.componentRef.setInput('namespace', 'lab');
  f.componentRef.setInput('name', 'cp0');
  f.detectChanges();
  await vi.waitFor(() => {
    f.detectChanges();
    expect((f.nativeElement as HTMLElement).querySelector('[role=tablist]')).not.toBeNull();
  });
  return { f, el: f.nativeElement as HTMLElement };
}

describe('HostDetailComponent', () => {
  it('watches the named host only and shows its summary', async () => {
    const client = new FakeResourceClient([[inspectedHost('cp0', 'Available')]], [[]]);
    const { el } = await setup(client);
    expect(client.listCalls[0]).toMatchObject({
      namespace: 'lab',
      fieldSelector: 'metadata.name=cp0',
    });
    expect(el.querySelector('h1')?.textContent).toContain('cp0');
    expect(el.textContent).toContain('bmc.example.invalid');
    // The credentials Secret offers rotation, never its values.
    expect(el.querySelector('app-rotate-credentials')).not.toBeNull();
    expect(el.textContent).toContain('cp0-bmc');
  });

  it('shows the current run of a claimed host, and none for an idle one', async () => {
    const idle = inspectedHost('cp0', 'Available');
    let r = await setup(new FakeResourceClient([[idle]], [[]]));
    // An idle host keeps an earlier inspection report: no run is shown for it.
    expect(r.el.textContent).not.toContain('Current run');

    TestBed.resetTestingModule();
    const busy = inspectedHost('cp0', 'Deploying');
    busy.spec = {
      ...busy.spec,
      consumerRef: { kind: 'Beskar7Machine', namespace: 'team-a', name: 'cp-abc' },
    };
    busy.status = {
      ...busy.status,
      inspectionPhase: 'Complete',
      inspectionTimestamp: '2026-12-11T10:03:00Z',
      deployingTimestamp: '2026-12-11T10:08:00Z',
      conditions: [
        { type: 'HostInspected', status: 'True', lastTransitionTime: '2026-12-11T10:08:00Z' },
      ],
    };
    r = await setup(new FakeResourceClient([[busy]], [[]]));
    const steps = [...r.el.querySelectorAll('ol.lifecycle li')].map(
      (li) =>
        `${li.querySelector('.title')!.textContent!.trim()} ${li.querySelector('app-status-plate')!.textContent!.trim()}`,
    );
    expect(r.el.textContent).toContain('Current run');
    expect(steps).toEqual(['Claimed Done', 'Inspection Done', 'Image written In progress']);
  });

  it('names who holds back a boot, and says that inspections are automatic', async () => {
    const h = inspectedHost('cp0', 'Available');
    const plain = await setup(new FakeResourceClient([[h]], [[]]));
    expect(plain.el.textContent).not.toContain('Boot holds');
    expect(plain.el.textContent).not.toContain('Automatic inspection');
    TestBed.resetTestingModule();
    const held = structuredClone(h);
    held.metadata.annotations = { [`${PRE_BOOT_HOOK_PREFIX}fabric`]: '' };
    held.spec!.inspection = { imageURL: 'http://i', policy: 'OnRegistration' };
    const { el } = await setup(new FakeResourceClient([[held]], [[]]));
    expect(el.textContent).toContain('Boot holds');
    expect(el.textContent).toContain('fabric');
    expect(el.textContent).toContain('while they are set');
    TestBed.resetTestingModule();
    const waits = structuredClone(held);
    waits.status!.inspection = { message: 'Waiting for pre-boot hooks: fabric' };
    const now = await setup(new FakeResourceClient([[waits]], [[]]));
    expect(now.el.textContent).toContain('Beskar7 waits to boot this server');
    expect(now.el.textContent).not.toContain('Held for');
    expect(el.textContent).toContain('Automatic inspection');
  });

  it('shows the contract version the inspector reported', async () => {
    const h = inspectedHost('cp0', 'Available');
    h.status!.inspectionReport!.contractVersion = 'v4.6';
    const { f, el } = await setup(new FakeResourceClient([[h]], [[]]));
    el.querySelector<HTMLButtonElement>('#tab-hardware')!.click();
    f.detectChanges();
    const dt = [...el.querySelectorAll('dt')].find((d) => d.textContent === 'Inspector contract')!;
    expect(dt.nextElementSibling!.textContent).toBe('v4.6');
  });

  it('describes the TLS state of the BMC connection', async () => {
    const tls = (address: string, extra: Record<string, unknown> = {}) => {
      const h = inspectedHost('cp0', 'Available');
      h.spec = {
        ...h.spec,
        redfishConnection: { ...h.spec!.redfishConnection!, address, ...extra },
      };
      return h;
    };
    const text = async (h: ReturnType<typeof inspectedHost>) => {
      TestBed.resetTestingModule();
      const { el } = await setup(new FakeResourceClient([[h]], [[]]));
      const dt = [...el.querySelectorAll('dt')].find(
        (d) => d.textContent?.trim() === 'TLS verification',
      )!;
      return dt.nextElementSibling!.textContent!.replace(/\s+/g, ' ').trim();
    };
    expect(await text(tls('http://10.0.0.5', { insecureSkipVerify: false }))).toBe(
      'None (plain HTTP)',
    );
    expect(await text(tls('https://10.0.0.5', { insecureSkipVerify: true }))).toBe('Disabled');
    expect(await text(tls('https://10.0.0.5', { caBundleSecretRef: 'bmc-ca' }))).toBe(
      'Enabled (CA bundle bmc-ca)',
    );
    expect(await text(tls('https://10.0.0.5'))).toBe('Enabled');
    expect(
      await text(
        tls('https://10.0.0.5', { insecureSkipVerify: true, caBundleSecretRef: 'bmc-ca' }),
      ),
    ).toContain('Conflict');
  });

  it('loads events once per host UID, not on every status update', async () => {
    const h = inspectedHost('cp0', 'Inspecting');
    const client = new FakeResourceClient(
      [[h]],
      [
        [
          { type: 'MODIFIED', object: { ...h, metadata: { ...h.metadata, resourceVersion: '2' } } },
          { type: 'MODIFIED', object: { ...h, metadata: { ...h.metadata, resourceVersion: '3' } } },
        ],
      ],
    );
    client.events = [
      event('a', 'Older', '2026-01-01T00:00:00Z'),
      event('b', 'Newer', '2026-01-02T00:00:00Z'),
    ];
    const { f, el } = await setup(client);
    await vi.waitFor(() => expect(client.eventCalls.length).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(client.eventCalls).toEqual([{ uid: h.metadata.uid }]);

    el.querySelector<HTMLButtonElement>('#tab-events')!.click();
    f.detectChanges();
    const reasons = [...el.querySelectorAll('tbody tr td:nth-child(2)')].map((td) =>
      td.textContent?.trim(),
    );
    expect(reasons).toEqual(['Newer', 'Older']);
  });

  it('supports arrow, Home and End keys across tabs', async () => {
    const { f, el } = await setup(new FakeResourceClient([[inspectedHost('cp0')]], [[]]));
    const list = el.querySelector<HTMLElement>('[role=tablist]')!;
    const selected = () => el.querySelector('[role=tab][aria-selected=true]')?.id;
    const press = (key: string) => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      f.detectChanges();
    };
    expect(selected()).toBe('tab-summary');
    press('ArrowRight');
    expect(selected()).toBe('tab-hardware');
    press('End');
    expect(selected()).toBe('tab-yaml');
    press('ArrowRight');
    expect(selected()).toBe('tab-summary');
    press('ArrowLeft');
    expect(selected()).toBe('tab-yaml');
    press('Home');
    expect(selected()).toBe('tab-summary');
    const panel = el.querySelector('[role=tabpanel]')!;
    expect(panel.getAttribute('aria-labelledby')).toBe('tab-summary');
    expect(el.querySelector('#tab-hardware')?.getAttribute('aria-controls')).toBeNull();
  });

  it('reports a missing host', async () => {
    TestBed.configureTestingModule({
      imports: [HostDetailComponent],
      providers: [
        provideRouter([]),
        { provide: RESOURCE_CLIENT, useValue: new FakeResourceClient([[]], [[]]).asClient() },
      ],
    });
    const f = TestBed.createComponent(HostDetailComponent);
    f.componentRef.setInput('namespace', 'lab');
    f.componentRef.setInput('name', 'gone');
    f.detectChanges();
    await vi.waitFor(() => {
      f.detectChanges();
      expect((f.nativeElement as HTMLElement).textContent).toContain('Host not found');
    });
  });
});
