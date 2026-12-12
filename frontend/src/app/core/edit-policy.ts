import type { KindId } from './kinds';

const infra = 'infrastructure.cluster.x-k8s.io';

/**
 * Kinds Forge never updates in place, with the reason shown to the user.
 * The gateway permits these updates (RBAC still applies), so this is a
 * console policy: the object pages show their YAML read-only and the YAML
 * workspace refuses updates (creating them stays possible).
 */
const NO_UPDATE: Record<string, string> = {
  [`${infra}/Beskar7Machine`]:
    'Beskar7Machine specs are not edited in place. Change the Beskar7MachineTemplate and roll out new machines.',
  [`${infra}/Beskar7MachineTemplate`]:
    'Templates are not edited in place: machines already made from it would not change, and new ones would differ from them. Clone it to a new template and point the machine deployment or control plane at the clone.',
  [`${infra}/Beskar7ClusterTemplate`]:
    'Templates are not edited in place: clusters already made from it would not change. Create a new template and point the ClusterClass at it.',
  ['cluster.x-k8s.io/Cluster']:
    'Forge does not edit Clusters, apart from pausing and resuming them on the Summary tab. Change the cluster through its control plane and machine deployments, or in the source it is managed from.',
};

/** Why Forge does not update objects of this kind in place, or null. */
export function noUpdateReason(kind: KindId): string | null {
  return NO_UPDATE[`${kind.group}/${kind.kind}`] ?? null;
}
