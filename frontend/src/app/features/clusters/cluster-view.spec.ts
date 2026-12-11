import { b7machine, capiMachine, cluster, group } from '../../../testing/cluster-fixtures';
import {
  clusterRow,
  clusterSearch,
  clusterTopology,
  failureDomains,
  readableControlPlane,
  replicaText,
} from './cluster-view';

describe('cluster view', () => {
  it('summarizes a Beskar7 cluster', () => {
    const r = clusterRow(cluster());
    expect(r).toMatchObject({
      name: 'prod',
      namespace: 'team-a',
      phase: 'Provisioned',
      beskar7: true,
      paused: false,
      controlPlane: { kind: 'KairosControlPlane', name: 'prod-cp' },
      controlPlaneReplicas: '1 of 1 ready',
      workerReplicas: '1 of 2 ready',
      endpoint: '192.0.2.10:6443',
      problem: '',
    });
    expect(clusterSearch(r, 'kairos')).toBe(true);
    expect(clusterSearch(r, '192.0.2')).toBe(true);
    expect(clusterSearch(r, 'nope')).toBe(false);
  });

  it('recognizes other providers, topology, pause and failures', () => {
    const r = clusterRow(
      cluster({
        metadata: {
          name: 'x',
          namespace: 'n',
          uid: 'u',
          resourceVersion: '1',
          annotations: { 'cluster.x-k8s.io/paused': '' },
        },
        spec: {
          infrastructureRef: {
            apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta1',
            kind: 'DockerCluster',
            name: 'x',
          },
          topology: { classRef: { name: 'beskar7-class' }, version: 'v1.34.8' },
        },
        status: { deprecated: { v1beta1: { failureMessage: 'boom' } } },
      }),
    );
    expect(r).toMatchObject({
      beskar7: false,
      paused: true,
      clusterClass: 'beskar7-class',
      version: 'v1.34.8',
      problem: 'boom',
      controlPlaneReplicas: '',
      phase: '',
    });
    // The v1beta1 topology class name and the v1beta1 apiVersion-only Beskar7 reference.
    const old = clusterRow(
      cluster({
        spec: {
          infrastructureRef: {
            apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta1',
            kind: 'Beskar7Cluster',
            name: 'prod',
          },
          topology: { class: 'old-class' },
        },
      }),
    );
    expect(old.beskar7).toBe(true);
    expect(old.clusterClass).toBe('old-class');
  });

  it('reads failure domains in list and map form', () => {
    expect(
      failureDomains(
        cluster({
          status: {
            failureDomains: [
              { name: 'rack-b' },
              { name: 'rack-a', controlPlane: true, attributes: { room: '1' } },
            ],
          },
        }),
      ).map((d) => d.name),
    ).toEqual(['rack-a', 'rack-b']);
    expect(
      failureDomains(
        cluster({ status: { failureDomains: { z2: {}, z1: { controlPlane: true } } } }),
      ),
    ).toEqual([{ name: 'z1', controlPlane: true }, { name: 'z2' }]);
    expect(failureDomains(cluster({ status: {} }))).toEqual([]);
  });

  it('formats replica counts', () => {
    expect(replicaText(undefined)).toBe('');
    expect(replicaText({})).toBe('');
    expect(replicaText({ replicas: 3 })).toBe('0 of 3 ready');
    expect(replicaText({ desiredReplicas: 3, replicas: 2, readyReplicas: 2 })).toBe('2 of 3 ready');
  });

  it('groups machines into control plane, deployments, sets and standalone', () => {
    const t = clusterTopology(cluster(), {
      machines: [
        capiMachine(
          'cp-0',
          { 'cluster.x-k8s.io/control-plane': '' },
          { owner: ['KairosControlPlane', 'prod-cp'] },
        ),
        capiMachine('md-0', {}, { owner: ['MachineSet', 'workers-abc'] }),
        // Found through labels when owner references are missing.
        capiMachine('md-1', { 'cluster.x-k8s.io/set-name': 'workers-abc' }),
        capiMachine('ms-0', {}, { owner: ['MachineSet', 'alone'] }),
        capiMachine('solo', {}, { infra: 'solo-b7' }),
        capiMachine('other', {}, { cluster: 'staging' }),
        capiMachine('elsewhere', {}, { namespace: 'team-b' }),
      ],
      deployments: [
        group('MachineDeployment', 'workers'),
        group('MachineDeployment', 'staging-md', { cluster: 'staging' }),
      ],
      machineSets: [
        group('MachineSet', 'workers-abc', { owner: ['MachineDeployment', 'workers'] }),
        group('MachineSet', 'alone'),
      ],
      beskar7Machines: [
        b7machine({ name: 'cp-0-b7', namespace: 'team-a' }),
        b7machine({ name: 'solo-b7', namespace: 'team-a' }),
        // Same name in another namespace: not this cluster's.
        b7machine({ name: 'md-0-b7', namespace: 'team-b' }),
      ],
    });
    expect(t.controlPlane.map((m) => m.name)).toEqual(['cp-0']);
    expect(t.controlPlane[0].beskar7?.host).toEqual({ namespace: 'hw', name: 'cp0' });
    expect(t.controlPlane[0].node).toBe('node-cp-0');
    expect(t.deployments.map((d) => [d.name, d.machines.map((m) => m.name)])).toEqual([
      ['workers', ['md-0', 'md-1']],
    ]);
    expect(t.deployments[0].replicas).toBe('1 of 2 ready');
    expect(t.deployments[0].template).toEqual({
      kind: 'Beskar7MachineTemplate',
      name: 'workers-v1',
      group: 'infrastructure.cluster.x-k8s.io',
    });
    expect(t.deployments[0].machines[0].beskar7).toBeUndefined();
    expect(t.sets.map((s) => [s.name, s.machines.map((m) => m.name)])).toEqual([
      ['alone', ['ms-0']],
    ]);
    expect(t.standalone.map((m) => m.name)).toEqual(['solo']);
    expect(t.standalone[0].beskar7?.name).toBe('solo-b7');
  });

  it('knows which control plane kinds it can read', () => {
    const g = 'controlplane.cluster.x-k8s.io';
    expect(readableControlPlane({ kind: 'KairosControlPlane', name: 'a', group: g })).toBe(
      'KairosControlPlane',
    );
    expect(readableControlPlane({ kind: 'KubeadmControlPlane', name: 'a', group: g })).toBe(
      'KubeadmControlPlane',
    );
    expect(readableControlPlane({ kind: 'K0sControlPlane', name: 'a', group: g })).toBeUndefined();
    expect(
      readableControlPlane({ kind: 'KairosControlPlane', name: 'a', group: 'example.com' }),
    ).toBeUndefined();
  });
});
