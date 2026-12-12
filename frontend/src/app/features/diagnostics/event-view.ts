import { byEventTime, eventCount, eventTime } from '../../core/events';
import { type KubeEvent, refGroup } from '../../core/k8s';

export interface EventRow {
  key: string;
  type: string;
  reason: string;
  message: string;
  kind: string;
  namespace: string;
  name: string;
  /** Forge page of the object, or empty when there is none. */
  link: string[];
  /** About a Beskar7 or Cluster API object. */
  related: boolean;
  count: number;
  time: string;
  source: string;
}

const PAGES: Readonly<Record<string, string>> = {
  'infrastructure.cluster.x-k8s.io/PhysicalHost': '/hosts',
  'infrastructure.cluster.x-k8s.io/Beskar7Machine': '/machines',
  'infrastructure.cluster.x-k8s.io/Beskar7MachineTemplate': '/templates',
  'cluster.x-k8s.io/Cluster': '/clusters',
};

export function eventRow(e: KubeEvent): EventRow {
  const o = e.involvedObject;
  const group = refGroup(o);
  const namespace = o?.namespace ?? '';
  const name = o?.name ?? '';
  const page = PAGES[`${group}/${o?.kind ?? ''}`];
  return {
    key: e.metadata.uid,
    type: e.type || 'Normal',
    reason: e.reason ?? '',
    message: e.message ?? '',
    kind: o?.kind ?? '',
    namespace,
    name,
    link: page && namespace && name ? [page, namespace, name] : [],
    related: group === 'cluster.x-k8s.io' || group.endsWith('.cluster.x-k8s.io'),
    count: eventCount(e),
    time: eventTime(e),
    source: e.reportingComponent || e.source?.component || '',
  };
}

export interface EventQuery {
  text: string;
  /** Include objects outside Beskar7 and Cluster API. */
  all: boolean;
}

export function queryEvents(events: KubeEvent[], q: EventQuery): EventRow[] {
  const text = q.text.trim().toLowerCase();
  return [...events]
    .sort(byEventTime)
    .map(eventRow)
    .filter(
      (r) =>
        (q.all || r.related) &&
        (!text ||
          [r.reason, r.message, r.kind, r.namespace, r.name, r.source].some((v) =>
            v.toLowerCase().includes(text),
          )),
    );
}
