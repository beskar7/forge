import { create } from '@bufbuild/protobuf';

import { type KubeEvent, type KubeObject, PRE_BOOT_HOOK_PREFIX } from '../../../core/k8s';
import {
  Capability_State,
  GetCapabilitiesResponseSchema,
  GetComponentConfigurationResponseSchema,
  GetComponentHealthResponseSchema,
  GetInfoResponseSchema,
} from '../../../gen/forge/v1alpha1/system_pb';
import { type Collected, LIMITS, OBJECT_KINDS, type ObjectKind, buildExport } from './export-file';

const INFRA = 'infrastructure.cluster.x-k8s.io';
const NOW = Date.parse('2026-03-01T12:00:00Z');
const T = '2026-03-01T10:00:00Z';

/** Values of the site: none of them may be in a file with placeholders. */
const SITE = [
  'metal-berlin',
  'bmc-ns',
  'node-a17',
  'rack-pool',
  'prod-eu',
  'md-west',
  'tmpl-gold',
  'zone-r12',
  'gold-class',
  'k8s-node-a17',
  'bmc-secret-a17',
  'net-secret-a17',
  'boot-data-a17',
  'hook-owner-x',
  'acme.corp/protect',
  'bmc-a17.corp.example',
  '10.20.30.40',
  '10.20.30.41',
  'fd12::a17',
  '0c:c4:7a:00:a1:77',
  'SN-A17-998877',
  'DISK-A17-5544',
  'wwn-0xa17',
  'enx0cc47a00a177',
  'images.corp.example',
  'customer-x',
  'jane',
  'Jane Doe',
  'jane@corp.example',
  'ops-team',
  'mgmt-berlin',
  'beskar7-ctl',
  'rel-berlin',
  'proxy.corp.example',
  '10.99.0.0',
  'cp-kcp-1',
  'rack-7',
];

const TEXT =
  'host metal-berlin/node-a17 at https://bmc-a17.corp.example/redfish/v1/Systems/SN-A17-998877 (10.20.30.40, ' +
  '0C-C4-7A-00-A1-77) for prod-eu, asked by Jane Doe <jane@corp.example> of ops-team';

const condition = {
  type: 'Ready',
  status: 'False',
  reason: 'Broken',
  message: TEXT,
  lastTransitionTime: T,
};

const meta = (name: string, namespace?: string) => ({
  name,
  namespace,
  uid: `UID-${name}`,
  resourceVersion: '1',
  generation: 3,
  creationTimestamp: T,
  finalizers: ['acme.corp/protect', `physicalhost.${INFRA}/finalizer`],
  labels: {
    'cluster.x-k8s.io/cluster-name': 'prod-eu',
    'cluster.x-k8s.io/deployment-name': 'md-west',
    'topology.kubernetes.io/zone': 'zone-r12',
    'corp.example/owner': 'customer-x',
  },
  annotations: {
    'cluster.x-k8s.io/paused': 'NOT-LISTED',
    [`${PRE_BOOT_HOOK_PREFIX}hook-owner-x`]: 'NOT-LISTED',
    'kubectl.kubernetes.io/last-applied-configuration': 'NOT-LISTED',
  },
  ownerReferences: [{ apiVersion: 'v1', kind: 'Cluster', name: 'prod-eu', uid: 'NOT-LISTED' }],
});

const machineSpec = {
  providerID: 'b7://metal-berlin/node-a17',
  poolRef: 'rack-pool',
  inspectionImageURL: 'https://images.corp.example/customer-x/inspect.iso',
  targetImageURL: 'https://u:hunter2@images.corp.example/customer-x/node.raw?sig=hunter2',
  targetDisk: '/dev/disk/by-id/wwn-0xa17',
  hostSelector: {
    matchLabels: { 'corp.example/rack': 'rack-7' },
    matchExpressions: [
      { key: 'topology.kubernetes.io/zone', operator: 'In', values: ['zone-r12'] },
    ],
  },
  hardwareRequirements: { minCPUCores: 4 },
};
const infraRef = { apiGroup: INFRA, kind: 'Beskar7MachineTemplate', name: 'tmpl-gold' };

/** Tests change what they get. */
const objects = () => structuredClone(site());

function site(): Record<ObjectKind, KubeObject[]> {
  const o = (
    kind: ObjectKind,
    name: string,
    rest: object,
    namespace: string | undefined = 'metal-berlin',
  ) =>
    [
      { apiVersion: `${INFRA}/v1beta2`, kind, metadata: meta(name, namespace), ...rest },
    ] as KubeObject[];
  return {
    PhysicalHost: o('PhysicalHost', 'node-a17', {
      spec: {
        redfishConnection: {
          address: 'https://bmc-a17.corp.example',
          credentialsSecretRef: 'bmc-secret-a17',
          insecureSkipVerify: true,
        },
        consumerRef: {
          kind: 'Beskar7Machine',
          name: 'prod-eu-1',
          namespace: 'metal-berlin',
          uid: 'NOT-LISTED',
        },
        consumerPool: 'rack-pool',
        networkDataSecretRef: 'net-secret-a17',
        inspection: { request: 'NOT-LISTED' },
        inspector: { console: ['ttyS0,115200'] },
      },
      status: {
        state: 'Error',
        errorMessage: TEXT,
        hardwareDetails: { manufacturer: 'Example', serialNumber: 'SN-A17-998877' },
        addresses: [{ type: 'InternalIP', address: '10.20.30.41' }],
        bootstrap: {
          url: 'NOT-LISTED',
          tokenHash: 'NOT-LISTED',
          bootNonceHash: 'NOT-LISTED',
          issuedAt: T,
        },
        inspection: { observedRequest: 'NOT-LISTED', message: TEXT },
        cleaning: { observedRequest: 'NOT-LISTED' },
        inspectionReport: {
          systemUUID: 'NOT-LISTED',
          serialNumber: 'SN-A17-998877',
          bootMACAddress: '0c:c4:7a:00:a1:77',
          disks: [{ name: '/dev/sda', serialNumber: 'DISK-A17-5544', sizeGB: 480 }],
          nics: [
            {
              name: 'enx0cc47a00a177',
              macAddress: '0C:C4:7A:00:A1:77',
              ipAddresses: ['fd12::a17'],
            },
          ],
          pciDevices: Array.from({ length: 50 }, (_, i) => ({
            address: `0000:${i}:00.0`,
            vendorID: '10de',
          })),
        },
        conditions: [condition],
      },
    }),
    PhysicalHostPool: [
      {
        apiVersion: `${INFRA}/v1beta2`,
        kind: 'PhysicalHostPool',
        metadata: { ...meta('rack-pool'), namespace: undefined },
        spec: { hostNamespaces: ['bmc-ns'] },
        status: { members: 1, conditions: [condition] },
      } as unknown as KubeObject,
    ],
    Beskar7Machine: o('Beskar7Machine', 'prod-eu-1', {
      spec: machineSpec,
      status: { conditions: [condition] },
    }),
    Beskar7MachineTemplate: o('Beskar7MachineTemplate', 'tmpl-gold', {
      spec: { template: { spec: machineSpec } },
    }),
    Beskar7Cluster: o('Beskar7Cluster', 'prod-eu', {
      spec: { controlPlaneEndpoint: { host: '10.20.30.40', port: 6443 } },
      status: { failureDomains: { 'zone-r12': { controlPlane: true } }, conditions: [condition] },
    }),
    Cluster: o('Cluster', 'prod-eu', {
      spec: {
        controlPlaneRef: { kind: 'KubeadmControlPlane', name: 'cp-kcp-1' },
        topology: {
          classRef: { name: 'gold-class' },
          version: 'v1.34.1',
          variables: [{ name: 'x', value: 'NOT-LISTED' }],
        },
      },
      status: { failureMessage: TEXT, conditions: [condition] },
    }),
    Machine: o('Machine', 'prod-eu-1', {
      spec: {
        clusterName: 'prod-eu',
        providerID: 'b7://metal-berlin/node-a17',
        failureDomain: 'zone-r12',
        bootstrap: { dataSecretName: 'boot-data-a17' },
        infrastructureRef: infraRef,
      },
      status: {
        nodeRef: { name: 'k8s-node-a17' },
        nodeInfo: { machineID: 'NOT-LISTED', bootID: 'NOT-LISTED' },
        conditions: [condition],
      },
    }),
    MachineDeployment: o('MachineDeployment', 'md-west', {
      spec: {
        clusterName: 'prod-eu',
        replicas: 1,
        template: { spec: { infrastructureRef: infraRef } },
      },
      status: { conditions: [condition] },
    }),
  };
}

const event = (message: string, name = 'node-a17', time = T): KubeEvent =>
  ({
    kind: 'Event',
    metadata: { name: 'NOT-LISTED', namespace: 'metal-berlin' },
    type: 'Warning',
    reason: 'Failed',
    message,
    count: 2,
    lastTimestamp: time,
    source: { component: 'physicalhost-controller', host: 'NOT-LISTED' },
    involvedObject: {
      apiVersion: `${INFRA}/v1beta2`,
      kind: 'PhysicalHost',
      namespace: 'metal-berlin',
      name,
      uid: 'NOT-LISTED',
    },
  }) as unknown as KubeEvent;

function collected(over: Partial<Collected> = {}, all = objects()): Collected {
  return {
    namespace: '',
    readAt: NOW,
    objects: Object.fromEntries(
      OBJECT_KINDS.map((k) => [k, { value: all[k] }]),
    ) as Collected['objects'],
    events: { value: [event(TEXT)] },
    info: {
      value: create(GetInfoResponseSchema, {
        gatewayVersion: 'v0.3.0',
        clusters: [{ name: 'mgmt-berlin', displayName: 'mgmt-berlin' }],
      }),
    },
    capabilities: {
      value: create(GetCapabilitiesResponseSchema, {
        kubernetesVersion: 'v1.35.0',
        components: [
          {
            name: 'beskar7-controller-manager',
            version: 'v0.17.0',
            source: 'Deployment bmc-ns/beskar7-ctl',
          },
        ],
        capabilities: [
          { id: 'hosts', state: Capability_State.AVAILABLE, reason: 'NOT-LISTED jane' },
        ],
      }),
    },
    health: {
      value: create(GetComponentHealthResponseSchema, {
        namespaces: [
          {
            namespace: 'bmc-ns',
            error: 'NOT-LISTED jane may not',
            components: [
              {
                deployment: 'beskar7-ctl',
                message: TEXT,
                pods: [{ name: 'beskar7-ctl-5d9f-x2x', phase: 'Running' }],
              },
            ],
          },
        ],
      }).namespaces,
    },
    managers: {
      value: create(GetComponentConfigurationResponseSchema, {
        namespace: 'bmc-ns',
        managers: [
          {
            deployment: 'beskar7-ctl',
            helmRelease: 'rel-berlin',
            flags: [
              { name: 'bmc-proxy', value: 'http://u:hunter2@proxy.corp.example:3128' },
              { name: 'trusted-proxies', value: '10.99.0.0/16,::1/128' },
              { name: 'watch-namespaces', value: 'metal-berlin,bmc-ns' },
              { name: 'cleaning-timeout', value: '2h' },
              { name: 'a-new-flag', value: 'NOT-LISTED' },
            ],
          },
        ],
      }),
    },
    user: {
      username: 'oidc:jane',
      displayName: 'Jane Doe',
      email: 'jane@corp.example',
      groups: ['oidc:ops-team', 'system:authenticated'],
    },
    ...over,
  };
}

/** Calls f for every object and list entry below v. */
function visit(v: unknown, f: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(v)) {
    v.forEach((x) => visit(x, f));
  } else if (v && typeof v === 'object') {
    Object.values(v).forEach((x) => visit(x, f));
    f(v as Record<string, unknown>);
  }
}

const parse = (d: Collected, placeholders = true, limits = LIMITS) => {
  const file = buildExport(d, { placeholders }, limits);
  return { file, doc: JSON.parse(file.text) };
};

describe('buildExport', () => {
  it('replaces every name and address of the site', () => {
    const { file } = parse(collected());
    for (const s of SITE) {
      const word = new RegExp(
        `(?<![A-Za-z0-9_-])${s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![A-Za-z0-9_-])`,
        'i',
      );
      expect(word.exec(file.text)?.[0], s).toBeUndefined();
    }
    expect(file.text).toContain('b7://<namespace-');
    expect(file.text).toContain('10de');
  });

  it('has one object and what belongs to it, and still replaces the names of the others', () => {
    const d = collected();
    const other = (kind: ObjectKind, name: string) => {
      const o = structuredClone(d.objects[kind].value[0]);
      o.metadata.name = name;
      d.objects[kind].value.push(o);
      return o;
    };
    (other('PhysicalHost', 'node-b99') as { spec: object }).spec = {};
    other('Machine', 'prod-eu-2');
    other('Cluster', 'test-us');
    const host = d.objects.PhysicalHost.value[0] as KubeObject & {
      spec: { consumerRef: { apiVersion?: string } };
    };
    host.spec.consumerRef.apiVersion = `${INFRA}/v1beta2`;
    condition.message = `${TEXT}; Machine prod-eu-2 on node-b99 is not ready`;
    d.objects.Cluster.value[0] = objects().Cluster[0];
    condition.message = TEXT;
    d.events.value.push(event('node-b99 failed', 'node-b99'));
    d.namespace = 'metal-berlin';
    d.root = { kind: 'PhysicalHost', namespace: 'metal-berlin', name: 'node-a17' };

    const { file, doc } = parse(d);
    expect(file.text).not.toMatch(/node-b99|prod-eu-2|test-us|node-a17/);
    expect(file.text).toMatch(/Machine <machine-\d+> on <host-\d+> is not ready/);
    expect(doc.scope).toMatchObject({ kind: 'PhysicalHost', name: '<host-1>' });
    expect(doc.objects.PhysicalHost).toHaveLength(1);
    expect(doc.objects.PhysicalHostPool).toHaveLength(1);
    expect(doc.objects.Beskar7Machine).toHaveLength(1);
    expect(doc.events).toHaveLength(1);
    expect(doc.leftOut).toMatchObject({ eventsOfOtherKinds: 0, eventsOfOtherObjects: 1 });
    const problems = doc.problems as { kind: string; name: string }[];
    expect(problems.some((p) => p.kind === 'PhysicalHost')).toBe(true);
    for (const p of problems) {
      expect(p.name).toBe(doc.objects[p.kind][0].name);
    }

    const real = parse(d, false).doc;
    expect(real.objects.PhysicalHost[0].name).toBe('node-a17');
  });

  it('says which part of the other namespace is missing', () => {
    const d = collected();
    d.root = { kind: 'PhysicalHost', namespace: 'metal-berlin', name: 'gone' };
    d.objects.Machine.missingElsewhere = 'not permitted';
    const { file, doc } = parse(d);
    const unknown = 'perhaps incomplete, because PhysicalHost was not found or not read';
    expect(doc.leftOut.missing).toEqual({
      PhysicalHost: 'not found',
      PhysicalHostPool: unknown,
      Beskar7Machine: unknown,
      Beskar7MachineTemplate: unknown,
      Beskar7Cluster: unknown,
      Cluster: unknown,
      Machine: unknown,
      MachineDeployment: unknown,
      'Machine in the other namespace': 'not permitted',
    });
    expect(file.notes).toContain('PhysicalHost: not found');
    expect(file.text).not.toContain('gone');
  });

  it('says what is gone in its own namespace although the other one is refused', () => {
    const d = collected();
    const m = d.objects.Beskar7Machine.value[0] as KubeObject & { spec: { providerID: string } };
    m.spec.providerID = 'b7://hardware/h1';
    d.root = { kind: 'Beskar7Machine', namespace: 'metal-berlin', name: 'prod-eu-1' };
    d.objects.Cluster.value = [];
    d.objects.PhysicalHost.value = [];
    for (const k of OBJECT_KINDS) {
      d.objects[k].missingElsewhere = k === 'PhysicalHostPool' ? undefined : 'not permitted';
    }
    const { missing } = parse(d).doc.leftOut;
    expect(missing).toMatchObject({
      Cluster: 'not found',
      'Cluster in the other namespace': 'not permitted',
      Beskar7Cluster: 'perhaps incomplete, because Cluster was not found or not read',
      'PhysicalHost in the other namespace': 'not permitted',
    });
    expect(missing.PhysicalHost).toBeUndefined();

    d.objects.Cluster.missing = 'timed out';
    expect(parse(d).doc.leftOut.missing).toMatchObject({
      Cluster: 'timed out',
      Beskar7Cluster: 'perhaps incomplete, because Cluster was not found or not read',
    });
  });

  it('leaves out what is not listed, with and without placeholders', () => {
    for (const placeholders of [true, false]) {
      const d = collected();
      // A field nobody has decided on, at every place where there can be one.
      visit([Object.values(d.objects), d.events.value], (o) => {
        if ('corp.example/rack' in o) {
          return; // A selector: every key in it is a value of the site.
        }
        o['newField'] = 'NOT-LISTED';
        o['newObject'] = { a: ['NOT-LISTED'] };
      });
      const { file, doc } = parse(d, placeholders);
      expect(file.text).not.toContain('NOT-LISTED');
      expect(file.text).not.toContain('UID-');
      expect(doc.leftOut.fields.PhysicalHost).toContain('status.bootstrap.tokenHash');
      expect(doc.leftOut.fields.PhysicalHost).toContain('spec.newField');
    }
  });

  it('does not write an unexpected type of a listed field', () => {
    const d = collected();
    (d.objects.PhysicalHost.value[0] as unknown as { status: object }).status = {
      state: { secret: 'NOT-LISTED' },
      hardwareDetails: { manufacturer: ['NOT-LISTED'] },
      conditions: [{ type: 'Ready', status: 'False', message: { a: 'NOT-LISTED' } }],
    };
    expect(parse(d).file.text).not.toContain('NOT-LISTED');
  });

  it('removes known secrets from every text, with and without placeholders', () => {
    const secrets = [
      'https://admin:hunter2@bmc.test/x',
      'https://bmc.test/x?token=hunter2',
      'https://bmc.test/x#hunter2',
      'Authorization: Bearer hunter2',
      'Authorization: Basic aHVudGVyMg==',
    ];
    for (const secret of secrets) {
      for (const placeholders of [true, false]) {
        const d = collected();
        visit([Object.values(d.objects), d.events.value], (o) => {
          for (const [k, v] of Object.entries(o)) {
            // Names cannot contain these; Kubernetes refuses them.
            if (typeof v === 'string' && !['kind', 'apiVersion', 'name', 'namespace'].includes(k)) {
              o[k] = secret;
            }
          }
        });
        const { file } = parse(d, placeholders);
        expect(file.text).not.toMatch(/hunter2|aHVudGVyMg/);
      }
    }
    expect(parse(collected(), false).file.text).not.toContain('hunter2');
  });

  it('keeps everything readable without placeholders', () => {
    const { doc } = parse(collected(), false);
    const host = doc.objects.PhysicalHost[0];
    expect(host.name).toBe('node-a17');
    expect(host.metadata.finalizers).toContain('acme.corp/protect');
    expect(host.lastRequestObserved).toEqual({ inspection: true });
    expect(host.metadata.labels.others).toBe(1);
    expect(doc.objects.Beskar7Machine[0].spec.targetImageURL).toBe(
      'https://[redacted]@images.corp.example/customer-x/node.raw?[redacted]',
    );
    expect(doc.placeholders).toMatch(/^Not used/);
  });

  it('uses one placeholder for a value and names it if texts use another', () => {
    const { doc } = parse(collected());
    const host = doc.objects.PhysicalHost[0];
    const machine = doc.objects.Machine[0];
    expect(machine.spec.providerID).toBe(`b7://${host.namespace}/${host.name}`);
    expect(doc.objects.Beskar7Machine[0].name).toBe(machine.name);
    expect(doc.problems.some((p: { name: string }) => p.name === host.name)).toBe(true);
    expect(doc.events[0].involvedObject.name).toBe(host.name);
    expect(host.nameInTexts).toBeUndefined();
    const all = objects();
    all.Cluster[0].metadata.name = 'node-a17';
    const shared = parse(collected({}, all)).doc;
    expect(shared.objects.PhysicalHost[0].nameInTexts).toBe('<name-1>');
    expect(shared.events[0].message).toContain('/<name-1> at');
  });

  it('shows manager flags without the names in them', () => {
    const flags = parse(collected()).doc.managers[0].flags.map((f: { value: string }) => f.value);
    expect(flags[0]).toMatch(/^http:\/\/\[redacted\]@<address-\d+>:3128$/);
    expect(flags[1]).toMatch(/^<ip-\d+>\/16,::1\/128$/);
    expect(flags.slice(3)).toEqual(['2h', '(set)']);
  });

  it('says what could not be read', () => {
    const d = collected();
    d.objects.Machine = { value: [], missing: 'not permitted' };
    d.health = { value: [], missing: 'timed out' };
    const { file, doc } = parse(d);
    expect(doc.leftOut.missing).toEqual({
      Machine: 'not permitted',
      'Component health': 'timed out',
    });
    expect(file.notes).toContain('Machine: not permitted');
  });

  it('for one namespace, has only the pools of its hosts', () => {
    const all = objects();
    all.PhysicalHostPool.push({
      ...all.PhysicalHostPool[0],
      metadata: { ...all.PhysicalHostPool[0].metadata, name: 'other-pool' },
    });
    expect(parse(collected({}, all)).doc.objects.PhysicalHostPool).toHaveLength(2);
    expect(
      parse(collected({ namespace: 'metal-berlin' }, all)).doc.objects.PhysicalHostPool,
    ).toHaveLength(1);
  });

  it('leaves out events about other kinds and counts them', () => {
    const d = collected();
    d.events.value.push({
      ...event('NOT-LISTED'),
      involvedObject: { apiVersion: 'v1', kind: 'Pod', name: 'x' },
    } as KubeEvent);
    const { file, doc } = parse(d);
    expect(file.text).not.toContain('NOT-LISTED');
    expect(doc.leftOut.eventsOfOtherKinds).toBe(1);
  });

  it('names no namespace in a source when nothing else says it is one', () => {
    const d = collected();
    d.health = { value: [], missing: 'not permitted' };
    d.managers = { value: null, missing: 'not permitted' };
    d.capabilities.value!.components[0].source = 'Deployment only-here/x-ctl';
    const { file, doc } = parse(d);
    expect(doc.versions.components[0].source).toBe('Deployment');
    expect(file.text).not.toContain('only-here');
  });

  it('knows the names of everything that was read, also what stays out', () => {
    const all = objects();
    all.PhysicalHostPool.push({
      apiVersion: `${INFRA}/v1beta2`,
      kind: 'PhysicalHostPool',
      metadata: { name: 'other-pool' },
      spec: { hostNamespaces: ['secret-ns'] },
    } as unknown as KubeObject);
    const d = collected({ namespace: 'metal-berlin' }, all);
    d.events.value = [
      event('pool other-pool in secret-ns, Pod acme-pod-1 on S3.corp.example'),
      event('Get "https://s3.corp.example/x": refused'),
      {
        ...event('x'),
        involvedObject: { apiVersion: 'v1', kind: 'Pod', name: 'acme-pod-1' },
      } as KubeEvent,
    ];
    const text = parse(d).file.text;
    for (const s of ['other-pool', 'secret-ns', 'acme-pod-1', 'corp.example']) {
      expect(text.toLowerCase()).not.toContain(s);
    }
  });

  it('keeps only the finalizers it knows exactly', () => {
    const all = objects();
    all.PhysicalHost[0].metadata.finalizers = [
      `physicalhost.${INFRA}`,
      `${INFRA}/customer-y`,
      'acme.cluster.x-k8s.io/customer-y',
    ];
    const host = parse(collected({}, all)).doc.objects.PhysicalHost[0];
    expect(host.metadata.finalizers[0]).toBe(`physicalhost.${INFRA}`);
    expect(JSON.stringify(host.metadata.finalizers)).not.toContain('customer-y');
  });

  it('counts labels named like something of JavaScript', () => {
    const all = objects();
    all.PhysicalHost[0].metadata.labels = { constructor: 'NOT-LISTED' };
    const host = parse(collected({}, all)).doc.objects.PhysicalHost[0];
    expect(host.metadata.labels).toEqual({ known: [], others: 1 });
  });

  it('removes the whole query of a URL field', () => {
    const all = objects();
    (all.PhysicalHost[0] as unknown as { spec: { inspection: object } }).spec.inspection = {
      imageURL: `https://img.test/i?sig=a'hunter2 "hunter2`,
    };
    expect(parse(collected({}, all)).file.text).not.toContain('hunter2');
  });

  it('shortens long texts and problems, and says so', () => {
    const d = collected();
    d.events.value = [event('long '.repeat(5000))];
    const { doc } = parse(d, true, { ...LIMITS, problems: 1 });
    expect(doc.events[0].message).toMatch(/… \(shortened\)$/);
    expect(doc.problems).toHaveLength(1);
    expect(doc.leftOut.cut.Problem).toBeGreaterThan(0);
  });

  it('is not slowed down by hostile texts', () => {
    const n = 32_000;
    const texts = [
      'x:' + '\\/\\/' + '\\'.repeat(n) + 'x',
      '\\n'.repeat(n / 2),
      '00-'.repeat(n / 3),
      'a.-'.repeat(n / 3),
      '%3a'.repeat(n / 3),
      'https://h/' + '%3a'.repeat(n / 3),
      '&a='.repeat(n / 3),
      'a'.repeat(n) + ' ://',
      '_'.repeat(n),
      'https://h/' + '.'.repeat(n),
      ':'.repeat(n) + 'z',
      'a://'.repeat(n / 4),
      'a@'.repeat(n / 2),
      '1.'.repeat(n / 2),
      'a-'.repeat(n / 2),
      '00:'.repeat(n / 3),
      '\\'.repeat(n),
      'https://h?' + '\\'.repeat(n),
      '://a?'.repeat(n / 5),
      ' '.repeat(n),
      'bearer '.repeat(n / 7),
      '"'.repeat(n),
      'https://a:' + '1'.repeat(n),
      '/dev/disk/by-'.repeat(n / 13),
      'authorization'.repeat(n / 13),
      'invalid port "'.repeat(n / 14),
      '&a'.repeat(n / 2),
      'f'.repeat(n),
      ',a'.repeat(n / 2) + '://',
      'https://' + ',a'.repeat(n / 2),
    ];
    for (const text of texts) {
      const d = collected();
      d.events.value = Array.from({ length: 5 }, () => event(text));
      const start = performance.now();
      parse(d);
      expect(performance.now() - start, text.slice(0, 20)).toBeLessThan(1000);
    }
  }, 30_000);

  describe('limits', () => {
    const many = (healthy: number) => {
      const all = objects();
      const broken = all.PhysicalHost[0];
      const spare = Array.from({ length: healthy }, (_, i) => {
        const h = structuredClone(broken) as KubeObject & { status: Record<string, unknown> };
        h.metadata = {
          name: `spare-${i}`,
          namespace: 'metal-berlin',
          creationTimestamp: T,
        } as KubeObject['metadata'];
        h.status = {
          state: 'Available',
          ready: true,
          inspectionReport: h.status['inspectionReport'],
        };
        return h;
      });
      all.PhysicalHost = [...spare, broken];
      const d = collected({}, all);
      d.events.value = [
        ...Array.from({ length: 20 }, (_, i) =>
          event('about a spare one', 'spare-0', `2026-03-01T11:00:${10 + i}Z`),
        ),
        event(TEXT),
      ];
      return d;
    };

    it('keeps objects and events with problems first', () => {
      const { file, doc } = parse(many(9), false, {
        objects: 3,
        events: 2,
        problems: 500,
        bytes: 1e9,
      });
      expect(doc.objects.PhysicalHost).toHaveLength(3);
      expect(doc.objects.PhysicalHost[0].name).toBe('node-a17');
      expect(
        doc.events.map((e: { involvedObject: { name: string } }) => e.involvedObject.name),
      ).toEqual(['node-a17', 'spare-0']);
      expect(doc.leftOut.cut).toEqual({ PhysicalHost: 7, Event: 19 });
      expect(file.notes).toContain('PhysicalHost: 7 left out because of the limits');
    });

    it('cuts to the size in order, and stays valid', () => {
      const full = parse(many(9)).file.bytes;
      const a = parse(many(9), true, { ...LIMITS, bytes: full - 100 });
      expect(a.file.bytes).toBeLessThanOrEqual(full - 100);
      const report = (name: number) => a.doc.objects.PhysicalHost[name].status.inspectionReport;
      expect(report(0).pciDevices).toHaveLength(50);
      expect(report(1).pciDevices).toBe('left out: 50 devices');
      expect(a.doc.events).toHaveLength(21);

      const b = parse(many(9), true, { ...LIMITS, bytes: 20_000 });
      expect(b.file.bytes).toBeLessThanOrEqual(20_000);
      expect(b.doc.leftOut.cut.Event).toBe(21);
      expect(b.doc.problems.length).toBeGreaterThan(0);
    });
  });
});
