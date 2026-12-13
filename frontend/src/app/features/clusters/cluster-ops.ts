import { type KubeObject, PAUSED_ANNOTATION, refGroup } from '../../core/k8s';
import {
  CONTROL_PLANE_LABEL,
  type CapiCluster,
  type CapiMachine,
  type CapiMachineGroup,
  isBeskar7Ref,
  isPaused,
  machinesPaused,
} from './cluster-view';

/** Set by Cluster API on objects a cluster topology generates and keeps in shape. */
const TOPOLOGY_OWNED = 'topology.cluster.x-k8s.io/owned';
const AUTOSCALER = 'cluster.x-k8s.io/cluster-api-autoscaler-node-group-';
const MAX_REPLICAS = 10000;

const RELEASE =
  'Beskar7 then powers the server off and releases the host. If the BMC does not answer, it releases the host all the same, and the server may still be running. Its disks are wiped only if cleaning is on for that host.';

/** Whether the annotation pauses this object by itself. */
export function objectPaused(o: KubeObject): boolean {
  return PAUSED_ANNOTATION in (o.metadata.annotations ?? {});
}

/** What a change to this deployment waits for, or an empty string. */
export function scaleWaits(d: CapiMachineGroup, clusterPaused: boolean): string {
  const waits = [
    ...(clusterPaused ? ['the cluster is resumed'] : []),
    ...(objectPaused(d)
      ? [`the ${PAUSED_ANNOTATION} annotation is removed from the deployment`]
      : []),
  ];
  return waits.join(' and ');
}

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
    return "This deployment belongs to the Cluster's topology. Change its count there.";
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
  const waits = scaleWaits(d, clusterPaused);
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
          'It drains each node, which can wait for as long as workloads refuse to move, unless a drain timeout is set. ' +
            RELEASE,
        ]),
    ...(waits ? [`This is paused: it happens once ${waits}.`] : []),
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
      'A machine that was being inspected or installed when the cluster was paused can fail with a timeout.',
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
    'This does not stop a server that is already being inspected or installed: it goes on and can still overwrite its disk. Only its progress is no longer recorded, and its timeouts keep running.',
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

/** A Machine as read for a confirmation, with what is paused around it. */
export interface MachineFacts {
  machine: CapiMachine;
  /** Cluster.spec.paused, or undefined when the Cluster could not be read. */
  clusterPaused: boolean | undefined;
  /** The Beskar7Machine itself carries the paused annotation. */
  releasePaused: boolean;
}

/** What deleting a Machine does. The facts are those of one moment, and say so. */
export function machineDeleteEffects({
  machine: m,
  clusterPaused,
  releasePaused,
}: MachineFacts): string[] {
  const set = m.metadata.ownerReferences?.find(
    (r) => r.kind === 'MachineSet' && refGroup(r) === 'cluster.x-k8s.io',
  );
  const other = m.metadata.ownerReferences?.find((r) => r.controller);
  const controlPlane = m.metadata.labels?.[CONTROL_PLANE_LABEL] !== undefined;
  return [
    'Cluster API drains the node, which can wait for as long as workloads refuse to move, unless a drain timeout is set. ' +
      RELEASE,
    set
      ? `MachineSet ${set.name} creates a replacement once this machine is gone. It claims an available host and overwrites its disks. To have one machine less, scale down instead.`
      : other
        ? `${other.kind} ${other.name} manages this machine and may replace it.`
        : 'Nothing replaces this machine.',
    ...(set &&
    m.status?.conditions?.some((c) => c.type === 'UpToDate' && c.reason === 'NotUpToDate')
      ? [
          'This machine is out of date. Unless its deployment uses the OnDelete strategy, the replacement is made from the same old settings. If no other host is free, it can take this host again before the new machine does. If no machine of the deployment is needed meanwhile, scale it to 0 and back up instead.',
        ]
      : []),
    ...(controlPlane
      ? [
          'This is a control plane machine. Without another one, the cluster stops working and its data can be lost.',
        ]
      : []),
    ...(clusterPaused
      ? ['The cluster was paused when this opened. While it is, none of this happens.']
      : []),
    ...(clusterPaused === undefined
      ? ['Forge could not read whether the cluster is paused. While it is, none of this happens.']
      : []),
    ...(objectPaused(m)
      ? [
          'The Machine is paused by an annotation: it is not drained, released or replaced until that is removed.',
        ]
      : []),
    ...(releasePaused
      ? [
          'The Beskar7Machine is paused by an annotation: the node is drained, but its host is not powered off or released, and nothing replaces the machine, until that is removed.',
        ]
      : []),
  ];
}
