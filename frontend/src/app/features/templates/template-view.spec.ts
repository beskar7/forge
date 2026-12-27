import type { KubeObject } from '../../core/k8s';
import {
  CLONED_FROM_GROUPKIND,
  type PciRow,
  emptyPciRow,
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
import { cloned, deployment, DIGEST, template } from '../../../testing/template-fixtures';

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
    const ms = (name: string, owned: boolean) =>
      ({
        ...deployment(name, v1beta2Ref()),
        kind: 'MachineSet',
        metadata: {
          name,
          namespace: 'team-a',
          ownerReferences: owned
            ? [
                {
                  apiVersion: 'cluster.x-k8s.io/v1beta2',
                  kind: 'MachineDeployment',
                  name: 'md-b',
                  uid: 'u',
                },
              ]
            : [],
        },
      }) as KubeObject;
    const cc = (name: string, spec: object) =>
      ({
        apiVersion: 'cluster.x-k8s.io/v1beta2',
        kind: 'ClusterClass',
        metadata: { name, namespace: 'team-a' },
        spec,
      }) as KubeObject;
    const tref = {
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'Beskar7MachineTemplate',
      name: 'workers-v1',
    };
    const users = templateUsers(template(), {
      machineSets: [ms('ms-alone', false), ms('ms-of-md', true)],
      clusterClasses: [
        cc('cc-cp', { controlPlane: { machineInfrastructure: { templateRef: tref } } }),
        cc('cc-workers', {
          workers: { machineDeployments: [{ infrastructure: { templateRef: tref } }] },
        }),
        cc('cc-old', {
          workers: { machineDeployments: [{ template: { infrastructure: { ref: tref } } }] },
        }),
        cc('cc-other', {
          controlPlane: { machineInfrastructure: { templateRef: { ...tref, name: 'x' } } },
        }),
      ],
      deployments: [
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
      controlPlanes: [
        kcp('cp-new', { spec: { infrastructureRef: v1beta2Ref() } }),
        kcp('cp-old', {
          infrastructureRef: {
            apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
            kind: 'Beskar7MachineTemplate',
            name: 'workers-v1',
          },
        }),
      ],
      // KairosControlPlane (v1beta2) uses the apiVersion form at this path.
      kairosControlPlanes: [
        kcp('kairos-cp', {
          infrastructureRef: {
            apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
            kind: 'Beskar7MachineTemplate',
            name: 'workers-v1',
          },
        }),
      ],
    });
    expect(users).toEqual([
      { kind: 'ClusterClass', name: 'cc-cp' },
      { kind: 'ClusterClass', name: 'cc-old' },
      { kind: 'ClusterClass', name: 'cc-workers' },
      { kind: 'KairosControlPlane', name: 'kairos-cp' },
      { kind: 'KubeadmControlPlane', name: 'cp-new' },
      { kind: 'KubeadmControlPlane', name: 'cp-old' },
      { kind: 'MachineDeployment', name: 'md-a' },
      { kind: 'MachineDeployment', name: 'md-b' },
      { kind: 'MachineSet', name: 'ms-alone' },
    ]);
  });

  it('suggests the next version name for a clone', () => {
    expect(nextName('workers-v1')).toBe('workers-v2');
    expect(nextName('workers-v19')).toBe('workers-v20');
    expect(nextName('workers')).toBe('workers-v2');
    // Long names are trimmed to stay valid and distinct from the original.
    const long = 'a'.repeat(250) + '-b';
    expect(nextName(long)).toBe('a'.repeat(250) + '-v2');
    expect(nextName('a'.repeat(253))).toBe('a'.repeat(250) + '-v2');
    expect(nextName('a'.repeat(249) + '.x-v9')).toMatch(/^a+\.x-v10$|^a+-v10$/);
    expect(nextName('a'.repeat(249) + '.x-v9').length).toBeLessThanOrEqual(253);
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
    expect(validateTemplate({ ...f, targetDisk: '/dev/disk/by-uuid/1' }).targetDisk).toBeDefined();
    expect(
      validateTemplate({ ...f, targetDisk: '/dev/disk/by-id/wwn-1' }).targetDisk,
    ).toBeUndefined();
    expect(validateTemplate({ ...f, minCPUCores: '0' }).minCPUCores).toBeDefined();
    expect(validateTemplate({ ...f, minMemoryGB: '1.5' }).minMemoryGB).toBeDefined();
    expect(validateTemplate({ ...f, minMemoryGB: '0x10' }).minMemoryGB).toBeDefined();
    expect(validateTemplate({ ...f, minDiskGB: '1e3' }).minDiskGB).toBeDefined();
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

  it('keeps spec fields the form does not know, but not a provider ID', () => {
    const t = template({}, { later: { a: 1 } } as object);
    expect(formFromTemplate(t).carried.spec).toEqual({ later: { a: 1 } });
    expect(templateObject(formFromTemplate(t)).spec).toEqual(t.spec);
    const bound = template({}, { providerID: 'b7://ns/h' });
    expect(templateObject(formFromTemplate(bound)).spec!.template.spec).not.toHaveProperty(
      'providerID',
    );
  });

  it('keeps hardware requirements the form does not know', () => {
    const t = template({}, { hardwareRequirements: { minCPUCores: 4, later: 1 } } as object);
    const f = formFromTemplate(t);
    expect(f.carried.hardware).toEqual({ later: 1 });
    expect(templateObject(f).spec).toEqual(t.spec);
  });

  it('round-trips required PCI devices, with fields the form does not know', () => {
    // Dropped, a machine that needs a GPU would take a host without one.
    const pciDevices = [
      { vendorID: '10de', classCode: '0302', minCount: 2 },
      { deviceID: '101d', minCount: 1, later: 'x' },
    ];
    const t = template({}, { hardwareRequirements: { pciDevices } });
    const f = formFromTemplate(t);
    expect(f.carried.hardware).toBeUndefined();
    expect(f.pciDevices[1].carried).toEqual({ later: 'x' });
    expect(validateTemplate(f)).toEqual({});
    expect(templateObject(f).spec).toEqual(t.spec);
    const without = templateObject({ ...f, pciDevices: [] });
    expect(without.spec!.template.spec).not.toHaveProperty('hardwareRequirements');
  });

  it('takes PCI IDs as lspci or sysfs print them, and says what is wrong with others', () => {
    const row = (r: Partial<PciRow>) => ({
      ...formFromTemplate(template()),
      pciDevices: [{ ...emptyPciRow(), ...r }],
    });
    const errors = (r: Partial<PciRow>) => validateTemplate(row(r)).pciDevices?.[0];
    const typed = row({ vendorID: ' 0x10DE ', classCode: '0x030200', minCount: ' 2 ' });
    expect(validateTemplate(typed)).toEqual({});
    expect(templateObject(typed).spec!.template.spec.hardwareRequirements!.pciDevices).toEqual([
      { vendorID: '10de', classCode: '030200', minCount: 2 },
    ]);
    expect(errors({})?.vendorID).toContain('remove this entry');
    expect(errors({ vendorID: '10d' })?.vendorID).toBeDefined();
    expect(errors({ deviceID: '10de:2331' })?.deviceID).toBeDefined();
    // Unfinished, not empty: left out, the entry would match more.
    expect(errors({ vendorID: '0x', classCode: '0302' })?.vendorID).toBeDefined();
    for (const classCode of ['0x', '3', '030', '03020', '03020000', 'gg']) {
      expect(errors({ classCode })?.classCode).toBeDefined();
    }
    for (const classCode of ['03', '0302', '030200']) {
      expect(errors({ classCode })).toBeUndefined();
    }
    for (const minCount of ['', '0', '1.5']) {
      expect(errors({ classCode: '03', minCount })?.minCount).toBeDefined();
    }
  });

  it('keeps, sets and leaves out the image layout', () => {
    const spec = (f: ReturnType<typeof formFromTemplate>) => templateObject(f).spec!.template.spec;
    for (const layout of ['Generic', 'Kairos']) {
      const f = formFromTemplate(template({}, { targetImageLayout: layout }));
      expect(f.carried.spec).toBeUndefined();
      expect(spec(f).targetImageLayout).toBe(layout);
    }
    // Beskar7 before v0.16 refuses the field, so the default is not written.
    expect(spec(formFromTemplate(template()))).not.toHaveProperty('targetImageLayout');
    // A layout this form does not know is kept and named.
    const later = formFromTemplate(template({}, { targetImageLayout: 'Later' }));
    expect(later.carried.spec).toEqual({ targetImageLayout: 'Later' });
    expect(spec(later).targetImageLayout).toBe('Later');
    expect(spec({ ...later, targetImageLayout: 'Generic' }).targetImageLayout).toBe('Generic');
  });

  it('round-trips a digest URL template with static IP and disk', () => {
    const t = template(
      {},
      {
        targetImageDigest: undefined,
        targetImageDigestURL: 'https://images.example/kairos.sha256',
        targetDisk: '/dev/nvme0n1',
        staticIP: '192.0.2.10::192.0.2.1:24',
        hardwareRequirements: { minDiskGB: 100, matchAt: 'Inspection' },
      },
    );
    delete t.spec!.template.spec.targetImageDigest;
    const f = formFromTemplate(t);
    expect(f.digestMode).toBe('url');
    expect(templateObject(f).spec).toEqual(t.spec);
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
