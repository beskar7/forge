import type { PhysicalHost, PhysicalHostPool } from '../../core/k8s';
import {
  claimDependsOnPool,
  emptyPoolForm,
  hostPoolNames,
  labelKeyProblem,
  membershipState,
  parseMatchLabels,
  poolLabel,
  poolMembers,
  poolNameProblem,
  poolObject,
  poolRow,
  selectorSummary,
  validatePool,
  withPoolLabel,
} from './pool-view';

function pool(name: string, spec: PhysicalHostPool['spec'], status?: PhysicalHostPool['status']) {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHostPool',
    metadata: { name, uid: `uid-${name}`, resourceVersion: '1' },
    spec,
    status,
  } as PhysicalHostPool;
}

function host(
  namespace: string,
  name: string,
  labels: Record<string, string>,
  consumerPool?: string,
  consumed = !!consumerPool,
) {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name, namespace, uid: `${namespace}-${name}`, resourceVersion: '1', labels },
    spec: {
      consumerPool,
      consumerRef: consumed ? { kind: 'Beskar7Machine', namespace: 'team', name: 'm0' } : undefined,
    },
  } as PhysicalHost;
}

describe('pool names and labels', () => {
  it('accepts DNS subdomains of at most 63 characters', () => {
    expect(poolNameProblem('rack-a.dc1')).toBeNull();
    expect(poolNameProblem('')).toContain('Enter');
    expect(poolNameProblem('Rack')).toContain('lowercase');
    expect(poolNameProblem('-a')).toContain('lowercase');
    expect(poolNameProblem('a'.repeat(64))).toContain('63');
  });

  it('checks label keys with and without a prefix', () => {
    expect(labelKeyProblem('team')).toBeNull();
    expect(labelKeyProblem('example.com/team')).toBeNull();
    expect(labelKeyProblem('Example.com/team')).toContain('prefix');
    expect(labelKeyProblem('/team')).toContain('prefix');
    expect(labelKeyProblem('example.com/')).toContain('name');
    expect(labelKeyProblem('a'.repeat(64))).toContain('name');
  });

  it('builds the membership label', () => {
    expect(poolLabel('rack-a')).toBe('pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a');
  });
});

describe('parseMatchLabels', () => {
  it('reads key=value lines and ignores blanks', () => {
    expect(parseMatchLabels('team=infra\n\n  env = prod \n')).toEqual({
      labels: { team: 'infra', env: 'prod' },
    });
  });

  it('allows an empty value', () => {
    expect(parseMatchLabels('tenant=').labels).toEqual({ tenant: '' });
  });

  it('reports the first bad line', () => {
    expect(parseMatchLabels('team').problem).toContain('key=value');
    expect(parseMatchLabels('team=a b').problem).toContain('value');
    expect(parseMatchLabels('team=a\nteam=b').problem).toContain('twice');
  });
});

describe('selectorSummary', () => {
  it('distinguishes no selector, an empty selector and rules', () => {
    expect(selectorSummary(undefined)).toBe('None');
    expect(selectorSummary({})).toBe('All namespaces');
    expect(selectorSummary({ matchLabels: {}, matchExpressions: [] })).toBe('All namespaces');
    expect(
      selectorSummary({
        matchLabels: { team: 'infra' },
        matchExpressions: [
          { key: 'env', operator: 'In', values: ['prod', 'stage'] },
          { key: 'frozen', operator: 'DoesNotExist' },
        ],
      }),
    ).toBe('team=infra, env In (prod, stage), frozen DoesNotExist');
  });
});

describe('poolRow', () => {
  it('reads counts, the grant and ClaimsValid', () => {
    const r = poolRow(
      pool(
        'rack-a',
        { hostNamespaces: ['hw'], namespaceSelector: {} },
        {
          members: 3,
          available: 1,
          claimed: 2,
          conditions: [{ type: 'ClaimsValid', status: 'False', reason: 'PoolGrantRevoked' }],
        },
      ),
    );
    expect(r).toMatchObject({ members: 3, available: 1, claimed: 2, grantsAll: true });
    expect(r.claimsValid?.reason).toBe('PoolGrantRevoked');
    expect(
      poolRow(pool('b', { hostNamespaces: ['hw'], namespaceSelector: { matchLabels: { a: 'b' } } }))
        .grantsAll,
    ).toBe(false);
    // No selector at all is not "every namespace".
    expect(poolRow(pool('c', { hostNamespaces: ['hw'] })).grantsAll).toBe(false);
  });
});

describe('poolMembers', () => {
  it('lists labelled hosts, marks ignored namespaces and claims through the pool', () => {
    const p = pool('rack-a', { hostNamespaces: ['hw'], namespaceSelector: {} });
    const label = poolLabel('rack-a');
    const members = poolMembers(p, [
      host('other', 'x', { [label]: '' }),
      host('hw', 'b', { [label]: 'true' }, 'rack-a'),
      host('hw', 'a', { [label]: '' }),
      host('hw', 'unlabelled', {}),
      host('hw', 'elsewhere', { [poolLabel('rack-b')]: '' }),
    ]);
    expect(members.map((m) => `${m.host.metadata.namespace}/${m.host.metadata.name}`)).toEqual([
      'hw/a',
      'hw/b',
      'other/x',
    ]);
    expect(members.map((m) => m.ignored)).toEqual([false, false, true]);
    expect(members.map((m) => m.claimedHere)).toEqual([false, true, false]);
  });

  it('marks free members that wait for the inspection their policy asks for', () => {
    const p = pool('rack-a', { hostNamespaces: ['hw'], namespaceSelector: {} });
    const h = host('hw', 'h', { [poolLabel('rack-a')]: '' });
    h.status = { state: 'Available' };
    expect(poolMembers(p, [h])[0].notInspected).toBe(false);
    h.spec = { ...h.spec, inspection: { policy: 'OnRegistration' } };
    expect(poolMembers(p, [h])[0].notInspected).toBe(true);
  });

  it('marks free members that no machine can claim because they were not wiped', () => {
    const p = pool('rack-a', { hostNamespaces: ['hw'], namespaceSelector: {} });
    const label = poolLabel('rack-a');
    const free = (ns: string, cleaned?: 'True' | 'False') => {
      const h = host(ns, 'h', { [label]: '' });
      h.status = {
        state: 'Available',
        conditions: cleaned && [{ type: 'HostCleaned', status: cleaned }],
      };
      return h;
    };
    const marked = (h: PhysicalHost) => poolMembers(p, [h])[0].notWiped;
    expect(marked(free('hw'))).toBe(true);
    expect(marked(free('hw', 'False'))).toBe(true);
    expect(marked(free('hw', 'True'))).toBe(false);
    expect(marked(free('other'))).toBe(false);
    const claimed = free('hw');
    claimed.spec = { consumerRef: { name: 'm' } };
    expect(marked(claimed)).toBe(false);
    const cleaning = free('hw');
    cleaning.status!.state = 'Cleaning';
    expect(marked(cleaning)).toBe(false);
  });

  it('counts a claim only as the controller does: a current consumer on a member', () => {
    const p = pool('rack-a', { hostNamespaces: ['hw'], namespaceSelector: {} });
    const label = poolLabel('rack-a');
    const members = poolMembers(p, [
      host('hw', 'stale', { [label]: '' }, 'rack-a', false),
      host('other', 'ignored', { [label]: '' }, 'rack-a'),
    ]);
    expect(members.map((m) => m.claimedHere)).toEqual([false, false]);
  });
});

describe('validatePool and poolObject', () => {
  const ok = {
    name: 'rack-a',
    hostNamespaces: 'hw, hw2 hw',
    allNamespaces: false,
    matchLabels: 'team=infra',
  };

  it('accepts a complete form and builds the object', () => {
    expect(validatePool(ok)).toEqual({});
    expect(poolObject(ok)).toEqual({
      apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
      kind: 'PhysicalHostPool',
      metadata: { name: 'rack-a' },
      spec: {
        hostNamespaces: ['hw', 'hw2'],
        namespaceSelector: { matchLabels: { team: 'infra' } },
      },
    });
  });

  it('requires granting every namespace to be explicit', () => {
    expect(validatePool({ ...ok, matchLabels: '' }).matchLabels).toContain('explicitly');
    const all = { ...ok, matchLabels: '', allNamespaces: true };
    expect(validatePool(all)).toEqual({});
    expect(poolObject(all).spec?.namespaceSelector).toEqual({});
  });

  it('checks host namespaces', () => {
    expect(validatePool({ ...ok, hostNamespaces: ' ' }).hostNamespaces).toContain('at least one');
    expect(validatePool({ ...ok, hostNamespaces: 'Bad_NS' }).hostNamespaces).toContain('Bad_NS');
    const many = Array.from({ length: 33 }, (_, i) => `n${i}`).join(',');
    expect(validatePool({ ...ok, hostNamespaces: many }).hostNamespaces).toContain('32');
  });

  it('starts from the selected namespace', () => {
    expect(emptyPoolForm('hw')).toEqual({
      name: '',
      hostNamespaces: 'hw',
      allNamespaces: false,
      matchLabels: '',
    });
  });
});

describe('host membership', () => {
  const h = host('hw', 'cp0', {
    team: 'infra',
    [poolLabel('rack-b')]: 'x',
    [poolLabel('rack-a')]: '',
  });

  it('lists the pools a host is labelled for, sorted', () => {
    expect(hostPoolNames(h)).toEqual(['rack-a', 'rack-b']);
  });

  it('adds and removes one label without touching others or the input', () => {
    const added = withPoolLabel(h, 'rack-c', true);
    expect(added.metadata.labels).toEqual({ ...h.metadata.labels, [poolLabel('rack-c')]: '' });
    const removed = withPoolLabel(h, 'rack-a', false);
    expect(removed.metadata.labels).toEqual({ team: 'infra', [poolLabel('rack-b')]: 'x' });
    expect(h.metadata.labels?.[poolLabel('rack-a')]).toBe('');
    expect(removed.metadata.resourceVersion).toBe(h.metadata.resourceVersion);
  });

  it('says what the label means for the host', () => {
    expect(membershipState(h, undefined)).toBe('unknown');
    expect(
      membershipState(h, pool('rack-a', { hostNamespaces: ['hw'], namespaceSelector: {} })),
    ).toBe('member');
    expect(
      membershipState(h, pool('rack-a', { hostNamespaces: ['lab'], namespaceSelector: {} })),
    ).toBe('ignored');
  });
});

describe('claimDependsOnPool', () => {
  const claimed = (ns: string | undefined, pool = 'rack-a') => {
    const h = host('hw', 'cp0', { [poolLabel('rack-a')]: '' }, pool, false);
    h.spec!.consumerRef = { kind: 'Beskar7Machine', namespace: ns, name: 'm0' };
    return h;
  };

  it('is true only for a machine in another namespace that claimed through the pool', () => {
    expect(claimDependsOnPool(claimed('team-a'), 'rack-a')).toBe(true);
    expect(claimDependsOnPool(claimed('hw'), 'rack-a')).toBe(false);
    expect(claimDependsOnPool(claimed(undefined), 'rack-a')).toBe(false);
    expect(claimDependsOnPool(claimed('team-a', 'rack-b'), 'rack-a')).toBe(false);
    expect(claimDependsOnPool(host('hw', 'x', {}, 'rack-a', false), 'rack-a')).toBe(false);
  });
});
