import { type PhysicalHost, totalCores, totalDiskGB, totalMemoryGiB } from '../../core/k8s';

/** Flattened, display-ready view of a PhysicalHost for tables. */
export interface HostRow {
  key: string;
  name: string;
  namespace: string;
  state: string;
  power: string;
  consumer: string;
  pool: string;
  hardware: string;
  cores: number | undefined;
  memoryGiB: number | undefined;
  diskGB: number | undefined;
  created: string;
  error: string;
  deleting: boolean;
  host: PhysicalHost;
}

export type HostSortKey =
  'name' | 'namespace' | 'state' | 'cores' | 'memoryGiB' | 'diskGB' | 'created';

export interface HostQuery {
  text: string;
  state: string;
  sort: HostSortKey;
  descending: boolean;
}

export function hostRow(h: PhysicalHost): HostRow {
  const st = h.status ?? {};
  const report = st.inspectionReport;
  const hw = st.hardwareDetails;
  const consumer = h.spec?.consumerRef;
  return {
    key: `${h.metadata.namespace ?? ''}/${h.metadata.name}`,
    name: h.metadata.name,
    namespace: h.metadata.namespace ?? '',
    state: st.state ?? '',
    power: st.observedPowerState ?? '',
    consumer: consumer?.name ? `${consumer.kind ?? 'Machine'}/${consumer.name}` : '',
    pool: h.spec?.consumerPool ?? '',
    hardware: [report?.manufacturer ?? hw?.manufacturer, report?.model ?? hw?.model]
      .filter(Boolean)
      .join(' '),
    cores: totalCores(report),
    memoryGiB: totalMemoryGiB(report),
    diskGB: totalDiskGB(report),
    created: h.metadata.creationTimestamp ?? '',
    error: st.errorMessage ?? '',
    deleting: !!h.metadata.deletionTimestamp,
    host: h,
  };
}

/** Distinct states present, sorted, for the state filter. */
export function hostStates(rows: HostRow[]): string[] {
  return [...new Set(rows.map((r) => r.state || 'Unknown'))].sort();
}

/** Filters by free text (name, namespace, consumer, hardware, pool) and state, then sorts. */
export function queryHosts(rows: HostRow[], q: HostQuery): HostRow[] {
  const text = q.text.trim().toLowerCase();
  const out = rows.filter((r) => {
    if (q.state && (r.state || 'Unknown') !== q.state) {
      return false;
    }
    if (!text) {
      return true;
    }
    return [r.name, r.namespace, r.consumer, r.hardware, r.pool].some((v) =>
      v.toLowerCase().includes(text),
    );
  });
  // "Age" is shown, so ascending means youngest first: invert the timestamp.
  const dir = (q.descending ? -1 : 1) * (q.sort === 'created' ? -1 : 1);
  out.sort((a, b) => dir * compare(a[q.sort], b[q.sort]) || a.key.localeCompare(b.key));
  return out;
}

function compare(a: string | number | undefined, b: string | number | undefined): number {
  // Missing values sort last regardless of direction would need the
  // direction here; keeping them first ascending is predictable enough.
  if (a === undefined || a === '') {
    return b === undefined || b === '' ? 0 : -1;
  }
  if (b === undefined || b === '') {
    return 1;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/** Counts per state, for the overview. */
export function countByState(rows: HostRow[]): { state: string; count: number }[] {
  const m = new Map<string, number>();
  for (const r of rows) {
    const s = r.state || 'Unknown';
    m.set(s, (m.get(s) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([state, count]) => ({ state, count }))
    .sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));
}
