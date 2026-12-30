import type { KubeObject } from '../../../core/k8s';
import { OBJECT_KINDS, type ObjectKind } from './export-file';
import { type Root, otherNamespace, relatedObjects } from './related';

const INFRA = 'infrastructure.cluster.x-k8s.io';
const CAPI = 'cluster.x-k8s.io';

function obj(kind: ObjectKind, id: string, spec: object = {}, meta: object = {}): KubeObject {
  const [namespace, name] = id.split('/');
  return {
    apiVersion: `${INFRA}/v1beta2`,
    kind,
    metadata: { name, namespace: namespace || undefined, uid: id, resourceVersion: '1', ...meta },
    spec,
  };
}
const claim = (id: string) => {
  const [namespace, name] = id.split('/');
  return { apiVersion: `${INFRA}/v1beta2`, kind: 'Beskar7Machine', namespace, name };
};
const infra = (kind: ObjectKind, name: string) => ({ apiGroup: INFRA, kind, name });

/** Two machines of one deployment; the host of the first is in the namespace of a pool. */
function site(): Record<ObjectKind, { value: KubeObject[] }> {
  const machine = (n: string, providerID?: string, template = 'gold-v1') => [
    obj(
      'Beskar7Machine',
      `team/${n}`,
      { providerID, poolRef: 'racks' },
      {
        labels: { [`${CAPI}/cluster-name`]: 'prod' },
        annotations: { [`${CAPI}/cloned-from-name`]: template },
        ownerReferences: [{ apiVersion: `${CAPI}/v1beta2`, kind: 'Machine', name: `${n}-m` }],
      },
    ),
    obj(
      'Machine',
      `team/${n}-m`,
      { clusterName: 'prod' },
      { labels: { [`${CAPI}/deployment-name`]: 'workers' } },
    ),
  ];
  const all = [
    ...machine('a', 'b7://metal/h1'),
    ...machine('b'),
    obj('PhysicalHost', 'metal/h1', { consumerRef: claim('team/a'), consumerPool: 'racks' }),
    obj('PhysicalHost', 'metal/h2'),
    obj('PhysicalHost', 'team/h1'),
    obj('PhysicalHostPool', '/racks'),
    obj('PhysicalHostPool', '/others'),
    obj('Beskar7MachineTemplate', 'team/gold-v1'),
    obj('Beskar7MachineTemplate', 'team/gold-v2'),
    obj('Beskar7MachineTemplate', 'team/silver'),
    obj('MachineDeployment', 'team/workers', {
      template: { spec: { infrastructureRef: infra('Beskar7MachineTemplate', 'gold-v2') } },
    }),
    obj('MachineDeployment', 'team/others'),
    obj('Cluster', 'team/prod', { infrastructureRef: infra('Beskar7Cluster', 'prod-infra') }),
    obj('Cluster', 'team/test'),
    obj('Beskar7Cluster', 'team/prod-infra'),
    obj('Beskar7Cluster', 'team/test'),
  ];
  return Object.fromEntries(
    OBJECT_KINDS.map((k) => [k, { value: all.filter((o) => o.kind === k) }]),
  ) as Record<ObjectKind, { value: KubeObject[] }>;
}
const find = (s: ReturnType<typeof site>, kind: ObjectKind, name: string) =>
  s[kind].value.find((o) => o.metadata.name === name)! as KubeObject & {
    spec: Record<string, unknown>;
    status?: unknown;
  };

const HOST: Root = { kind: 'PhysicalHost', namespace: 'metal', name: 'h1' };
const MACHINE: Root = { kind: 'Beskar7Machine', namespace: 'team', name: 'a' };
const ALL = [
  'Beskar7Cluster/team/prod-infra',
  'Beskar7Machine/team/a',
  'Beskar7MachineTemplate/team/gold-v1',
  'Beskar7MachineTemplate/team/gold-v2',
  'Cluster/team/prod',
  'Machine/team/a-m',
  'MachineDeployment/team/workers',
  'PhysicalHost/metal/h1',
  'PhysicalHostPool//racks',
];

describe('relatedObjects', () => {
  it('finds the same from the host and from its machine', () => {
    for (const root of [HOST, MACHINE]) {
      const { ids, notFound } = relatedObjects(root, site());
      expect([...ids].sort(), root.kind).toEqual(ALL);
      expect(notFound.size).toBe(0);
    }
  });

  it('finds a claimed host before the machine names it', () => {
    const s = site();
    delete find(s, 'Beskar7Machine', 'a').spec['providerID'];
    expect([...relatedObjects(MACHINE, s).ids].sort()).toEqual(ALL);
  });

  it('finds a machine that names a host which no longer names it', () => {
    const s = site();
    delete find(s, 'PhysicalHost', 'h1').spec['consumerRef'];
    expect(relatedObjects(HOST, s).ids).toContain('Beskar7Machine/team/a');
  });

  it('has only the host and its pools if nothing claimed it', () => {
    const free = { ...HOST, name: 'h2' };
    expect([...relatedObjects(free, site()).ids]).toEqual(['PhysicalHost/metal/h2']);
  });

  it('says what is named but was not read', () => {
    const s = site();
    s.PhysicalHostPool.value = [];
    s.Machine.value = [];
    const { ids, notFound } = relatedObjects(HOST, s);
    expect(Object.fromEntries(notFound)).toEqual({
      Machine: new Set(['team']),
      PhysicalHostPool: new Set(['']),
    });
    // The label of the machine names its cluster too.
    expect(ids).toContain('Cluster/team/prod');
  });

  it('says what is not known because something was not read', () => {
    const machine = ['Beskar7Cluster', 'Beskar7MachineTemplate', 'Cluster', 'Machine'];
    const cases: [Root, ObjectKind, string[]][] = [
      [HOST, 'Cluster', ['Beskar7Cluster']],
      [HOST, 'MachineDeployment', ['Beskar7MachineTemplate']],
      [HOST, 'Machine', ['Beskar7MachineTemplate', 'MachineDeployment']],
      [HOST, 'Beskar7Machine', [...machine, 'MachineDeployment']],
      [
        HOST,
        'PhysicalHost',
        ['Beskar7Cluster', 'Beskar7Machine', ...machine.slice(1), 'MachineDeployment'].concat(
          'PhysicalHostPool',
        ),
      ],
      [MACHINE, 'PhysicalHost', ['PhysicalHostPool']],
      [HOST, 'PhysicalHostPool', []],
    ];
    for (const [root, denied, unknown] of cases) {
      const s = site();
      s[denied].value = [];
      const r = relatedObjects(root, s);
      expect([...r.notFound.keys()], denied).toEqual([denied]);
      expect([...r.unknown.keys()].sort(), denied).toEqual(unknown.sort());
      expect([...new Set(r.unknown.values())]).toEqual(unknown.length ? [denied] : []);
    }
    expect(relatedObjects(HOST, site()).unknown.size).toBe(0);
  });

  it('says that a claimed host cannot be found when nothing names it', () => {
    const s = site();
    find(s, 'Beskar7Machine', 'b').status = {
      conditions: [{ type: 'PhysicalHostAssociated', status: 'True' }],
    };
    expect([...relatedObjects({ ...MACHINE, name: 'b' }, s).notFound.keys()]).toEqual([
      'PhysicalHost',
    ]);
  });

  it('ignores a consumer that is not a machine of Beskar7', () => {
    const s = site();
    delete find(s, 'Beskar7Machine', 'a').spec['providerID'];
    const h = find(s, 'PhysicalHost', 'h1');
    h.spec['consumerRef'] = { ...claim('team/a'), apiVersion: 'corp.example/v1' };
    expect([...relatedObjects(HOST, s).ids].sort()).toEqual([
      'PhysicalHost/metal/h1',
      'PhysicalHostPool//racks',
    ]);
    expect(otherNamespace(h)).toBeUndefined();
  });
});

describe('otherNamespace', () => {
  it('is that of the claiming machine or the claimed host', () => {
    const s = site();
    expect(otherNamespace(find(s, 'PhysicalHost', 'h1'))).toBe('team');
    expect(otherNamespace(find(s, 'Beskar7Machine', 'a'))).toBe('metal');
    expect(otherNamespace(find(s, 'Beskar7Machine', 'b'))).toBeUndefined();
    expect(otherNamespace(undefined)).toBeUndefined();
  });
});
