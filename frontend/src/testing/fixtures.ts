import type { PhysicalHost } from '../app/core/k8s';

/** Builds a PhysicalHost for tests. Values are synthetic. */
export function physicalHost(
  name: string,
  overrides: Partial<PhysicalHost> = {},
  namespace = 'lab',
): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta1',
    kind: 'PhysicalHost',
    metadata: {
      name,
      namespace,
      uid: `uid-${namespace}-${name}`,
      resourceVersion: '1',
      creationTimestamp: '2026-01-01T00:00:00Z',
    },
    spec: {
      redfishConnection: {
        address: 'https://bmc.example.invalid',
        credentialsSecretRef: `${name}-bmc`,
      },
    },
    status: { state: 'Available', ready: true },
    ...overrides,
  };
}

export function inspectedHost(
  name: string,
  state = 'Available',
  cores = 8,
  memory = ['16GB', '16GB'],
  disks = [480],
): PhysicalHost {
  return physicalHost(name, {
    status: {
      state,
      ready: true,
      inspectionReport: {
        manufacturer: 'Example',
        model: 'X1',
        cpus: [{ id: 'CPU0', cores }],
        memory: memory.map((capacity, i) => ({ id: `DIMM${i}`, capacity })),
        disks: disks.map((sizeGB, i) => ({ name: `sd${String.fromCharCode(97 + i)}`, sizeGB })),
      },
    },
  });
}
