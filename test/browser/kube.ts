import { stack } from './stack.js';

/** Kubernetes objects as the tests use them. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Obj = any;

const B7 = '/apis/infrastructure.cluster.x-k8s.io/v1beta2';
const CAPI = '/apis/cluster.x-k8s.io/v1beta2';

export const hosts = (ns: string) => `${B7}/namespaces/${ns}/physicalhosts`;
export const templates = (ns: string) => `${B7}/namespaces/${ns}/beskar7machinetemplates`;
export const pools = `${B7}/physicalhostpools`;
export const deployments = (ns: string) => `${CAPI}/namespaces/${ns}/machinedeployments`;
export const events = (ns: string) => `/api/v1/namespaces/${ns}/events`;
export const secrets = (ns: string) => `/api/v1/namespaces/${ns}/secrets`;

async function call(method: string, path: string, body?: unknown, type = 'application/json') {
  const res = await fetch(stack.api + path, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': type },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw Object.assign(new Error(`${method} ${path}: ${res.status} ${text}`), {
      status: res.status,
    });
  }
  return JSON.parse(text) as Obj;
}

/** Reads and changes objects with admin rights, as a controller or another user would. */
export const kube = {
  get: (collection: string, name: string) => call('GET', `${collection}/${name}`),
  create: (collection: string, obj: Obj) => call('POST', collection, obj),
  patch: (collection: string, name: string, patch: Obj) =>
    call('PATCH', `${collection}/${name}`, patch, 'application/merge-patch+json'),
  patchStatus: (collection: string, name: string, status: Obj) =>
    call('PATCH', `${collection}/${name}/status`, { status }, 'application/merge-patch+json'),
  delete: (collection: string, name: string) => call('DELETE', `${collection}/${name}`),
  async exists(collection: string, name: string): Promise<boolean> {
    try {
      await call('GET', `${collection}/${name}`);
      return true;
    } catch (e) {
      if ((e as { status?: number }).status === 404) {
        return false;
      }
      throw e;
    }
  },
};

export function host(name: string, state = 'Available'): { obj: Obj; status: Obj } {
  return {
    obj: {
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHost',
      metadata: { name, labels: { rack: 'r1' } },
      spec: {
        redfishConnection: {
          address: `https://${name}.bmc.example.test`,
          credentialsSecretRef: `${name}-bmc`,
        },
      },
    },
    status: { state, ready: true, observedPowerState: 'Off' },
  };
}
