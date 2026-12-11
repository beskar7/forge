import type { KindRule } from '../app/features/workspace/workspace';

const infra = 'infrastructure.cluster.x-k8s.io';
const all = ['get', 'list', 'watch', 'create', 'update', 'delete'];

/** Kinds as ListKinds reports them, for workspace tests. */
export const WORKSPACE_KINDS: KindRule[] = [
  { group: infra, kind: 'PhysicalHost', namespaced: true, versions: ['v1beta2'], verbs: all },
  { group: infra, kind: 'PhysicalHostPool', namespaced: false, versions: ['v1beta2'], verbs: all },
  {
    group: 'cluster.x-k8s.io',
    kind: 'Machine',
    namespaced: true,
    versions: ['v1beta2'],
    verbs: ['get', 'list', 'watch'],
  },
  { group: '', kind: 'Event', namespaced: true, versions: ['v1'], verbs: ['get', 'list', 'watch'] },
  {
    group: infra,
    kind: 'Beskar7MachineTemplate',
    namespaced: true,
    versions: ['v1beta2'],
    verbs: all,
  },
];

/** A PhysicalHost document; `extra` is appended under the top level. */
export function hostDoc(name: string, extra = ''): string {
  return `apiVersion: ${infra}/v1beta2\nkind: PhysicalHost\nmetadata:\n  name: ${name}\n${extra}`;
}
