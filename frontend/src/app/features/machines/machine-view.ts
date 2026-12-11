import type { Beskar7Machine, Condition, PhysicalHost } from '../../core/k8s';

/** Held by the Beskar7 controller until it has released the claimed host. */
export const MACHINE_FINALIZER = 'beskar7machine.infrastructure.cluster.x-k8s.io';
/** Skips the BMC power-off on release (dead BMC). Forge never sets it. */
export const FORCE_RELEASE = 'infrastructure.cluster.x-k8s.io/force-release';
const CLUSTER_LABEL = 'cluster.x-k8s.io/cluster-name';
const PROVIDER_ID = /^b7:\/\/([a-z0-9.-]+)\/([a-z0-9.-]+)$/;

export interface ObjectKey {
  namespace: string;
  name: string;
}

/** The host a providerID (b7://<namespace>/<name>) names, if it has that form. */
export function providerHost(providerID: string | undefined): ObjectKey | undefined {
  const m = providerID?.match(PROVIDER_ID);
  return m ? { namespace: m[1], name: m[2] } : undefined;
}

/** The Cluster API Machine that owns this Beskar7Machine, if any. */
export function ownerMachine(m: Beskar7Machine): string | undefined {
  return m.metadata.ownerReferences?.find(
    (o) => o.kind === 'Machine' && o.apiVersion.startsWith('cluster.x-k8s.io/'),
  )?.name;
}

/** The host whose consumerRef is this machine, among those the user can see. */
export function claimedHost(m: Beskar7Machine, hosts: PhysicalHost[]): PhysicalHost | undefined {
  return hosts.find((h) => {
    const ref = h.spec?.consumerRef;
    return (
      ref?.kind === 'Beskar7Machine' &&
      ref.name === m.metadata.name &&
      (ref.namespace || h.metadata.namespace) === m.metadata.namespace
    );
  });
}

function condition(m: Beskar7Machine, type: string): Condition | undefined {
  return m.status?.conditions?.find((c) => c.type === type);
}

export interface MachineRow {
  key: string;
  name: string;
  namespace: string;
  /** status.phase; empty until the controller has reported one. */
  phase: string;
  ready: boolean;
  cluster: string;
  owner: string;
  /** From providerID, set once the machine is ready. */
  host: ObjectKey | undefined;
  pool: string;
  image: string;
  /** Why the machine failed or is not ready, from its Ready condition. */
  problem: string;
  created: string;
  deleting: boolean;
  machine: Beskar7Machine;
}

export function machineRow(m: Beskar7Machine): MachineRow {
  const ready = condition(m, 'Ready');
  const phase = m.status?.phase ?? '';
  const problem =
    phase === 'Failed' || ready?.status === 'False'
      ? [ready?.reason, ready?.message].filter(Boolean).join(': ')
      : '';
  return {
    key: `${m.metadata.namespace ?? ''}/${m.metadata.name}`,
    name: m.metadata.name,
    namespace: m.metadata.namespace ?? '',
    phase,
    ready: !!m.status?.ready,
    cluster: m.metadata.labels?.[CLUSTER_LABEL] ?? '',
    owner: ownerMachine(m) ?? '',
    host: providerHost(m.spec?.providerID),
    pool: m.spec?.poolRef ?? '',
    image: imageName(m.spec?.targetImageURL),
    problem,
    created: m.metadata.creationTimestamp ?? '',
    deleting: !!m.metadata.deletionTimestamp,
    machine: m,
  };
}

/** The last path segment of an image URL, for tables. */
export function imageName(url: string | undefined): string {
  if (!url) {
    return '';
  }
  try {
    const path = new URL(url).pathname;
    return decodeURIComponent(path.slice(path.lastIndexOf('/') + 1)) || url;
  } catch {
    return url;
  }
}

/** How this machine can be released, and what deleting it does. */
export type ReleasePlan =
  /** Owned by a Cluster API Machine: release by removing that Machine. */
  | { kind: 'owned'; owner: string }
  /** No owner and no finalizer: Beskar7 never acted on it; deleting removes only the object. */
  | { kind: 'inert' }
  /** No owner but the finalizer is set: deletion waits until an owner Machine is set again. */
  | { kind: 'stuck' };

export function releasePlan(m: Beskar7Machine): ReleasePlan {
  const owner = ownerMachine(m);
  if (owner) {
    return { kind: 'owned', owner };
  }
  return m.metadata.finalizers?.includes(MACHINE_FINALIZER) ? { kind: 'stuck' } : { kind: 'inert' };
}

export function machineSearch(r: MachineRow, text: string): boolean {
  const q = text.trim().toLowerCase();
  if (!q) {
    return true;
  }
  return [r.name, r.namespace, r.cluster, r.owner, r.pool, r.image, r.host?.name ?? '']
    .join(' ')
    .toLowerCase()
    .includes(q);
}
