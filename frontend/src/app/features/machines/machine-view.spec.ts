import type { Beskar7Machine, PhysicalHost } from '../../core/k8s';
import {
  MACHINE_FINALIZER,
  claimedHost,
  imageName,
  machineRow,
  machineSearch,
  managedBy,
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
    // Ready is False throughout normal provisioning: progress, not a problem.
    const provisioning = machine(
      {},
      {
        status: {
          phase: 'Provisioning',
          conditions: [{ type: 'Ready', status: 'False', reason: 'Provisioning' }],
        },
      },
    );
    expect(machineRow(provisioning)).toMatchObject({ problem: '', progress: 'Provisioning' });
    // A Failed machine without a reason still reads as failed.
    expect(machineRow(machine({}, { status: { phase: 'Failed' } })).problem).toBe('Failed');
  });

  it('treats a machine created by a MachineSet or control plane as managed', () => {
    const ref = (apiVersion: string, kind: string, controller = true) => ({
      apiVersion,
      kind,
      name: `${kind.toLowerCase()}-1`,
      uid: 'u',
      controller,
    });
    expect(
      managedBy(machine({ ownerReferences: [ref('cluster.x-k8s.io/v1beta2', 'MachineSet')] })),
    ).toMatchObject({ kind: 'MachineSet', name: 'machineset-1' });
    expect(
      managedBy(
        machine({
          ownerReferences: [ref('controlplane.cluster.x-k8s.io/v1beta2', 'KubeadmControlPlane')],
        }),
      ),
    ).toMatchObject({ kind: 'KubeadmControlPlane', name: 'kubeadmcontrolplane-1' });
    expect(managedBy(machine({ ownerReferences: [ref('example.com/v1', 'Thing')] }))).toEqual({
      kind: 'Thing',
      name: 'thing-1',
      clusterAPI: false,
    });
    expect(
      managedBy(machine({ ownerReferences: [ref('example.com/v1', 'Thing', false)] })),
    ).toBeUndefined();
    // The Machine wins when several are listed.
    expect(
      managedBy(
        machine({
          ownerReferences: [
            ref('cluster.x-k8s.io/v1beta2', 'MachineSet'),
            ref('cluster.x-k8s.io/v1beta2', 'Machine'),
          ],
        }),
      ),
    ).toMatchObject({ kind: 'Machine', name: 'machine-1' });
  });

  it('shortens image URLs and tolerates odd ones', () => {
    expect(imageName('https://x.example/a/b/c.raw')).toBe('c.raw');
    expect(imageName('not a url')).toBe('not a url');
    expect(imageName(undefined)).toBe('');
  });

  it('finds the claimed host as the controller counts it', () => {
    const m = machine();
    const api = 'infrastructure.cluster.x-k8s.io/v1beta2';
    const host = (ns: string, name: string, ref?: object, consumerPool?: string) =>
      ({
        metadata: { namespace: ns, name },
        spec: { consumerRef: ref, consumerPool },
      }) as PhysicalHost;
    const ref = (namespace: string | undefined, apiVersion = api) => ({
      apiVersion,
      kind: 'Beskar7Machine',
      namespace,
      name: 'cp-abc',
    });
    // Another namespace: only through the machine's pool.
    expect(claimedHost(m, [host('hw', 'cp0', ref('team-a'), 'rack-a')])?.metadata.name).toBe('cp0');
    expect(claimedHost(m, [host('hw', 'cp0', ref('team-a'))])).toBeUndefined();
    expect(claimedHost(m, [host('hw', 'cp0', ref('team-a'), 'rack-b')])).toBeUndefined();
    // Same namespace, with or without a namespace on the ref.
    expect(claimedHost(m, [host('team-a', 'local', ref(undefined))])?.metadata.name).toBe('local');
    // Wrong apiVersion, other machine, other namespace on the ref.
    expect(claimedHost(m, [host('team-a', 'x', ref('team-a', 'example.com/v1'))])).toBeUndefined();
    expect(claimedHost(m, [host('team-a', 'x', ref('team-b'))])).toBeUndefined();
  });

  it('chooses how a machine can be released', () => {
    expect(releasePlan(machine())).toEqual({
      kind: 'owned',
      owner: { kind: 'Machine', name: 'prod-cp-xyz', clusterAPI: true },
    });
    expect(releasePlan(machine({ ownerReferences: [] }))).toEqual({ kind: 'stuck' });
    expect(releasePlan(machine({ ownerReferences: [], finalizers: [] }))).toEqual({
      kind: 'inert',
    });
    expect(releasePlan(machine({ ownerReferences: [], finalizers: ['example.com/hold'] }))).toEqual(
      { kind: 'held', finalizers: ['example.com/hold'] },
    );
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
