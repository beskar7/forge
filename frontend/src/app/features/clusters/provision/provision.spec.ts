import type { PhysicalHost } from '../../../core/k8s';
import { TEST_SSH_KEY, validProvisionForm } from '../../../../testing/provision-fixtures';
import {
  PIN_LABEL,
  pinnableHosts,
  provisionRequest,
  selectedPins,
  validateProvision,
} from './provision';

const KEY = TEST_SSH_KEY;
const validForm = validProvisionForm;

function host(name: string, state: string, extra: Partial<PhysicalHost> = {}): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name, namespace: 'lab', uid: name, resourceVersion: '1', ...extra.metadata },
    spec: { ...extra.spec },
    status: { state },
  };
}

describe('validateProvision', () => {
  it('accepts the example values', () => {
    expect(validateProvision(validForm())).toEqual({});
  });

  it('names each problem on its field', () => {
    const e = validateProvision({
      ...validForm(),
      host: '',
      machineName: 'Edge.CP',
      nodeIp: 'node-1',
      targetImageUrl: 'http://user:pw@images/x.raw',
      digest: 'sha256:ABC',
      targetDisk: '/dev/disk/by-uuid/1234',
      minCpuCores: '-1',
      kubernetesVersion: '1.31',
      sshKeys: 'command="sh" ' + KEY,
      podCidr: 'ten',
    });
    expect(Object.keys(e).sort()).toEqual(
      [
        'host',
        'machineName',
        'nodeIp',
        'targetImageUrl',
        'digest',
        'targetDisk',
        'minCpuCores',
        'kubernetesVersion',
        'sshKeys',
        'podCidr',
      ].sort(),
    );
    expect(e.targetImageUrl).toContain('credentials');
    expect(e.targetDisk).toContain('by-id');
  });

  it('accepts a disk link', () => {
    const f = { ...validForm(), targetDisk: '/dev/disk/by-path/pci-0000:00:1f.2-ata-1' };
    expect(validateProvision(f)).toEqual({});
  });

  it('checks only the digest form in use', () => {
    const f = {
      ...validForm(),
      digestMode: 'url' as const,
      digest: 'junk',
      digestUrl: 'http://x/y',
    };
    expect(validateProvision(f)).toEqual({ digestUrl: 'Must be an https:// URL.' });
  });

  it('matches the gateway on minimums and CIDRs', () => {
    const e = validateProvision({
      ...validForm(),
      minMemoryGb: '2000000',
      podCidr: '10.42.0.1/16',
      serviceCidr: '10.300.0.0/16',
    });
    expect(Object.keys(e).sort()).toEqual(['minMemoryGb', 'podCidr', 'serviceCidr']);
    expect(e.podCidr).toContain('Host bits');
    expect(
      validateProvision({ ...validForm(), podCidr: '10.42.0.0/16', minDiskGb: '1048576' }),
    ).toEqual({});
  });

  it('requires a key', () => {
    expect(validateProvision({ ...validForm(), sshKeys: '  \n' }).sshKeys).toContain('password');
  });
});

describe('pinnableHosts', () => {
  it('leaves out a host that no machine can claim before its inspection', () => {
    const auto = (name: string, status: 'True' | 'False') => {
      const h = host(name, 'Available', { spec: { inspection: { policy: 'OnRegistration' } } });
      h.status!.conditions = [{ type: 'HardwareInventoried', status }];
      return h;
    };
    const hosts = [auto('reported', 'True'), auto('waiting', 'False')];
    expect(pinnableHosts(hosts).map((h) => h.metadata.name)).toEqual(['reported']);
  });

  it('offers only Available, unclaimed, unpinned hosts, by name', () => {
    const hosts = [
      host('b', 'Available'),
      host('a', 'Available'),
      host('busy', 'InUse'),
      host('claimed', 'Available', { spec: { consumerRef: { name: 'm' } } }),
      host('pool', 'Available', { spec: { consumerPool: 'p' } }),
      host('member', 'Available', {
        metadata: {
          name: 'member',
          namespace: 'lab',
          uid: 'm',
          resourceVersion: '1',
          labels: { 'pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a': '' },
        },
      }),
      host('pinned', 'Available', {
        metadata: {
          name: 'pinned',
          namespace: 'lab',
          uid: 'p',
          resourceVersion: '1',
          labels: { [PIN_LABEL]: 'x' },
        },
      }),
    ];
    expect(pinnableHosts(hosts).map((h) => h.metadata.name)).toEqual(['a', 'b']);
    // Once the machines are known, a pin no machine selects is stale.
    expect(pinnableHosts(hosts, new Set()).map((h) => h.metadata.name)).toEqual([
      'a',
      'b',
      'pinned',
    ]);
    expect(pinnableHosts(hosts, new Set(['x'])).map((h) => h.metadata.name)).toEqual(['a', 'b']);
    expect(pinnableHosts(hosts, new Set(['*'])).map((h) => h.metadata.name)).toEqual(['a', 'b']);
  });

  it('collects the pins machines select', () => {
    const m = (hostSelector: object) => ({
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'Beskar7Machine',
      metadata: { name: 'm', namespace: 'lab', uid: 'm', resourceVersion: '1' },
      spec: { hostSelector },
    });
    expect([...selectedPins([m({ matchLabels: { [PIN_LABEL]: 'v1', other: 'x' } })])]).toEqual([
      'v1',
    ]);
    expect([
      ...selectedPins([m({ matchExpressions: [{ key: PIN_LABEL, operator: 'Exists' }] })]),
    ]).toEqual(['*']);
    expect([...selectedPins([m({ matchLabels: { other: 'x' } })])]).toEqual([]);
  });
});

describe('provisionRequest', () => {
  it('sends one digest form, the keys and the minimums as numbers', () => {
    const r = provisionRequest({ ...validForm(), minDiskGb: '' }, true);
    expect(r).toMatchObject({
      hostName: 'node-1',
      targetImageDigest: 'sha256:' + 'a'.repeat(64),
      targetImageDigestUrl: '',
      sshAuthorizedKeys: [KEY],
      hardware: { minCpuCores: 2, minMemoryGb: 4, minDiskGb: 0 },
      dryRun: true,
    });
  });
});
