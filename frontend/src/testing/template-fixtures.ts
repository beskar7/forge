import type { Beskar7Machine, Beskar7MachineTemplate, KubeObject } from '../app/core/k8s';
import { CLONED_FROM_GROUPKIND, CLONED_FROM_NAME } from '../app/features/templates/template-view';

/** Builders for template tests. Values are synthetic. */
export const DIGEST = 'sha256:' + 'b'.repeat(64);

export function template(
  over: Partial<Beskar7MachineTemplate['metadata']> = {},
  spec: Partial<NonNullable<Beskar7MachineTemplate['spec']>['template']['spec']> = {},
): Beskar7MachineTemplate {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'Beskar7MachineTemplate',
    metadata: {
      name: 'workers-v1',
      namespace: 'team-a',
      uid: 'uid-t1',
      resourceVersion: '5',
      ...over,
    },
    spec: {
      template: {
        metadata: { labels: { tier: 'worker' } },
        spec: {
          targetImageURL: 'https://images.example/kairos.raw',
          targetImageDigest: DIGEST,
          inspectionImageURL: 'https://images.example/inspect.ipxe',
          poolRef: 'rack-a',
          hostSelector: {
            matchLabels: { rack: 'b' },
            matchExpressions: [{ key: 'gpu', operator: 'DoesNotExist' }],
          },
          hardwareRequirements: { minCPUCores: 8, minMemoryGB: 32, matchAt: 'Claim' },
          ...spec,
        },
      },
    },
  };
}

export function cloned(name: string, from = 'workers-v1', ns = 'team-a'): Beskar7Machine {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'Beskar7Machine',
    metadata: {
      name,
      namespace: ns,
      uid: `uid-${name}`,
      resourceVersion: '1',
      annotations: {
        [CLONED_FROM_NAME]: from,
        [CLONED_FROM_GROUPKIND]: 'Beskar7MachineTemplate.infrastructure.cluster.x-k8s.io',
      },
    },
    status: { phase: 'Provisioned' },
  };
}

export function deployment(name: string, ref: object, ns = 'team-a'): KubeObject {
  return {
    apiVersion: 'cluster.x-k8s.io/v1beta2',
    kind: 'MachineDeployment',
    metadata: { name, namespace: ns, uid: `uid-${name}` },
    spec: { template: { spec: { infrastructureRef: ref } } },
  } as KubeObject;
}
