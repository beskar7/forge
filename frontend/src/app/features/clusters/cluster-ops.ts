import { type KubeObject, refGroup } from '../../core/k8s';
import {
  CONTROL_PLANE_LABEL,
  type CapiCluster,
  type CapiMachine,
  type CapiMachineGroup,
  PAUSED_ANNOTATION,
  isBeskar7Ref,
  isPaused,
  machinesPaused,
} from './cluster-view';

/** Set by Cluster API on objects a cluster topology generates and keeps in shape. */
const TOPOLOGY_OWNED = 'topology.cluster.x-k8s.io/owned';
const AUTOSCALER = 'cluster.x-k8s.io/cluster-api-autoscaler-node-group-';
const MAX_REPLICAS = 10000;

const s = (n: number) => (n === 1 ? '' : 's');

export function machineTemplateIsBeskar7(d: CapiMachineGroup): boolean {
  const r = d.spec?.template?.spec?.infrastructureRef;
  return isBeskar7Ref(
    r?.kind && r.name ? { kind: r.kind, name: r.name, group: refGroup(r) } : undefined,
    'Beskar7MachineTemplate',
  );
}

/** Why Forge does not scale this deployment, or null. */
export function noScaleReason(d: CapiMachineGroup): string | null {
  if (d.metadata.deletionTimestamp) {
    return 'This machine deployment is being deleted.';
  }
  if (TOPOLOGY_OWNED in (d.metadata.labels ?? {})) {
    return "The Cluster's topology sets this count, and would undo a change made here.";
  }
  return null;
}

/** The replica count typed, or why it is not one. */
export function parseReplicas(text: string): number | string {
  const t = text.trim();
  if (!/^\d+$/.test(t)) {
    return 'Enter a whole number, 0 or more.';
  }
  const n = Number(t);
  return n <= MAX_REPLICAS ? n : `Enter at most ${MAX_REPLICAS}.`;
}

/** What setting the count does, one paragraph each. */
export function scaleEffects(d: CapiMachineGroup, want: number, clusterPaused: boolean): string[] {
  const have = d.spec?.replicas ?? 0;
  const diff = Math.abs(want - have);
  if (!diff) {
    return [];
  }
  const autoscaled = Object.keys(d.metadata.annotations ?? {}).some((k) =>
    k.startsWith(AUTOSCALER),
  );
  return [
    ...(want > have
      ? [
          `Cluster API creates ${diff} machine${s(diff)}. Each one claims an available host and installs its image, which overwrites that host's disks. If too few hosts match, the remaining machines wait for one.`,
        ]
      : [
          `Cluster API picks ${diff} machine${s(diff)} to delete; you cannot choose which here.` +
            (want === 0 ? ' No machine of this deployment is left.' : ''),
          'It drains each node, which can wait for as long as workloads refuse to move, unless a drain timeout is set. Beskar7 then powers the server off and releases the host. Its disks are wiped only if cleaning is on for that host.',
        ]),
    ...(clusterPaused ? ['The cluster is paused, so this happens when it is resumed.'] : []),
    ...(autoscaled
      ? ['This deployment is set up for the cluster autoscaler, which can change the count again.']
      : []),
  ];
}

/** The edited deployment; nothing else changes. */
export function withReplicas(d: CapiMachineGroup, replicas: number): CapiMachineGroup {
  return { ...d, spec: { ...d.spec, replicas } };
}

/** The edited cluster. Resuming clears both ways a cluster can be paused. */
export function withPaused(c: CapiCluster, paused: boolean): CapiCluster {
  const next = structuredClone(c);
  if (paused) {
    next.spec = { ...next.spec, paused: true };
    return next;
  }
  delete next.spec?.paused;
  delete next.metadata.annotations?.[PAUSED_ANNOTATION];
  return next;
}

export function pauseEffects(c: CapiCluster): string[] {
  if (machinesPaused(c)) {
    return [
      'Cluster API and Beskar7 carry out what has been waiting: scaling, replacements and deletions start at once. Servers can be installed, powered off or wiped.',
      'A machine that was being inspected when the cluster was paused can fail with a timeout.',
      'Find out first who paused it and why. clusterctl pauses a cluster while it moves it; resuming it then can put two controllers to work on the same servers.',
    ];
  }
  if (isPaused(c)) {
    return [
      'Only the Cluster object is paused, by an annotation. Cluster API acts on it again; the machines were never paused.',
    ];
  }
  return [
    'Cluster API and Beskar7 stop working on this cluster: machines are not created, replaced, upgraded, deleted or released until it is resumed. The running nodes keep working.',
    'A machine that is being inspected does not advance, and its timeout keeps running.',
    'The hosts themselves are not paused. Beskar7 still checks their BMCs, and a wipe that is under way continues.',
  ];
}

/** The control plane object that manages a Machine, if one does. */
export function controlPlaneOwner(m: KubeObject): string | undefined {
  const o = m.metadata.ownerReferences?.find(
    (r) => refGroup(r) === 'controlplane.cluster.x-k8s.io',
  );
  return o ? `${o.kind} ${o.name}` : undefined;
}

/** What deleting a Machine does beyond releasing its host. */
export function machineDeleteEffects(m: CapiMachine, paused: boolean): string[] {
  const set = m.metadata.ownerReferences?.find(
    (r) => r.kind === 'MachineSet' && refGroup(r) === 'cluster.x-k8s.io',
  );
  const other = m.metadata.ownerReferences?.find((r) => r.controller);
  const controlPlane = m.metadata.labels?.[CONTROL_PLANE_LABEL] !== undefined;
  return [
    'Cluster API drains the node, which can wait for as long as workloads refuse to move, unless a drain timeout is set. Beskar7 then powers the server off and releases the host. Its disks are wiped only if cleaning is on for that host.',
    set
      ? `MachineSet ${set.name} creates a replacement, which claims an available host and overwrites its disks. To have one machine less, scale down instead.`
      : other
        ? `${other.kind} ${other.name} manages this machine and may replace it.`
        : 'Nothing replaces this machine.',
    ...(controlPlane
      ? [
          'This is a control plane machine. Without another one, the cluster stops working and its data can be lost.',
        ]
      : []),
    ...(paused ? ['The machine is paused, so this happens when it is resumed.'] : []),
  ];
}
