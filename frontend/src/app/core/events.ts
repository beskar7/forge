import type { KubeEvent } from './k8s';

/** When the event was last seen. events.k8s.io events count repeats in series. */
export function eventTime(e: KubeEvent): string {
  return (
    e.series?.lastObservedTime ||
    e.lastTimestamp ||
    e.eventTime ||
    e.firstTimestamp ||
    e.metadata.creationTimestamp ||
    ''
  );
}

export function eventCount(e: KubeEvent): number {
  return e.series?.count || e.count || 1;
}

/** Newest first. Times differ in precision, so they are not compared as text. */
export function byEventTime(a: KubeEvent, b: KubeEvent): number {
  return (
    (Date.parse(eventTime(b)) || 0) - (Date.parse(eventTime(a)) || 0) ||
    a.metadata.name.localeCompare(b.metadata.name)
  );
}
