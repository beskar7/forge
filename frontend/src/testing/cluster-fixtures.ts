import type { Beskar7Machine } from '../app/core/k8s';
import type {
  CapiCluster,
  CapiMachine,
  CapiMachineGroup,
} from '../app/features/clusters/cluster-view';

/** Cluster API fixtures shared by the cluster specs (a spec file imported elsewhere reruns its tests). */
/** A Beskar7Machine with a providerID (kept here: importing a spec file reruns its tests). */
export function b7machine(meta: { name: string; namespace: string }): Beskar7Machine {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'Beskar7Machine',
    metadata: { ...meta, uid: `uid-${meta.name}`, resourceVersion: '1' },
    spec: { providerID: 'b7://hw/cp0', targetImageURL: 'https://images.example/kairos.raw' },
    status: { phase: 'Provisioned', ready: true },
  };
}

export function cluster(over: Partial<CapiCluster> = {}): CapiCluster {
  return {
    apiVersion: 'cluster.x-k8s.io/v1beta2',
    kind: 'Cluster',
    metadata: {
      name: 'prod',
      namespace: 'team-a',
      uid: 'uid-prod',
      resourceVersion: '5',
      creationTimestamp: '2026-12-01T00:00:00Z',
    },
    spec: {
      infrastructureRef: {
        apiGroup: 'infrastructure.cluster.x-k8s.io',
        kind: 'Beskar7Cluster',
        name: 'prod',
      },
      controlPlaneRef: {
        apiGroup: 'controlplane.cluster.x-k8s.io',
        kind: 'KairosControlPlane',
        name: 'prod-cp',
      },
      controlPlaneEndpoint: { host: '192.0.2.10', port: 6443 },
    },
    status: {
      phase: 'Provisioned',
      controlPlane: { desiredReplicas: 1, replicas: 1, readyReplicas: 1 },
      workers: { desiredReplicas: 2, replicas: 2, readyReplicas: 1 },
    },
    ...over,
  };
}

const owner = (kind: string, name: string) => ({
  apiVersion: 'cluster.x-k8s.io/v1beta2',
  kind,
  name,
  uid: `uid-${name}`,
  controller: true,
});

export function capiMachine(
  name: string,
  labels: Record<string, string> = {},
  extra: { owner?: [string, string]; cluster?: string; namespace?: string; infra?: string } = {},
): CapiMachine {
  return {
    apiVersion: 'cluster.x-k8s.io/v1beta2',
    kind: 'Machine',
    metadata: {
      name,
      uid: `uid-${name}`,
      resourceVersion: '1',
      namespace: extra.namespace ?? 'team-a',
      labels: { 'cluster.x-k8s.io/cluster-name': extra.cluster ?? 'prod', ...labels },
      ownerReferences: extra.owner ? [owner(...extra.owner)] : undefined,
    },
    spec: {
      clusterName: extra.cluster ?? 'prod',
      version: 'v1.34.8',
      infrastructureRef: {
        apiGroup: 'infrastructure.cluster.x-k8s.io',
        kind: 'Beskar7Machine',
        name: extra.infra ?? `${name}-b7`,
      },
    },
    status: { phase: 'Running', nodeRef: { name: `node-${name}` } },
  };
}

export function group(
  kind: 'MachineDeployment' | 'MachineSet',
  name: string,
  extra: { owner?: [string, string]; labels?: Record<string, string>; cluster?: string } = {},
): CapiMachineGroup {
  return {
    apiVersion: 'cluster.x-k8s.io/v1beta2',
    kind,
    metadata: {
      name,
      uid: `uid-${name}`,
      resourceVersion: '1',
      namespace: 'team-a',
      labels: extra.labels,
      ownerReferences: extra.owner ? [owner(...extra.owner)] : undefined,
    },
    spec: {
      clusterName: extra.cluster ?? 'prod',
      replicas: 2,
      template: {
        spec: {
          infrastructureRef: {
            apiGroup: 'infrastructure.cluster.x-k8s.io',
            kind: 'Beskar7MachineTemplate',
            name: 'workers-v1',
          },
        },
      },
    },
    status: { replicas: 2, readyReplicas: 1 },
  };
}
