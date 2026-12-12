import type { Beskar7Machine, Condition, PhysicalHost } from '../../core/k8s';
import type { CapiMachine } from '../clusters/cluster-view';
import { b7machine, capiMachine, cluster } from '../../../testing/cluster-fixtures';
import { physicalHost } from '../../../testing/fixtures';
import {
  capiMachineProblems,
  clusterProblems,
  findProblems,
  hostProblems,
  machineProblems,
} from './problems';

const NOW = Date.parse('2026-01-02T00:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function falseCondition(type: string, reason: string, minutes = 60): Condition {
  return {
    type,
    status: 'False',
    reason,
    message: `${reason} message`,
    lastTransitionTime: ago(minutes),
  };
}

function host(status: PhysicalHost['status'], meta = {}): PhysicalHost {
  const h = physicalHost('cp0', { status });
  return { ...h, metadata: { ...h.metadata, ...meta } };
}

function machine(status: Beskar7Machine['status'], meta = {}): Beskar7Machine {
  const m = b7machine({ name: 'm0', namespace: 'lab' });
  return { ...m, metadata: { ...m.metadata, ...meta }, status };
}

const brief = (ps: { severity: string; reason: string }[]) =>
  ps.map((p) => `${p.severity} ${p.reason}`);

describe('hostProblems', () => {
  it('finds nothing wrong with a healthy host', () => {
    expect(hostProblems(physicalHost('cp0'), NOW)).toEqual([]);
  });

  it('names the BMC fault that put a host in Error, with advice', () => {
    const [p, ...rest] = hostProblems(
      host({
        state: 'Error',
        errorMessage: 'BMC unreachable',
        conditions: [falseCondition('RedfishConnectionReady', 'BMCUnreachable')],
      }),
      NOW,
    );
    expect(rest).toEqual([]);
    expect(p).toMatchObject({
      severity: 'error',
      reason: 'BMCUnreachable',
      link: ['/hosts', 'lab', 'cp0'],
      since: ago(60),
    });
    expect(p.advice).toContain('retries by itself');
  });

  it('keeps a BMC outage on a working host a warning', () => {
    const h = host({
      state: 'Ready',
      conditions: [falseCondition('RedfishConnectionReady', 'BMCUnreachable')],
    });
    expect(brief(hostProblems(h, NOW))).toEqual(['warning BMCUnreachable']);
  });

  it('does not blame an outage for a failed run or a held wipe', () => {
    const outage = falseCondition('RedfishConnectionReady', 'BMCUnreachable');
    const deploy = host({
      state: 'Error',
      errorMessage: 'inspector reported deploy failure: digest mismatch',
      conditions: [outage],
    });
    const [failure, bmc] = hostProblems(deploy, NOW);
    expect(failure).toMatchObject({ severity: 'error', reason: 'DeploymentFailed' });
    expect(failure.message).toContain('digest mismatch');
    expect(bmc).toMatchObject({ severity: 'warning', message: 'BMCUnreachable message' });

    const timeout = host({ state: 'Error', inspectionPhase: 'Timeout', conditions: [outage] });
    expect(brief(hostProblems(timeout, NOW))[0]).toBe('error InspectionTimedOut');

    const wipe = host({
      state: 'Error',
      conditions: [outage, falseCondition('HostCleaned', 'CleaningFailed')],
    });
    expect(brief(hostProblems(wipe, NOW))).toEqual([
      'error CleaningFailed',
      'warning BMCUnreachable',
    ]);
  });

  it('does not report a skipped or finished wipe', () => {
    const h = host({
      state: 'Available',
      conditions: [falseCondition('HostCleaned', 'CleaningSkipped')],
    });
    expect(hostProblems(h, NOW)).toEqual([]);
  });

  it('shows an error without a known cause in Beskar7’s own words', () => {
    const [p] = hostProblems(host({ state: 'Error', errorMessage: 'odd' }), NOW);
    expect(p).toMatchObject({ reason: 'Error', message: 'odd', advice: '' });
    const [q] = hostProblems(host({ state: 'Available', errorMessage: 'odd' }), NOW);
    expect(q).toMatchObject({ severity: 'warning', message: 'odd' });
  });

  it('reports a host no controller has picked up, after a grace period', () => {
    expect(hostProblems(host({}, { creationTimestamp: ago(1) }), NOW)).toEqual([]);
    expect(brief(hostProblems(host({}, { creationTimestamp: ago(30) }), NOW))).toEqual([
      'warning NotReconciled',
    ]);
  });

  it('reports a deletion that does not finish, with what holds it', () => {
    const meta = { deletionTimestamp: ago(11), finalizers: ['x/finalizer'] };
    const [p] = hostProblems(host({ state: 'Available' }, meta), NOW);
    expect(p).toMatchObject({ reason: 'DeletionPending' });
    expect(p.message).toContain('x/finalizer');
    const recent = { ...meta, deletionTimestamp: ago(2) };
    expect(hostProblems(host({ state: 'Available' }, recent), NOW)).toEqual([]);
  });

  it('explains a stuck deletion by the pause that causes it', () => {
    const meta = {
      deletionTimestamp: ago(60),
      finalizers: ['x/finalizer'],
      annotations: { 'cluster.x-k8s.io/paused': '' },
    };
    const ps = hostProblems(host({ state: 'Available' }, meta), NOW);
    expect(brief(ps)).toEqual(['warning DeletionPending', 'info Paused']);
    expect(ps[0].advice).toContain('paused');
  });
});

describe('machineProblems', () => {
  it('finds nothing wrong with a ready machine', () => {
    expect(machineProblems(b7machine({ name: 'm0', namespace: 'lab' }), NOW)).toEqual([]);
  });

  it('reports a final failure without inventing a time for it', () => {
    const m = machine({
      phase: 'Failed',
      conditions: [falseCondition('InfrastructureReady', 'InspectionTimedOut')],
    });
    const [p] = machineProblems(m, NOW);
    expect(p).toMatchObject({ severity: 'error', reason: 'InspectionTimedOut' });
    expect(p.since).toBeUndefined();
    expect(p.advice).not.toBe('');
  });

  it('reports the first step held up, once it lasts', () => {
    const held = (minutes: number) =>
      machine({
        conditions: [
          falseCondition('InfrastructureReady', 'WaitingForBMC', minutes),
          falseCondition('PhysicalHostAssociated', 'NoMatchingPhysicalHost', minutes),
        ],
      });
    expect(machineProblems(held(1), NOW)).toEqual([]);
    expect(brief(machineProblems(held(10), NOW))).toEqual(['warning NoMatchingPhysicalHost']);
  });

  it('does not report ordinary progress', () => {
    const m = machine({
      phase: 'Inspecting',
      conditions: [falseCondition('InfrastructureReady', 'PhysicalHostNotReady')],
    });
    expect(machineProblems(m, NOW)).toEqual([]);
  });

  it('reports faults of a machine that is already running', () => {
    const m = machine({
      phase: 'Provisioned',
      ready: true,
      conditions: [
        falseCondition('PoolClaimValid', 'PoolGrantRevoked'),
        falseCondition('NodeProviderIDReady', 'NodeProviderIDMismatch'),
      ],
    });
    expect(brief(machineProblems(m, NOW))).toEqual([
      'error PoolGrantRevoked',
      'error NodeProviderIDMismatch',
    ]);
  });
});

describe('clusterProblems', () => {
  it('tells a paused cluster from a paused Cluster object', () => {
    const c = cluster({ status: {} });
    const spec = clusterProblems({ ...c, spec: { ...c.spec, paused: true } }, NOW);
    expect(brief(spec)).toEqual(['info Paused']);
    expect(spec[0].advice).toContain('nor on its machines');
    const annotated = clusterProblems(
      { ...c, metadata: { ...c.metadata, annotations: { 'cluster.x-k8s.io/paused': 'true' } } },
      NOW,
    );
    expect(annotated[0].advice).toContain('Beskar7 still acts on its machines');
  });

  it('reports a cluster that lost availability, not one still starting', () => {
    const conditions = [falseCondition('Available', 'NotAvailable')];
    expect(clusterProblems(cluster({ status: { conditions } }), NOW)).toEqual([]);
    const up = cluster({
      status: { conditions, initialization: { controlPlaneInitialized: true } },
    });
    expect(brief(clusterProblems(up, NOW))).toEqual(['warning NotAvailable']);
  });

  it('reports a failure message from either API version', () => {
    const c = cluster({ status: { deprecated: { v1beta1: { failureMessage: 'broken' } } } });
    expect(clusterProblems(c, NOW)[0]).toMatchObject({ severity: 'error', message: 'broken' });
  });
});

describe('capiMachineProblems', () => {
  it('reports a provisioned machine whose node is not linked', () => {
    const m = (minutes: number, node?: string): CapiMachine => ({
      ...capiMachine('m0'),
      status: {
        phase: 'Provisioned',
        ...(node ? { nodeRef: { name: node } } : {}),
        conditions: [
          { type: 'InfrastructureReady', status: 'True', lastTransitionTime: ago(minutes) },
        ],
      },
    });
    expect(brief(capiMachineProblems(m(45), NOW))).toEqual(['warning NodeNotJoined']);
    expect(capiMachineProblems(m(5), NOW)).toEqual([]);
    expect(capiMachineProblems(m(45, 'node0'), NOW)).toEqual([]);
  });
});

describe('findProblems', () => {
  it('puts the worst first, then the most recent', () => {
    const at = (name: string, state: string, minutes: number) =>
      physicalHost(name, {
        status: {
          state,
          conditions: [falseCondition('RedfishConnectionReady', 'BMCUnreachable', minutes)],
        },
      });
    const ps = findProblems(
      {
        hosts: [at('a', 'Ready', 1), at('b', 'Error', 90), at('c', 'Error', 10)],
        machines: [],
        clusters: [],
        capiMachines: [],
      },
      NOW,
    );
    expect(ps.map((p) => p.name)).toEqual(['c', 'b', 'a']);
  });
});
