import type {
  Beskar7Machine,
  Condition,
  KubeObject,
  PciDeviceRequirement,
  PhysicalHost,
} from '../../core/k8s';

/** Held by the Beskar7 controller until it has released the claimed host. */
export const MACHINE_FINALIZER = 'beskar7machine.infrastructure.cluster.x-k8s.io';
/** Skips the BMC power-off on release. Forge sets it only on a machine being deleted (ADR-0019). */
export const FORCE_RELEASE = 'infrastructure.cluster.x-k8s.io/force-release';
/** Set by clusterctl move on the source side: the host is left claimed and powered. */
export const DELETE_FOR_MOVE = 'clusterctl.cluster.x-k8s.io/delete-for-move';
const INFRA_API_VERSION = 'infrastructure.cluster.x-k8s.io/v1beta2';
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

type OwnerRef = NonNullable<KubeObject['metadata']['ownerReferences']>[number];

function groupOf(apiVersion: string): string {
  const i = apiVersion.indexOf('/');
  return i < 0 ? '' : apiVersion.slice(0, i);
}

function isClusterAPI(o: OwnerRef): boolean {
  const g = groupOf(o.apiVersion);
  return g === 'cluster.x-k8s.io' || g.endsWith('.cluster.x-k8s.io');
}

/** The Cluster API Machine that owns this Beskar7Machine, if any (as CAPI's GetOwnerMachine finds it). */
export function ownerMachine(m: Beskar7Machine): string | undefined {
  return m.metadata.ownerReferences?.find(
    (o) => o.kind === 'Machine' && groupOf(o.apiVersion) === 'cluster.x-k8s.io',
  )?.name;
}

/**
 * The Cluster API object managing this machine: its Machine, or before the
 * Machine takes over, the MachineSet or control plane that created it. Any
 * controller owner counts too.
 */
export function managedBy(
  m: Beskar7Machine,
): { kind: string; name: string; clusterAPI: boolean } | undefined {
  const refs = m.metadata.ownerReferences ?? [];
  const o =
    refs.find((r) => r.kind === 'Machine' && groupOf(r.apiVersion) === 'cluster.x-k8s.io') ??
    refs.find(isClusterAPI) ??
    refs.find((r) => r.controller);
  return o ? { kind: o.kind, name: o.name, clusterAPI: isClusterAPI(o) } : undefined;
}

/**
 * The host Beskar7 counts as claimed by this machine: its consumerRef names
 * the machine, and a host in another namespace was claimed through the
 * machine's pool (as the controller's claimedThroughPool requires).
 */
export function claimedHost(m: Beskar7Machine, hosts: PhysicalHost[]): PhysicalHost | undefined {
  return hosts.find((h) => {
    const ref = h.spec?.consumerRef;
    if (ref?.kind !== 'Beskar7Machine' || ref.apiVersion !== INFRA_API_VERSION) {
      return false;
    }
    const ns = ref.namespace || h.metadata.namespace;
    if (ref.name !== m.metadata.name || ns !== m.metadata.namespace) {
      return false;
    }
    return (
      h.metadata.namespace === m.metadata.namespace ||
      (!!m.spec?.poolRef && h.spec?.consumerPool === m.spec.poolRef)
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
  /** Why a Failed machine failed (Ready reason and message), else empty. */
  problem: string;
  /** Why the machine is not ready yet, for display without alarm. */
  progress: string;
  created: string;
  deleting: boolean;
  machine: Beskar7Machine;
}

export function machineRow(m: Beskar7Machine): MachineRow {
  const ready = condition(m, 'Ready');
  const phase = m.status?.phase ?? '';
  const why = [ready?.reason, ready?.message].filter(Boolean).join(': ');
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
    // Ready is False throughout normal provisioning; only Failed is a problem.
    problem: phase === 'Failed' ? why || 'Failed' : '',
    progress: phase !== 'Failed' && ready?.status === 'False' ? why : '',
    created: m.metadata.creationTimestamp ?? '',
    deleting: !!m.metadata.deletionTimestamp,
    machine: m,
  };
}

/** "2 × vendor 10de, class 0302": the IDs as lspci -nn prints them. */
export function pciRequirement(r: PciDeviceRequirement): string {
  const ids = [
    r.vendorID && `vendor ${r.vendorID}`,
    r.deviceID && `device ${r.deviceID}`,
    r.classCode && `class ${r.classCode}`,
  ].filter(Boolean);
  return `${r.minCount ?? 1} × ${ids.join(', ') || 'any device'}`;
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
  /** Managed by Cluster API (Machine, MachineSet, control plane): release through Cluster API. */
  | { kind: 'owned'; owner: { kind: string; name: string; clusterAPI: boolean } }
  /** Not managed and no finalizers: Beskar7 never acted on it; deleting removes the object. */
  | { kind: 'inert' }
  /** Not managed, but the Beskar7 finalizer is set: deletion waits until an owner Machine is set again. */
  | { kind: 'stuck' }
  /** Not managed; other finalizers hold the deletion until their controllers remove them. */
  | { kind: 'held'; finalizers: string[] };

export function releasePlan(m: Beskar7Machine): ReleasePlan {
  const owner = managedBy(m);
  if (owner) {
    return { kind: 'owned', owner };
  }
  const finalizers = m.metadata.finalizers ?? [];
  if (finalizers.includes(MACHINE_FINALIZER)) {
    return { kind: 'stuck' };
  }
  return finalizers.length ? { kind: 'held', finalizers } : { kind: 'inert' };
}

/** Beskar7 is releasing this machine's host, so force-release would take effect. */
export function beingReleased(m: Beskar7Machine): boolean {
  return (
    !!m.metadata.deletionTimestamp &&
    !!ownerMachine(m) &&
    !!m.metadata.finalizers?.includes(MACHINE_FINALIZER) &&
    m.metadata.annotations?.[DELETE_FOR_MOVE] === undefined
  );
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
