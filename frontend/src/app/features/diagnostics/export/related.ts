import {
  type Beskar7Machine,
  type Beskar7MachineTemplate,
  type CapiObjectRef,
  type KubeObject,
  Labels,
  type PhysicalHost,
  condition,
  refGroup,
} from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import {
  CLUSTER_NAME_LABEL,
  type CapiCluster,
  type CapiMachine,
  DEPLOYMENT_NAME_LABEL,
} from '../../clusters/cluster-view';
import { claimedHost, ownerMachine, providerHost } from '../../machines/machine-view';
import { CLONED_FROM_NAME } from '../../templates/template-view';
import type { ObjectKind } from './export-file';

/** The object an export from its page is about. */
export interface Root {
  kind: 'PhysicalHost' | 'Beskar7Machine';
  namespace: string;
  name: string;
}

export const objectId = (kind: string, namespace: string | undefined, name: string | undefined) =>
  `${kind}/${namespace ?? ''}/${name ?? ''}`;

/** A namespace that is not known. */
const ELSEWHERE = '?';

/** What is found through a Beskar7Machine. */
const OF_MACHINE = [
  'Machine',
  'Beskar7MachineTemplate',
  'MachineDeployment',
  'Cluster',
  'Beskar7Cluster',
] as const satisfies readonly ObjectKind[];

/** The name a reference holds, if it is to a kind of Beskar7. */
function refName(ref: CapiObjectRef | undefined, kind: ObjectKind): string | undefined {
  return ref?.kind === kind && refGroup(ref) === Kinds[kind].group ? ref.name : undefined;
}

/** A host of a pool can be claimed from another namespace, which then has the rest. */
export function otherNamespace(root: KubeObject | undefined): string | undefined {
  let ns: string | undefined;
  if (root?.kind === 'PhysicalHost') {
    const ref = (root as PhysicalHost).spec?.consumerRef;
    ns = refName(ref, 'Beskar7Machine') && ref?.namespace;
  } else if (root) {
    ns = providerHost((root as Beskar7Machine).spec?.providerID)?.namespace;
  }
  return ns && ns !== root?.metadata.namespace ? ns : undefined;
}

/**
 * The machine has a host that nothing near it names: one of a pool, in another
 * namespace. Beskar7 sets the providerID only after the inspection.
 */
export function claimedThroughPool(m: Beskar7Machine, hosts: PhysicalHost[]): boolean {
  return (
    !!m.spec?.poolRef &&
    !providerHost(m.spec.providerID) &&
    condition(m, 'PhysicalHostAssociated')?.status === 'True' &&
    !claimedHost(m, hosts)
  );
}

export function poolsOf(h: PhysicalHost): string[] {
  return [
    ...(h.spec?.consumerPool ? [h.spec.consumerPool] : []),
    ...Object.keys(h.metadata.labels ?? {})
      .filter((k) => k.startsWith(Labels.poolPrefix))
      .map((k) => k.slice(Labels.poolPrefix.length)),
  ];
}

/**
 * The object and what belongs to it (ADR-0026): the host with its pools, the
 * machines, their template and MachineDeployment, and the cluster with its
 * Beskar7Cluster. Kinds of which a named object was not read are in notFound,
 * with the namespaces it should have been in.
 * What only such an object names is not known: unknown has its kinds, each
 * with the kind that was not read.
 */
export function relatedObjects(
  root: Root,
  objects: Record<ObjectKind, { value: KubeObject[] }>,
): {
  ids: Set<string>;
  notFound: Map<ObjectKind, Set<string>>;
  unknown: Map<ObjectKind, ObjectKind>;
} {
  const ids = new Set<string>();
  const notFound = new Map<ObjectKind, Set<string>>();
  const unknown = new Map<ObjectKind, ObjectKind>();

  /** The object, unless it was added before. What only it names is behind it. */
  const add = <T extends KubeObject>(
    kind: ObjectKind,
    namespace: string | undefined,
    name: string | undefined,
    behind: readonly ObjectKind[] = [],
  ): T | undefined => {
    const id = objectId(kind, namespace, name);
    if (!name || ids.has(id)) {
      return undefined;
    }
    const found = objects[kind].value.find(
      (o) => o.metadata.name === name && (o.metadata.namespace ?? '') === (namespace ?? ''),
    );
    if (!found) {
      notFound.set(kind, (notFound.get(kind) ?? new Set()).add(namespace ?? ''));
      behind.forEach((k) => unknown.set(k, unknown.get(k) ?? kind));
      return undefined;
    }
    ids.add(id);
    return found as T;
  };
  const addHost = (namespace: string | undefined, name: string, behind: readonly ObjectKind[]) => {
    const h = add<PhysicalHost>('PhysicalHost', namespace, name, behind);
    if (h) {
      poolsOf(h).forEach((p) => add('PhysicalHostPool', '', p));
    }
    return h;
  };
  const addCluster = (namespace: string | undefined, name: string | undefined) => {
    const c = add<CapiCluster>('Cluster', namespace, name, ['Beskar7Cluster']);
    add('Beskar7Cluster', namespace, refName(c?.spec?.infrastructureRef, 'Beskar7Cluster'));
  };
  const addMachine = (
    namespace: string | undefined,
    name: string,
    behind: readonly ObjectKind[] = [],
  ) => {
    const m = add<Beskar7Machine>('Beskar7Machine', namespace, name, [...OF_MACHINE, ...behind]);
    if (!m) {
      return undefined;
    }
    add('PhysicalHostPool', '', m.spec?.poolRef);
    const labels = m.metadata.labels ?? {};
    const owner = add<CapiMachine>('Machine', namespace, ownerMachine(m), [
      ...(labels[DEPLOYMENT_NAME_LABEL]
        ? []
        : (['MachineDeployment', 'Beskar7MachineTemplate'] as const)),
      ...(labels[CLUSTER_NAME_LABEL] ? [] : (['Cluster', 'Beskar7Cluster'] as const)),
    ]);
    const deployment = add<KubeObject & { spec?: { template?: { spec?: CapiMachine['spec'] } } }>(
      'MachineDeployment',
      namespace,
      owner?.metadata.labels?.[DEPLOYMENT_NAME_LABEL] ?? labels[DEPLOYMENT_NAME_LABEL],
      ['Beskar7MachineTemplate'],
    );
    // In a rollout, the one it was made from is not the one the next is made from.
    for (const template of [
      m.metadata.annotations?.[CLONED_FROM_NAME],
      refName(deployment?.spec?.template?.spec?.infrastructureRef, 'Beskar7MachineTemplate'),
    ]) {
      add<Beskar7MachineTemplate>('Beskar7MachineTemplate', namespace, template);
    }
    addCluster(namespace, owner?.spec?.clusterName ?? labels[CLUSTER_NAME_LABEL]);
    return m;
  };

  if (root.kind === 'PhysicalHost') {
    const h = addHost(root.namespace, root.name, [
      'PhysicalHostPool',
      'Beskar7Machine',
      ...OF_MACHINE,
    ]);
    const machine = refName(h?.spec?.consumerRef, 'Beskar7Machine');
    if (machine) {
      addMachine(h?.spec?.consumerRef?.namespace || root.namespace, machine);
    }
    // Also one that still names the host, although the host no longer names it,
    // if it is in a namespace that was read.
    for (const m of objects.Beskar7Machine.value as Beskar7Machine[]) {
      const named = providerHost(m.spec?.providerID);
      if (named?.name === root.name && named.namespace === root.namespace) {
        addMachine(m.metadata.namespace, m.metadata.name);
      }
    }
  } else {
    const m = addMachine(root.namespace, root.name, ['PhysicalHost', 'PhysicalHostPool']);
    if (m) {
      const claimed = claimedHost(m, objects.PhysicalHost.value as PhysicalHost[]);
      const named = providerHost(m.spec?.providerID);
      if (claimed) {
        addHost(claimed.metadata.namespace, claimed.metadata.name, []);
      }
      if (named) {
        addHost(named.namespace, named.name, ['PhysicalHostPool']);
      }
      if (!claimed && !named && condition(m, 'PhysicalHostAssociated')?.status === 'True') {
        notFound.set('PhysicalHost', new Set([ELSEWHERE]));
      }
    }
  }
  return { ids, notFound, unknown };
}
