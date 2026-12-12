import { byEventTime, eventCount, eventTime } from './events';
import type { KubeEvent } from './k8s';

function event(over: Partial<KubeEvent>): KubeEvent {
  return {
    apiVersion: 'v1',
    kind: 'Event',
    metadata: { name: 'e', namespace: 'lab', uid: 'e', resourceVersion: '1' },
    ...over,
  };
}

describe('events', () => {
  it('reads repeats from the series of an events.k8s.io event', () => {
    const e = event({
      eventTime: '2026-01-01T00:00:00.000000Z',
      series: { count: 4, lastObservedTime: '2026-01-01T01:00:00.000000Z' },
    });
    expect(eventTime(e)).toBe('2026-01-01T01:00:00.000000Z');
    expect(eventCount(e)).toBe(4);
    expect(eventCount(event({}))).toBe(1);
    expect(eventCount(event({ count: 3 }))).toBe(3);
  });

  it('orders by time, whatever the precision', () => {
    const older = event({ lastTimestamp: '2026-01-01T00:00:01Z' });
    const newer = event({ eventTime: '2026-01-01T00:00:01.500000Z' });
    expect([older, newer].sort(byEventTime)[0]).toBe(newer);
  });
});
