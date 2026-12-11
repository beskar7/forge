import type { Beskar7Machine, PhysicalHost } from '../../core/k8s';
import {
  MACHINE_FINALIZER,
  claimedHost,
  imageName,
  machineRow,
  machineSearch,
  ownerMachine,
  providerHost,
  releasePlan,
} from './machine-view';

export function machine(
  over: Partial<Beskar7Machine['metadata']> = {},
  extra: Partial<Beskar7Machine> = {},
): Beskar7Machine {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'Beskar7Machine',
    metadata: {
      name: 'cp-abc',
      namespace: 'team-a',
      uid: 'uid-cp-abc',
      resourceVersion: '9',
      labels: { 'cluster.x-k8s.io/cluster-name': 'prod' },
      ownerReferences: [
        {
          apiVersion: 'cluster.x-k8s.io/v1beta2',
          kind: 'Machine',
          name: 'prod-cp-xyz',
          uid: 'm1',
          controller: true,
        },
      ],
      finalizers: [MACHINE_FINALIZER],
      ...over,
    },
    spec: {
      targetImageURL: 'https://images.example/kairos/v3.2%2Bk8s.raw',
      targetImageDigest: 'sha256:' + 'a'.repeat(64),
      inspectionImageURL: 'https://images.example/inspector.ipxe',
      providerID: 'b7://hw/cp0',
      poolRef: 'rack-a',
    },
    status: { phase: 'Provisioned', ready: true },
    ...extra,
  };
}

describe('machine view', () => {
  it('parses providerIDs of the b7:// form only', () => {
    expect(providerHost('b7://hw/cp0')).toEqual({ namespace: 'hw', name: 'cp0' });
    expect(providerHost('b7://hw/cp0/extra')).toBeUndefined();
    expect(providerHost('aws:///i-1')).toBeUndefined();
    expect(providerHost(undefined)).toBeUndefined();
  });

  it('finds the owning Cluster API Machine', () => {
    expect(ownerMachine(machine())).toBe('prod-cp-xyz');
    expect(
      ownerMachine(
        machine({
          ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Machine', name: 'x', uid: 'u' }],
        }),
      ),
    ).toBeUndefined();
  });

  it('flattens a machine for tables', () => {
    const r = machineRow(machine());
    expect(r).toMatchObject({
      key: 'team-a/cp-abc',
      phase: 'Provisioned',
      ready: true,
      cluster: 'prod',
      owner: 'prod-cp-xyz',
      host: { namespace: 'hw', name: 'cp0' },
      pool: 'rack-a',
      image: 'v3.2+k8s.raw',
      problem: '',
      deleting: false,
    });
  });

  it('reports why a machine failed or is not ready', () => {
    const failed = machine(
      {},
      {
        status: {
          phase: 'Failed',
          conditions: [
            {
              type: 'Ready',
              status: 'False',
              reason: 'InvalidHostSelector',
              message: 'bad selector',
            },
          ],
        },
      },
    );
    expect(machineRow(failed).problem).toBe('InvalidHostSelector: bad selector');
    const ok = machine(
      {},
      { status: { phase: 'Provisioned', conditions: [{ type: 'Ready', status: 'True' }] } },
    );
    expect(machineRow(ok).problem).toBe('');
  });

  it('shortens image URLs and tolerates odd ones', () => {
    expect(imageName('https://x.example/a/b/c.raw')).toBe('c.raw');
    expect(imageName('not a url')).toBe('not a url');
    expect(imageName(undefined)).toBe('');
  });

  it('finds the claimed host by consumerRef, also across namespaces', () => {
    const m = machine();
    const host = (ns: string, name: string, ref?: object) =>
      ({ metadata: { namespace: ns, name }, spec: { consumerRef: ref } }) as PhysicalHost;
    const hosts = [
      host('hw', 'other', { kind: 'Beskar7Machine', namespace: 'team-b', name: 'cp-abc' }),
      host('hw', 'cp0', { kind: 'Beskar7Machine', namespace: 'team-a', name: 'cp-abc' }),
    ];
    expect(claimedHost(m, hosts)?.metadata.name).toBe('cp0');
    // A consumerRef without a namespace means the host's own namespace.
    expect(
      claimedHost(m, [host('team-a', 'local', { kind: 'Beskar7Machine', name: 'cp-abc' })])
        ?.metadata.name,
    ).toBe('local');
    expect(
      claimedHost(m, [host('hw', 'x', { kind: 'Machine', namespace: 'team-a', name: 'cp-abc' })]),
    ).toBeUndefined();
  });

  it('chooses how a machine can be released', () => {
    expect(releasePlan(machine())).toEqual({ kind: 'owned', owner: 'prod-cp-xyz' });
    expect(releasePlan(machine({ ownerReferences: [] }))).toEqual({ kind: 'stuck' });
    expect(releasePlan(machine({ ownerReferences: [], finalizers: [] }))).toEqual({
      kind: 'inert',
    });
  });

  it('searches names, cluster, host, pool and image', () => {
    const r = machineRow(machine());
    for (const q of ['CP-ABC', 'prod', 'cp0', 'rack-a', 'k8s.raw', 'team-a']) {
      expect(machineSearch(r, q)).toBe(true);
    }
    expect(machineSearch(r, 'nope')).toBe(false);
    expect(machineSearch(r, '  ')).toBe(true);
  });
});
