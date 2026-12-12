import type { KubeEvent } from '../../core/k8s';
import { eventRow, queryEvents } from './event-view';

function event(name: string, over: Partial<KubeEvent> = {}): KubeEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name, namespace: 'lab', uid: `uid-${name}`, resourceVersion: '1' },
    type: 'Normal',
    reason: 'CleaningStarted',
    message: 'Cleaning the host',
    lastTimestamp: '2026-01-01T00:00:00Z',
    involvedObject: {
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHost',
      namespace: 'lab',
      name: 'cp0',
    },
    ...over,
  };
}

const pod = event('pod', {
  involvedObject: { apiVersion: 'v1', kind: 'Pod', namespace: 'lab', name: 'web' },
});

describe('event view', () => {
  it('links only objects Forge has a page for', () => {
    expect(eventRow(event('a')).link).toEqual(['/hosts', 'lab', 'cp0']);
    expect(eventRow(pod).link).toEqual([]);
    const foreign = event('b', {
      involvedObject: {
        apiVersion: 'other.example/v1',
        kind: 'PhysicalHost',
        namespace: 'lab',
        name: 'x',
      },
    });
    expect(eventRow(foreign)).toMatchObject({ link: [], related: false });
  });

  it('leaves out unrelated objects unless asked, and never by accident', () => {
    const lookalike = event('c', {
      involvedObject: {
        apiVersion: 'notcluster.x-k8s.io/v1',
        kind: 'X',
        namespace: 'lab',
        name: 'x',
      },
    });
    const kcp = event('d', {
      involvedObject: {
        apiVersion: 'controlplane.cluster.x-k8s.io/v1beta2',
        kind: 'KubeadmControlPlane',
        namespace: 'lab',
        name: 'cp',
      },
    });
    const all = [event('a'), pod, lookalike, kcp];
    expect(queryEvents(all, { text: '', all: false }).map((r) => r.key)).toEqual([
      'uid-a',
      'uid-d',
    ]);
    expect(queryEvents(all, { text: '', all: true })).toHaveLength(4);
  });

  it('searches the object, reason and message, newest first', () => {
    const newer = event('z', { lastTimestamp: '2026-01-01T02:00:00Z', message: 'Disks wiped' });
    const events = [event('a'), newer];
    expect(queryEvents(events, { text: '', all: false })[0].key).toBe('uid-z');
    expect(queryEvents(events, { text: ' WIPED ', all: false }).map((r) => r.key)).toEqual([
      'uid-z',
    ]);
    expect(queryEvents(events, { text: 'cp0', all: false })).toHaveLength(2);
  });
});
