import {
  type Beskar7Machine,
  type CapiObjectRef,
  type Condition,
  type KubeObject,
  refGroup,
} from '../../core/k8s';
import { type MachineRow, machineRow } from '../machines/machine-view';

const CAPI_GROUP = 'cluster.x-k8s.io';
const INFRA_GROUP = 'infrastructure.cluster.x-k8s.io';
export const CLUSTER_NAME_LABEL = 'cluster.x-k8s.io/cluster-name';
export const CONTROL_PLANE_LABEL = 'cluster.x-k8s.io/control-plane';
export const DEPLOYMENT_NAME_LABEL = 'cluster.x-k8s.io/deployment-name';
export const SET_NAME_LABEL = 'cluster.x-k8s.io/set-name';
/** Pauses one object only; a Cluster's spec.paused pauses everything in it. */
export const PAUSED_ANNOTATION = 'cluster.x-k8s.io/paused';

/** Replica counts Cluster API v1beta2 reports for a control plane or workers. */
export interface Replicas {
  desiredReplicas?: number;
  replicas?: number;
  readyReplicas?: number;
  availableReplicas?: number;
  upToDateReplicas?: number;
}

export interface FailureDomain {
  name: string;
  controlPlane?: boolean;
  attributes?: Record<string, string>;
}

export interface CapiCluster extends KubeObject {
  spec?: {
    paused?: boolean;
    infrastructureRef?: CapiObjectRef;
    controlPlaneRef?: CapiObjectRef;
    controlPlaneEndpoint?: { host?: string; port?: number };
    topology?: {
      classRef?: { name?: string; namespace?: string };
      /** v1beta1 form. */
      class?: string;
      version?: string;
      controlPlane?: { replicas?: number };
      workers?: { machineDeployments?: { class?: string; name?: string; replicas?: number }[] };
    };
  };
  status?: {
    phase?: string;
    conditions?: Condition[];
    initialization?: { infrastructureProvisioned?: boolean; controlPlaneInitialized?: boolean };
    controlPlane?: Replicas;
    workers?: Replicas;
    /** v1beta2: a list; v1beta1: a map keyed by name. */
    failureDomains?: FailureDomain[] | Record<string, Omit<FailureDomain, 'name'>>;
    failureMessage?: string;
    /** v1beta1 readiness flags. */
    infrastructureReady?: boolean;
    controlPlaneReady?: boolean;
    deprecated?: { v1beta1?: { failureMessage?: string; failureReason?: string } };
  };
}

export interface CapiMachine extends KubeObject {
  spec?: {
    clusterName?: string;
    version?: string;
    providerID?: string;
    failureDomain?: string;
    infrastructureRef?: CapiObjectRef;
    bootstrap?: { configRef?: CapiObjectRef; dataSecretName?: string };
  };
  status?: {
    phase?: string;
    nodeRef?: { name?: string };
    conditions?: Condition[];
    failureMessage?: string;
    deprecated?: { v1beta1?: { failureMessage?: string } };
  };
}

/** MachineDeployment or MachineSet: the fields Forge shows. */
export interface CapiMachineGroup extends KubeObject {
  spec?: {
    clusterName?: string;
    replicas?: number;
    template?: {
      spec?: {
        version?: string;
        infrastructureRef?: CapiObjectRef;
        bootstrap?: { configRef?: CapiObjectRef };
      };
    };
  };
  status?: Replicas & { phase?: string; conditions?: Condition[] };
}

/** A control plane object (KubeadmControlPlane, KairosControlPlane): common fields only. */
export interface CapiControlPlane extends KubeObject {
  spec?: {
    replicas?: number;
    version?: string;
    distribution?: string;
    machineTemplate?: {
      infrastructureRef?: CapiObjectRef;
      spec?: { infrastructureRef?: CapiObjectRef };
    };
  };
  status?: Replicas & {
    version?: string;
    initialized?: boolean;
    initialization?: { controlPlaneInitialized?: boolean };
    conditions?: Condition[];
  };
}

export interface Beskar7Cluster extends KubeObject {
  spec?: { controlPlaneEndpoint?: { host?: string; port?: number }; setNodeProviderID?: boolean };
  status?: {
    ready?: boolean;
    initialization?: { provisioned?: boolean };
    controlPlaneEndpoint?: { host?: string; port?: number };
    failureDomains?: FailureDomain[];
    conditions?: Condition[];
  };
}

export function endpoint(e: { host?: string; port?: number } | undefined): string {
  if (!e?.host) {
    return '';
  }
  return e.port ? `${e.host}:${e.port}` : e.host;
}

/** "ready of desired", or empty when the controller reported neither. */
export function replicaText(r: Replicas | undefined): string {
  if (!r || (r.desiredReplicas === undefined && r.replicas === undefined)) {
    return '';
  }
  const want = r.desiredReplicas ?? r.replicas ?? 0;
  return `${r.readyReplicas ?? 0} of ${want} ready`;
}

/** A reference's kind and name, and whether it is the given kind in the given group. */
export interface RefSummary {
  kind: string;
  name: string;
  group: string;
}

function summary(r: CapiObjectRef | undefined): RefSummary | undefined {
  return r?.kind && r.name ? { kind: r.kind, name: r.name, group: refGroup(r) } : undefined;
}

export function isBeskar7Ref(r: RefSummary | undefined, kind: string): boolean {
  return r?.kind === kind && r.group === INFRA_GROUP;
}

/** Whether the cluster's machines are paused too, not only the Cluster object. */
export function machinesPaused(c: CapiCluster): boolean {
  return !!c.spec?.paused;
}

export function isPaused(c: KubeObject & { spec?: { paused?: boolean } }): boolean {
  return !!c.spec?.paused || c.metadata.annotations?.[PAUSED_ANNOTATION] !== undefined;
}

export function failureDomains(c: CapiCluster | Beskar7Cluster): FailureDomain[] {
  const fd = c.status?.failureDomains;
  if (!fd) {
    return [];
  }
  const list = Array.isArray(fd) ? fd : Object.entries(fd).map(([name, d]) => ({ name, ...d }));
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

function failure(c: CapiCluster | CapiMachine): string {
  return c.status?.deprecated?.v1beta1?.failureMessage ?? c.status?.failureMessage ?? '';
}

export interface ClusterRow {
  key: string;
  name: string;
  namespace: string;
  phase: string;
  paused: boolean;
  deleting: boolean;
  infra: RefSummary | undefined;
  /** Infrastructure is a Beskar7Cluster: Forge shows its hosts and machines. */
  beskar7: boolean;
  controlPlane: RefSummary | undefined;
  controlPlaneReplicas: string;
  workerReplicas: string;
  version: string;
  /** ClusterClass name when the cluster uses a managed topology. */
  clusterClass: string;
  endpoint: string;
  /** A terminal failure Cluster API reported, else empty. */
  problem: string;
  created: string;
  cluster: CapiCluster;
}

export function clusterRow(c: CapiCluster): ClusterRow {
  const infra = summary(c.spec?.infrastructureRef);
  const t = c.spec?.topology;
  return {
    key: `${c.metadata.namespace ?? ''}/${c.metadata.name}`,
    name: c.metadata.name,
    namespace: c.metadata.namespace ?? '',
    phase: c.status?.phase ?? '',
    paused: isPaused(c),
    deleting: !!c.metadata.deletionTimestamp,
    infra,
    beskar7: isBeskar7Ref(infra, 'Beskar7Cluster'),
    controlPlane: summary(c.spec?.controlPlaneRef),
    controlPlaneReplicas: replicaText(c.status?.controlPlane),
    workerReplicas: replicaText(c.status?.workers),
    version: t?.version ?? '',
    clusterClass: t?.classRef?.name ?? t?.class ?? '',
    endpoint: endpoint(c.spec?.controlPlaneEndpoint),
    problem: failure(c),
    created: c.metadata.creationTimestamp ?? '',
    cluster: c,
  };
}

export function clusterSearch(r: ClusterRow, text: string): boolean {
  const q = text.trim().toLowerCase();
  if (!q) {
    return true;
  }
  return [
    r.name,
    r.namespace,
    r.phase,
    r.infra?.kind,
    r.controlPlane?.kind,
    r.version,
    r.clusterClass,
    r.endpoint,
  ].some((v) => v?.toLowerCase().includes(q));
}

/** One Cluster API Machine of the cluster, with its Beskar7Machine when it has one. */
export interface MachineNode {
  machine: CapiMachine;
  name: string;
  phase: string;
  version: string;
  node: string;
  infra: RefSummary | undefined;
  /** The Beskar7Machine the infrastructure reference names, when Forge could read it. */
  beskar7: MachineRow | undefined;
  problem: string;
  deleting: boolean;
}

export interface DeploymentNode {
  deployment: CapiMachineGroup;
  name: string;
  replicas: string;
  template: RefSummary | undefined;
  machines: MachineNode[];
}

export interface SetNode {
  set: CapiMachineGroup;
  name: string;
  replicas: string;
  template: RefSummary | undefined;
  machines: MachineNode[];
}

export interface ClusterTopology {
  controlPlane: MachineNode[];
  deployments: DeploymentNode[];
  /** MachineSets of the cluster that no MachineDeployment owns. */
  sets: SetNode[];
  /** Machines created directly, not by a control plane, deployment or set. */
  standalone: MachineNode[];
}

export interface TopologyInputs {
  machines: CapiMachine[];
  machineSets: CapiMachineGroup[];
  deployments: CapiMachineGroup[];
  beskar7Machines: Beskar7Machine[];
}

function inCluster(o: KubeObject & { spec?: { clusterName?: string } }, c: CapiCluster): boolean {
  return o.metadata.namespace === c.metadata.namespace && o.spec?.clusterName === c.metadata.name;
}

function ownedBy(o: KubeObject, kind: string): string | undefined {
  return o.metadata.ownerReferences?.find((r) => r.kind === kind && refGroup(r) === CAPI_GROUP)
    ?.name;
}

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name.localeCompare(b.name);
}

function groupReplicas(g: CapiMachineGroup): string {
  return replicaText({ desiredReplicas: g.spec?.replicas, ...g.status });
}

function machineNode(m: CapiMachine, b7: Map<string, Beskar7Machine>): MachineNode {
  const infra = summary(m.spec?.infrastructureRef);
  const b = isBeskar7Ref(infra, 'Beskar7Machine') ? b7.get(infra!.name) : undefined;
  return {
    machine: m,
    name: m.metadata.name,
    phase: m.status?.phase ?? '',
    version: m.spec?.version ?? '',
    node: m.status?.nodeRef?.name ?? '',
    infra,
    beskar7: b ? machineRow(b) : undefined,
    problem: failure(m),
    deleting: !!m.metadata.deletionTimestamp,
  };
}

/**
 * The cluster's machines grouped the way Cluster API creates them: control
 * plane (label cluster.x-k8s.io/control-plane), MachineDeployments and their
 * MachineSets (owner references, then the deployment-name and set-name
 * labels), MachineSets without a deployment, and standalone Machines.
 * Membership is spec.clusterName in the cluster's namespace.
 */
export function clusterTopology(c: CapiCluster, input: TopologyInputs): ClusterTopology {
  const b7 = new Map(
    input.beskar7Machines
      .filter((m) => m.metadata.namespace === c.metadata.namespace)
      .map((m) => [m.metadata.name, m]),
  );
  const machines = input.machines.filter((m) => inCluster(m, c));
  const deployments = input.deployments.filter((d) => inCluster(d, c));
  const sets = input.machineSets.filter((s) => inCluster(s, c));
  const deploymentNames = new Set(deployments.map((d) => d.metadata.name));
  const setDeployment = new Map(
    sets.map((s) => [
      s.metadata.name,
      ownedBy(s, 'MachineDeployment') ?? s.metadata.labels?.[DEPLOYMENT_NAME_LABEL],
    ]),
  );

  const controlPlane: MachineNode[] = [];
  const byDeployment = new Map<string, MachineNode[]>();
  const bySet = new Map<string, MachineNode[]>();
  const standalone: MachineNode[] = [];
  for (const m of machines) {
    const node = machineNode(m, b7);
    if (m.metadata.labels?.[CONTROL_PLANE_LABEL] !== undefined) {
      controlPlane.push(node);
      continue;
    }
    const set = ownedBy(m, 'MachineSet') ?? m.metadata.labels?.[SET_NAME_LABEL];
    const dep = (set && setDeployment.get(set)) ?? m.metadata.labels?.[DEPLOYMENT_NAME_LABEL];
    if (dep && deploymentNames.has(dep)) {
      byDeployment.set(dep, [...(byDeployment.get(dep) ?? []), node]);
    } else if (set && setDeployment.has(set)) {
      bySet.set(set, [...(bySet.get(set) ?? []), node]);
    } else {
      standalone.push(node);
    }
  }

  return {
    controlPlane: controlPlane.sort(byName),
    deployments: deployments
      .map((d) => ({
        deployment: d,
        name: d.metadata.name,
        replicas: groupReplicas(d),
        template: summary(d.spec?.template?.spec?.infrastructureRef),
        machines: (byDeployment.get(d.metadata.name) ?? []).sort(byName),
      }))
      .sort(byName),
    sets: sets
      .filter((s) => {
        const dep = setDeployment.get(s.metadata.name);
        return !dep || !deploymentNames.has(dep);
      })
      .map((s) => ({
        set: s,
        name: s.metadata.name,
        replicas: groupReplicas(s),
        template: summary(s.spec?.template?.spec?.infrastructureRef),
        machines: (bySet.get(s.metadata.name) ?? []).sort(byName),
      }))
      .sort(byName),
    standalone: standalone.sort(byName),
  };
}

/** Control plane kinds Forge can read, by kind name. */
export const READABLE_CONTROL_PLANES = ['KubeadmControlPlane', 'KairosControlPlane'] as const;

export function readableControlPlane(
  r: RefSummary | undefined,
): (typeof READABLE_CONTROL_PLANES)[number] | undefined {
  return r?.group === 'controlplane.' + CAPI_GROUP
    ? READABLE_CONTROL_PLANES.find((k) => k === r.kind)
    : undefined;
}
