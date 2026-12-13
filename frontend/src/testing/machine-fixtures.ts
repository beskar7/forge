import type { Beskar7Machine } from '../app/core/k8s';
import { MACHINE_FINALIZER } from '../app/features/machines/machine-view';

/** Builds a Beskar7Machine for tests. Values are synthetic. */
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
