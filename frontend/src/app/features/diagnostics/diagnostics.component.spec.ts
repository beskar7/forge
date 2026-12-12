import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../core/api';
import type { KubeEvent, KubeObject } from '../../core/k8s';
import { physicalHost } from '../../../testing/fixtures';
import { KindResourceClient } from '../../../testing/kind-resource-client';
import { FakeSystemClient } from '../../../testing/system-client';
import { DiagnosticsComponent } from './diagnostics.component';

const broken = physicalHost('cp0', {
  status: {
    state: 'Error',
    errorMessage: 'BMC unreachable',
    conditions: [{ type: 'RedfishConnectionReady', status: 'False', reason: 'BMCUnreachable' }],
  },
});

const event: KubeEvent = {
  apiVersion: 'v1',
  kind: 'Event',
  metadata: { name: 'e', namespace: 'lab', uid: 'e', resourceVersion: '1' },
  type: 'Warning',
  reason: 'CleaningFailed',
  message: 'The wipe failed',
  lastTimestamp: '2026-01-01T00:00:00Z',
  involvedObject: {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    namespace: 'lab',
    name: 'cp0',
  },
};

function setup(client: KindResourceClient) {
  TestBed.configureTestingModule({
    imports: [DiagnosticsComponent],
    providers: [
      provideRouter([]),
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
      { provide: SYSTEM_CLIENT, useValue: new FakeSystemClient().asClient() },
    ],
  });
  const f = TestBed.createComponent(DiagnosticsComponent);
  const el = f.nativeElement as HTMLElement;
  const shows = (text: string) =>
    vi.waitFor(() => {
      f.detectChanges();
      expect(el.textContent).toContain(text);
    });
  f.detectChanges();
  return { f, el, shows };
}

describe('DiagnosticsComponent', () => {
  it('lists a problem with a link, its message and advice', async () => {
    const { el, shows } = setup(new KindResourceClient({ PhysicalHost: [broken] }));
    await shows('BMCUnreachable');
    expect(el.textContent).toContain('BMC unreachable');
    expect(el.textContent).toContain('retries by itself');
    expect(el.querySelector('a[href="/hosts/lab/cp0"]')).not.toBeNull();
  });

  it('says when there are none', async () => {
    const { shows } = setup(new KindResourceClient({ PhysicalHost: [physicalHost('cp0')] }));
    await shows('No problems found in hosts, machines and clusters.');
  });

  it('does not call the fleet healthy when something could not be read', async () => {
    const client = new KindResourceClient();
    client.failList = { kinds: ['Machine'], code: Code.PermissionDenied };
    const { el, shows } = setup(client);
    await shows('Cluster API machines are not fully checked');
    await shows('No problems in what could be read.');
    expect(el.textContent).not.toContain('No problems found');
  });

  it('limits how many entries it renders, and says so', async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      ...broken,
      metadata: { ...broken.metadata, name: `h${i}`, uid: `h${i}` },
    }));
    const { el, shows } = setup(new KindResourceClient({ PhysicalHost: many }));
    await shows('Showing the first 100 of 120 problems');
    expect(el.querySelectorAll('app-problem-list li')).toHaveLength(100);
  });

  it('watches events only on their tab, and keeps them current', async () => {
    const client = new KindResourceClient({ Event: [event as KubeObject] });
    const { f, el, shows } = setup(client);
    await shows('No problems found');
    expect(client.watching('Event')).toBe(false);
    el.querySelector<HTMLButtonElement>('#tab-events')!.click();
    await shows('The wipe failed');
    expect(el.querySelector('#tab-events')?.getAttribute('aria-selected')).toBe('true');
    await vi.waitFor(() => expect(client.watching('Event')).toBe(true));
    // One extra watch at a time: the browser allows few connections.
    expect(client.watching('Machine')).toBe(false);
    client.emit('Event', 'ADDED', {
      ...event,
      metadata: { ...event.metadata, name: 'e2', uid: 'e2' },
      message: 'Second one',
    } as KubeObject);
    await shows('Second one');
    f.destroy();
    await vi.waitFor(() => expect(client.watching('Event')).toBe(false));
  });

  it('moves through all tabs with the arrow keys', async () => {
    const { f, el, shows } = setup(new KindResourceClient());
    await shows('No problems found');
    const key = (k: string) => {
      el.querySelector('[role=tablist]')!.dispatchEvent(new KeyboardEvent('keydown', { key: k }));
      f.detectChanges();
      return el.querySelector('[aria-selected=true]')?.id;
    };
    expect(key('ArrowRight')).toBe('tab-events');
    expect(key('ArrowRight')).toBe('tab-components');
    expect(key('ArrowRight')).toBe('tab-metrics');
    expect(key('ArrowRight')).toBe('tab-problems');
    expect(key('ArrowLeft')).toBe('tab-metrics');
    expect(key('Home')).toBe('tab-problems');
    expect(key('End')).toBe('tab-metrics');
  });
});
