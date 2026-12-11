/** Kind references the frontend uses. Versions are resolved by the gateway. */
export interface KindId {
  group: string;
  kind: string;
}

const infra = 'infrastructure.cluster.x-k8s.io';
const capi = 'cluster.x-k8s.io';

export const Kinds = {
  PhysicalHost: { group: infra, kind: 'PhysicalHost' },
  PhysicalHostPool: { group: infra, kind: 'PhysicalHostPool' },
  Beskar7Machine: { group: infra, kind: 'Beskar7Machine' },
  Beskar7MachineTemplate: { group: infra, kind: 'Beskar7MachineTemplate' },
  Beskar7Cluster: { group: infra, kind: 'Beskar7Cluster' },
  Beskar7ClusterTemplate: { group: infra, kind: 'Beskar7ClusterTemplate' },
  Cluster: { group: capi, kind: 'Cluster' },
  Machine: { group: capi, kind: 'Machine' },
  MachineDeployment: { group: capi, kind: 'MachineDeployment' },
  MachineSet: { group: capi, kind: 'MachineSet' },
  ClusterClass: { group: capi, kind: 'ClusterClass' },
  KubeadmControlPlane: { group: 'controlplane.' + capi, kind: 'KubeadmControlPlane' },
  KairosControlPlane: { group: 'controlplane.' + capi, kind: 'KairosControlPlane' },
  KairosConfigTemplate: { group: 'bootstrap.' + capi, kind: 'KairosConfigTemplate' },
  Event: { group: '', kind: 'Event' },
  Namespace: { group: '', kind: 'Namespace' },
} satisfies Record<string, KindId>;
