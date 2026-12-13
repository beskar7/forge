import { formPolicy } from './form-policy';
import type { PhysicalHost } from './k8s';
import { Kinds } from './kinds';

describe('cleaning mode warning', () => {
  const warn = formPolicy(Kinds.PhysicalHost)['spec.cleaning.mode'].warn!;
  const host = (state: string, over: Partial<PhysicalHost['spec']> = {}): PhysicalHost => ({
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: {
      name: 'h',
      uid: 'u',
      resourceVersion: '1',
      labels: { 'pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a': '' },
    },
    spec: over,
    status: { state },
  });

  it('says when turning cleaning on wipes the host at once', () => {
    expect(warn('Metadata', host('Available'))).toContain('as soon as this is applied');
    expect(warn('Disabled', host('Available'))).toBeNull();
    expect(warn('Metadata', host('Available', { cleaning: { mode: 'Metadata' } }))).toBeNull();
    expect(warn('Metadata', host('Available', { consumerRef: { name: 'm' } }))).toBeNull();
    expect(warn('Metadata', host('Error'))).toContain('as soon as its BMC answers');
    // Turned back on before Beskar7 acted on the skip.
    expect(warn('Metadata', host('Cleaning'))).toContain('What is on its disks is lost');
    const alone = host('Available');
    alone.metadata.labels = { team: 'infra' };
    expect(warn('Metadata', alone)).toBeNull();
    const wiped = host('Available');
    wiped.status!.conditions = [{ type: 'HostCleaned', status: 'True' }];
    expect(warn('Metadata', wiped)).toBeNull();
  });

  it('says when turning it off skips a wipe', () => {
    const cleaning = host('Cleaning', { cleaning: { mode: 'Metadata' } });
    expect(warn('Disabled', cleaning)).toContain('without wiping');
    expect(warn(undefined, cleaning)).toContain('without wiping');
  });
});
