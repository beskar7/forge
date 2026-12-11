import type { Beskar7Machine, Beskar7MachineTemplate, KubeObject } from '../../core/k8s';
import {
  CLONED_FROM_GROUPKIND,
  CLONED_FROM_NAME,
  emptyTemplateForm,
  formFromTemplate,
  machinesFrom,
  nextName,
  templateObject,
  templateRow,
  templateSearch,
  templateUsers,
  validateTemplate,
} from './template-view';

const DIGEST = 'sha256:' + 'b'.repeat(64);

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

const v1beta2Ref = (name = 'workers-v1') => ({
  apiGroup: 'infrastructure.cluster.x-k8s.io',
  kind: 'Beskar7MachineTemplate',
  name,
});

describe('template view', () => {
  it('flattens a template for tables and searches it', () => {
    const r = templateRow(template());
    expect(r).toMatchObject({
      key: 'team-a/workers-v1',
      image: 'kairos.raw',
      digest: 'digest',
      pool: 'rack-a',
    });
    expect(r.selector).toContain('rack=b');
    expect(
      templateRow(
        template({}, { targetImageDigest: undefined, targetImageDigestURL: 'https://x/d' }),
      ).digest,
    ).toBe('url');
    expect(templateSearch(r, 'KAIROS')).toBe(true);
    expect(templateSearch(r, 'nope')).toBe(false);
  });

  it('finds machines cloned from the template by annotation and namespace', () => {
    const other = cloned('m3');
    other.metadata.annotations![CLONED_FROM_GROUPKIND] = 'OtherTemplate.example.com';
    const found = machinesFrom(template(), [
      cloned('m1'),
      cloned('m2', 'workers-v0'),
      cloned('m4', 'workers-v1', 'team-b'),
      other,
    ]);
    expect(found.map((m) => m.metadata.name)).toEqual(['m1']);
  });

  it('finds deployments and control planes that name it, in v1beta2 and v1beta1 form', () => {
    const kcp = (name: string, machineTemplate: object) =>
      ({
        apiVersion: 'controlplane.cluster.x-k8s.io/v1beta2',
        kind: 'KubeadmControlPlane',
        metadata: { name, namespace: 'team-a' },
        spec: { machineTemplate },
      }) as KubeObject;
    const users = templateUsers(
      template(),
      [
        deployment('md-b', v1beta2Ref()),
        deployment('md-a', {
          apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta1',
          kind: 'Beskar7MachineTemplate',
          name: 'workers-v1',
        }),
        deployment('md-other', v1beta2Ref('workers-v2')),
        deployment('md-ns', v1beta2Ref(), 'team-b'),
        deployment('md-group', { ...v1beta2Ref(), apiGroup: 'example.com' }),
      ],
      [
        kcp('cp-new', { spec: { infrastructureRef: v1beta2Ref() } }),
        kcp('cp-old', {
          infrastructureRef: {
            apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
            kind: 'Beskar7MachineTemplate',
            name: 'workers-v1',
          },
        }),
      ],
    );
    expect(users).toEqual([
      { kind: 'KubeadmControlPlane', name: 'cp-new' },
      { kind: 'KubeadmControlPlane', name: 'cp-old' },
      { kind: 'MachineDeployment', name: 'md-a' },
      { kind: 'MachineDeployment', name: 'md-b' },
    ]);
  });

  it('suggests the next version name for a clone', () => {
    expect(nextName('workers-v1')).toBe('workers-v2');
    expect(nextName('workers-v19')).toBe('workers-v20');
    expect(nextName('workers')).toBe('workers-v2');
  });

  it('validates the form like the CRD does', () => {
    const e = validateTemplate(emptyTemplateForm());
    expect(Object.keys(e).sort()).toEqual([
      'inspectionImageURL',
      'name',
      'namespace',
      'targetImageDigest',
      'targetImageURL',
    ]);
    const f = formFromTemplate(template());
    expect(validateTemplate(f)).toEqual({});
    expect(validateTemplate({ ...f, targetImageURL: 'ftp://x' }).targetImageURL).toBeDefined();
    expect(
      validateTemplate({ ...f, targetImageDigest: 'sha256:abc' }).targetImageDigest,
    ).toBeDefined();
    // Digest URL mode ignores the digest field and needs https.
    const url = { ...f, digestMode: 'url' as const, targetImageDigest: 'junk' };
    expect(
      validateTemplate({ ...url, targetImageDigestURL: 'http://x/d' }).targetImageDigestURL,
    ).toBeDefined();
    expect(validateTemplate({ ...url, targetImageDigestURL: 'https://x/d' })).toEqual({});
    expect(validateTemplate({ ...f, staticIP: '10.0.0.5' }).staticIP).toBeDefined();
    expect(validateTemplate({ ...f, staticIP: '192.0.2.10::192.0.2.1:24' })).toEqual({});
    expect(validateTemplate({ ...f, targetDisk: '/dev/sda b' }).targetDisk).toBeDefined();
    expect(validateTemplate({ ...f, minCPUCores: '0' }).minCPUCores).toBeDefined();
    expect(validateTemplate({ ...f, minMemoryGB: '1.5' }).minMemoryGB).toBeDefined();
    expect(validateTemplate({ ...f, poolRef: 'Bad_Pool' }).poolRef).toBeDefined();
    expect(validateTemplate({ ...f, hostLabels: 'nolabel' }).hostLabels).toBeDefined();
  });

  it('round-trips a template through the clone form, carrying what the form does not edit', () => {
    const t = template();
    const f = formFromTemplate(t);
    expect(f.name).toBe('workers-v2');
    expect(f.carried.metadata).toEqual({ labels: { tier: 'worker' } });
    const out = templateObject(f);
    expect(out.metadata).toEqual({ name: 'workers-v2', namespace: 'team-a' });
    expect(out.spec).toEqual(t.spec);
  });

  it('writes exactly one digest field and omits empty optional fields', () => {
    const f = {
      ...emptyTemplateForm('team-a'),
      name: 'x',
      targetImageURL: 'https://i/x.raw',
      inspectionImageURL: 'https://i/i.ipxe',
      digestMode: 'url' as const,
      targetImageDigest: DIGEST,
      targetImageDigestURL: 'https://i/x.sha256',
    };
    expect(templateObject(f).spec).toEqual({
      template: {
        spec: {
          targetImageURL: 'https://i/x.raw',
          inspectionImageURL: 'https://i/i.ipxe',
          targetImageDigestURL: 'https://i/x.sha256',
        },
      },
    });
  });
});
