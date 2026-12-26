import {
  type Condition,
  type LabelSelector,
  Labels,
  type PhysicalHost,
  type PhysicalHostPool,
  condition,
} from '../../core/k8s';
import { awaitsReport } from '../../core/host-inspection';

/** Added by the pool reconciler; held while claims through the pool exist. */
export const POOL_FINALIZER = 'physicalhostpool.infrastructure.cluster.x-k8s.io';

/** The label a PhysicalHost carries to be a member of the pool. */
export function poolLabel(pool: string): string {
  return Labels.poolPrefix + pool;
}

/** Pool names: a DNS subdomain of at most 63 characters (it ends a label key). */
const POOL_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const LABEL_NAME = /^([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

export function poolNameProblem(name: string): string | null {
  if (!name) {
    return 'Enter a name.';
  }
  if (name.length > 63) {
    return 'At most 63 characters: the name is part of the membership label key.';
  }
  if (!POOL_NAME.test(name)) {
    return 'Use lowercase letters, digits, "-" and ".", starting and ending with a letter or digit.';
  }
  return null;
}

/** A label key: an optional DNS subdomain prefix and "/", then a name of at most 63 characters. */
export function labelKeyProblem(key: string): string | null {
  const slash = key.lastIndexOf('/');
  const prefix = slash >= 0 ? key.slice(0, slash) : '';
  const name = slash >= 0 ? key.slice(slash + 1) : key;
  if (slash >= 0 && (!prefix || prefix.length > 253 || !DNS_SUBDOMAIN.test(prefix))) {
    return `"${key}": the prefix before "/" must be a DNS subdomain.`;
  }
  if (!name || name.length > 63 || !LABEL_NAME.test(name)) {
    return `"${key}": the name must be 1 to 63 letters, digits, "-", "_" or ".", starting and ending with a letter or digit.`;
  }
  return null;
}

export function labelValueProblem(key: string, value: string): string | null {
  if (value === '') {
    return null;
  }
  if (value.length > 63 || !LABEL_NAME.test(value)) {
    return `"${key}": the value must be at most 63 letters, digits, "-", "_" or ".", starting and ending with a letter or digit.`;
  }
  return null;
}

/** One line per grant rule, as an operator would read it. */
export function selectorSummary(sel: LabelSelector | undefined): string {
  if (!sel) {
    return 'None';
  }
  const parts = [
    ...Object.entries(sel.matchLabels ?? {}).map(([k, v]) => `${k}=${v}`),
    ...(sel.matchExpressions ?? []).map((e) =>
      e.operator === 'Exists' || e.operator === 'DoesNotExist'
        ? `${e.key} ${e.operator}`
        : `${e.key} ${e.operator} (${(e.values ?? []).join(', ')})`,
    ),
  ];
  return parts.length ? parts.join(', ') : 'All namespaces';
}

export interface PoolRow {
  key: string;
  name: string;
  hostNamespaces: string[];
  grant: string;
  grantsAll: boolean;
  members: number;
  available: number;
  claimed: number;
  claimsValid?: Condition;
  deleting: boolean;
  created?: string;
}

export function poolRow(p: PhysicalHostPool): PoolRow {
  const sel = p.spec?.namespaceSelector;
  return {
    key: p.metadata.uid || p.metadata.name,
    name: p.metadata.name,
    hostNamespaces: p.spec?.hostNamespaces ?? [],
    grant: selectorSummary(sel),
    // An empty selector ({}) grants every namespace.
    grantsAll: !!sel && !Object.keys(sel.matchLabels ?? {}).length && !sel.matchExpressions?.length,
    members: p.status?.members ?? 0,
    available: p.status?.available ?? 0,
    claimed: p.status?.claimed ?? 0,
    claimsValid: p.status?.conditions?.find((c) => c.type === 'ClaimsValid'),
    deleting: !!p.metadata.deletionTimestamp,
    created: p.metadata.creationTimestamp,
  };
}

export interface PoolMember {
  host: PhysicalHost;
  /** The host carries the label but its namespace is not in hostNamespaces. */
  ignored: boolean;
  /** The host is claimed through this pool. */
  claimedHere: boolean;
  /** Free, but no machine can claim it through a pool: no wipe is recorded. Others still can. */
  notWiped: boolean;
  /** Free, but its policy OnRegistration lets no machine claim it before an inspection has reported. */
  notInspected: boolean;
}

/** Hosts carrying the pool label; the controller counts only those in hostNamespaces. */
export function poolMembers(pool: PhysicalHostPool, hosts: PhysicalHost[]): PoolMember[] {
  const label = poolLabel(pool.metadata.name);
  const namespaces = new Set(pool.spec?.hostNamespaces ?? []);
  return hosts
    .filter((h) => h.metadata.labels && label in h.metadata.labels)
    .map((host) => {
      const ignored = !namespaces.has(host.metadata.namespace ?? '');
      return {
        host,
        ignored,
        // As the controller counts claims: a current consumer, through this pool, on a member.
        claimedHere:
          !ignored && !!host.spec?.consumerRef && host.spec.consumerPool === pool.metadata.name,
        notWiped:
          !ignored &&
          !host.spec?.consumerRef &&
          host.status?.state === 'Available' &&
          condition(host, 'HostCleaned')?.status !== 'True',
        notInspected:
          !ignored &&
          !host.spec?.consumerRef &&
          host.status?.state === 'Available' &&
          awaitsReport(host),
      };
    })
    .sort(
      (a, b) =>
        Number(a.ignored) - Number(b.ignored) ||
        (a.host.metadata.namespace ?? '').localeCompare(b.host.metadata.namespace ?? '') ||
        a.host.metadata.name.localeCompare(b.host.metadata.name),
    );
}

export interface PoolForm {
  name: string;
  /** Namespaces separated by commas, spaces or new lines. */
  hostNamespaces: string;
  /** Grant every namespace (an empty selector); must be chosen explicitly. */
  allNamespaces: boolean;
  /** key=value, one per line. */
  matchLabels: string;
}

export function emptyPoolForm(namespace = ''): PoolForm {
  return { name: '', hostNamespaces: namespace, allNamespaces: false, matchLabels: '' };
}

export function namespaceList(f: PoolForm): string[] {
  return [...new Set(f.hostNamespaces.split(/[\s,]+/).filter(Boolean))];
}

export function parseMatchLabels(text: string): {
  labels: Record<string, string>;
  problem?: string;
} {
  const labels: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) {
      return { labels, problem: `"${line}": write each label as key=value.` };
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    const problem = labelKeyProblem(key) ?? labelValueProblem(key, value);
    if (problem) {
      return { labels, problem };
    }
    if (key in labels && labels[key] !== value) {
      return { labels, problem: `"${key}" is given twice with different values.` };
    }
    labels[key] = value;
  }
  return { labels };
}

export type PoolFormErrors = Partial<Record<'name' | 'hostNamespaces' | 'matchLabels', string>>;

export function validatePool(f: PoolForm): PoolFormErrors {
  const e: PoolFormErrors = {};
  const name = poolNameProblem(f.name);
  if (name) {
    e.name = name;
  }
  const namespaces = namespaceList(f);
  if (!namespaces.length) {
    e.hostNamespaces = 'Enter at least one namespace the pool takes hosts from.';
  } else if (namespaces.length > 32) {
    e.hostNamespaces = 'At most 32 namespaces.';
  } else {
    const bad = namespaces.find((n) => n.length > 63 || !DNS_LABEL.test(n));
    if (bad) {
      e.hostNamespaces = `"${bad}" is not a valid namespace name.`;
    }
  }
  if (!f.allNamespaces) {
    const { labels, problem } = parseMatchLabels(f.matchLabels);
    if (problem) {
      e.matchLabels = problem;
    } else if (!Object.keys(labels).length) {
      e.matchLabels =
        'Add at least one namespace label, or choose to grant every namespace explicitly.';
    }
  }
  return e;
}

export function poolObject(f: PoolForm): PhysicalHostPool {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHostPool',
    metadata: { name: f.name } as PhysicalHostPool['metadata'],
    spec: {
      hostNamespaces: namespaceList(f),
      namespaceSelector: f.allNamespaces
        ? {}
        : { matchLabels: parseMatchLabels(f.matchLabels).labels },
    },
  };
}

/** Names of the pools a host carries the membership label for. */
export function hostPoolNames(host: PhysicalHost): string[] {
  return Object.keys(host.metadata.labels ?? {})
    .filter((k) => k.startsWith(Labels.poolPrefix))
    .map((k) => k.slice(Labels.poolPrefix.length))
    .sort();
}

/** The host with the membership label for a pool added or removed; other fields untouched. */
export function withPoolLabel(host: PhysicalHost, pool: string, member: boolean): PhysicalHost {
  const labels = { ...(host.metadata.labels ?? {}) };
  if (member) {
    labels[poolLabel(pool)] = '';
  } else {
    delete labels[poolLabel(pool)];
  }
  return { ...host, metadata: { ...host.metadata, labels } };
}

export type MembershipState =
  /** Counted by the pool. */
  | 'member'
  /** Labelled, but the pool does not take hosts from this namespace. */
  | 'ignored'
  /** Labelled for a pool that does not exist or cannot be read. */
  | 'unknown';

export function membershipState(
  host: PhysicalHost,
  pool: PhysicalHostPool | undefined,
): MembershipState {
  if (!pool) {
    return 'unknown';
  }
  return (pool.spec?.hostNamespaces ?? []).includes(host.metadata.namespace ?? '')
    ? 'member'
    : 'ignored';
}

/**
 * Whether removing the host from the pool revokes its current claim
 * (PoolGrantRevoked): a Beskar7Machine in another namespace claimed it through
 * this pool. A claim from the host's own namespace does not depend on the pool.
 */
export function claimDependsOnPool(host: PhysicalHost, pool: string): boolean {
  const ref = host.spec?.consumerRef;
  return (
    host.spec?.consumerPool === pool &&
    ref?.kind === 'Beskar7Machine' &&
    !!ref.namespace &&
    ref.namespace !== host.metadata.namespace
  );
}
