import { wipeStarted, wipeWarnings } from './host-cleaning';
import type { KubeObject, PhysicalHost } from './k8s';

function host(
  state: string,
  spec: Partial<PhysicalHost['spec']> = {},
  status: Partial<NonNullable<PhysicalHost['status']>> = {},
): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: {
      name: 'h',
      namespace: 'hw',
      uid: 'u',
      resourceVersion: '1',
      labels: { 'pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a': '' },
    },
    spec,
    status: { state, ...status },
  };
}

describe('wipeStarted', () => {
  it('says a retry on a host held after a failed wipe starts at once', () => {
    const held = (request?: string) =>
      host(
        'Error',
        { cleaning: { mode: 'Metadata', ...(request ? { request } : {}) } },
        {
          conditions: [{ type: 'HostCleaned', status: 'False', reason: 'CleaningFailed' }],
          cleaning: { observedRequest: 'r1' },
        },
      );
    const w = wipeStarted(held('r1'), held('r2'));
    expect(w).toContain('as soon as this is applied');
    expect(w).not.toContain('BMC');
    // The same request again is no retry.
    expect(wipeStarted(held('r1'), held('r1'))).toBeNull();
  });

  it('says a host in Error for its BMC waits for the BMC', () => {
    const before = host('Error');
    const after = host('Error', { cleaning: { mode: 'Metadata' } });
    expect(wipeStarted(before, after)).toContain('as soon as its BMC answers');
  });
});

describe('wipeWarnings', () => {
  it('judges by the live status, not the status in the text being applied', () => {
    const live = host('Available');
    // The applied text claims the host was wiped; the live host was not.
    const result = host(
      'Available',
      { cleaning: { mode: 'Metadata' } },
      { conditions: [{ type: 'HostCleaned', status: 'True' }] },
    );
    expect(wipeWarnings(live, result)).toHaveLength(1);
    // And the other way round: the live host was wiped, the text says nothing.
    const wiped = host('Available', {}, { conditions: [{ type: 'HostCleaned', status: 'True' }] });
    const bare = { ...host('Available', { cleaning: { mode: 'Metadata' } }), status: undefined };
    expect(wipeWarnings(wiped, bare)).toEqual([]);
  });

  it('warns only for Beskar7 PhysicalHosts', () => {
    const result = host('Available', { cleaning: { mode: 'Metadata' } });
    const live = host('Available');
    expect(wipeWarnings(live, result)).toHaveLength(1);
    const other = (o: Partial<KubeObject>) => ({ ...result, ...o }) as KubeObject;
    expect(wipeWarnings(live, other({ kind: 'Machine' }))).toEqual([]);
    expect(wipeWarnings(live, other({ apiVersion: 'example.com/v1' }))).toEqual([]);
  });
});
