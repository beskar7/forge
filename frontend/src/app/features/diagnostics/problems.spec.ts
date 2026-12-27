import { ADVICE } from './advice';
import {
  type Beskar7Machine,
  type Condition,
  PRE_BOOT_HOOK_PREFIX,
  type PhysicalHost,
} from '../../core/k8s';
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

describe('final failures of Generic machines', () => {
  it('have advice', () => {
    for (const reason of [
      'BootstrapFormatUnsupported',
      'InspectorContractUnsupported',
      'InvalidMachineHostname',
    ]) {
      const m = machine({
        phase: 'Failed',
        conditions: [falseCondition('InfrastructureReady', reason)],
      });
      const [p] = machineProblems(m, NOW);
      expect(p.reason).toBe(reason);
      expect(p.advice).toContain('This failure is final');
    }
  });
});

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

  it('reports an inspection before a claim that brought no report, and only that', () => {
    const run = (reason: string) =>
      hostProblems(
        host({ state: 'Available', conditions: [falseCondition('HardwareInventoried', reason)] }),
        NOW,
      );
    for (const reason of ['OnboardingTimedOut', 'OnboardingFailed']) {
      expect(brief(run(reason))).toEqual([`info ${reason}`]);
      expect(run(reason)[0].advice).toContain('can still be claimed');
    }
    expect(run('OnboardingInProgress')).toEqual([]);
    expect(run('ReportCleared')).toEqual([]);
    const claimed = host({
      state: 'Ready',
      conditions: [falseCondition('HardwareInventoried', 'OnboardingTimedOut')],
    });
    claimed.spec = { ...claimed.spec, consumerRef: { name: 'm0' } };
    expect(hostProblems(claimed, NOW)).toEqual([]);
  });

  it('does not blame the password for an untrusted certificate, and does for a 401', () => {
    const advice = (reason: string) =>
      hostProblems(
        host({ state: 'Error', conditions: [falseCondition('RedfishConnectionReady', reason)] }),
        NOW,
      )[0].advice;
    expect(advice('RedfishConnectionFailed')).toContain('sent no credentials');
    expect(advice('RedfishConnectionFailed')).not.toContain('password');
    expect(advice('RedfishQueryFailed')).toContain('Rotate credentials');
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
    // HostCleaned has been False since the release, so it gives no failure time.
    expect(hostProblems(wipe, NOW)[0].since).toBeUndefined();
  });

  it('reports a cleaning run that is never booted, counted from the release', () => {
    const pending = (minutes: number) =>
      host({
        state: 'Cleaning',
        conditions: [
          falseCondition('HostCleaned', 'CleaningPending', 900),
          falseCondition('HostInspected', 'HostReleased', minutes),
        ],
      });
    expect(hostProblems(pending(2), NOW)).toEqual([]);
    expect(brief(hostProblems(pending(30), NOW))).toEqual(['warning CleaningPending']);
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
    const paused = {
      creationTimestamp: ago(30),
      annotations: { 'cluster.x-k8s.io/paused': '' },
    };
    expect(brief(hostProblems(host({}, paused), NOW))).toEqual(['info Paused']);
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

  it('warns that a corrected template replaces healthy machines too', () => {
    for (const reason of ['InvalidHostSelector', 'HardwareRequirementsNotMet']) {
      const m = machine({
        phase: 'Failed',
        conditions: [falseCondition('InfrastructureReady', reason)],
      });
      expect(machineProblems(m, NOW)[0].advice).toContain('healthy ones included');
    }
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

  it('reports a run only when it takes longer than a run can', () => {
    const run = (reason: string, minutes: number) =>
      machine({ conditions: [falseCondition('InfrastructureReady', reason, minutes)] });
    for (const reason of ['PhysicalHostNotReady', 'WaitingForHostAdoption', 'SomethingNew']) {
      expect(machineProblems(run(reason, 20), NOW)).toEqual([]);
      expect(brief(machineProblems(run(reason, 60), NOW))).toEqual([`warning ${reason}`]);
    }
  });

  it('gives workers time while the first control plane comes up', () => {
    const waiting = (minutes: number) =>
      machine({
        conditions: [falseCondition('BootstrapDataReady', 'WaitingForBootstrapData', minutes)],
      });
    expect(machineProblems(waiting(20), NOW)).toEqual([]);
    expect(machineProblems(waiting(60), NOW)).toHaveLength(1);
  });

  it('counts a run from the claim, not from the long wait for a host before it', () => {
    const m = machine({
      conditions: [
        { type: 'PhysicalHostAssociated', status: 'True', lastTransitionTime: ago(3) },
        falseCondition('InfrastructureReady', 'PhysicalHostNotReady', 600),
      ],
    });
    expect(machineProblems(m, NOW)).toEqual([]);
  });

  it('reports a ready machine that lost its host, and does not suggest another host', () => {
    const m = machine({
      phase: 'Provisioned',
      ready: true,
      conditions: [falseCondition('PhysicalHostAssociated', 'WaitingForPhysicalHost')],
    });
    const [p] = machineProblems(m, NOW);
    expect(p).toMatchObject({ severity: 'warning', reason: 'WaitingForPhysicalHost' });
    expect(p.advice).toContain('already ran on the host');
    // With a host selector Beskar7 gives the other reason for the same loss.
    const selector = machine({
      phase: 'Provisioned',
      ready: true,
      conditions: [falseCondition('PhysicalHostAssociated', 'NoMatchingPhysicalHost')],
    });
    expect(machineProblems(selector, NOW)[0].advice).toContain('do not free or relabel');
    const fresh = { ...m, spec: {}, status: { conditions: m.status?.conditions } };
    expect(machineProblems(fresh, NOW)[0].advice).toContain('register a host or free one');
  });

  it('reports a ready machine that waits on a host it claimed later', () => {
    const m = machine({
      phase: 'Provisioned',
      ready: true,
      conditions: [
        { type: 'PhysicalHostAssociated', status: 'True', lastTransitionTime: ago(90) },
        falseCondition('InfrastructureReady', 'WaitingForHostAdoption', 90),
      ],
    });
    expect(brief(machineProblems(m, NOW))).toEqual(['warning WaitingForHostAdoption']);
    expect(machineProblems(m, NOW)[0].advice).toContain('does not recover by itself');
  });

  it('reports a machine no controller has picked up', () => {
    expect(brief(machineProblems(machine({}, { creationTimestamp: ago(30) }), NOW))).toEqual([
      'warning NotReconciled',
    ]);
    expect(machineProblems(machine({}, { creationTimestamp: ago(1) }), NOW)).toEqual([]);
  });

  it('explains a wait by the pause of the whole cluster', () => {
    const m = machine(
      {
        conditions: [
          { type: 'Paused', status: 'True', lastTransitionTime: ago(60) },
          falseCondition('InfrastructureReady', 'WaitingForBMC'),
        ],
      },
      { deletionTimestamp: undefined },
    );
    expect(brief(machineProblems(m, NOW))).toEqual(['info Paused']);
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
    const c = cluster();
    const spec = clusterProblems({ ...c, spec: { ...c.spec, paused: true } }, NOW);
    expect(brief(spec)).toEqual(['info Paused']);
    expect(spec[0].advice).toContain('nor on its machines');
    // The Paused condition of a Cluster does not tell the two apart.
    const annotated = clusterProblems(
      { ...c, metadata: { ...c.metadata, annotations: { 'cluster.x-k8s.io/paused': 'true' } } },
      NOW,
    );
    expect(annotated[0].advice).toContain('Beskar7 still acts on its machines');
  });

  const aged = (minutes: number, over: Parameters<typeof cluster>[0] = {}) => {
    const c = cluster(over);
    return { ...c, metadata: { ...c.metadata, creationTimestamp: ago(minutes) } };
  };

  it('reports infrastructure that does not get ready, with its reason', () => {
    const conditions = [falseCondition('InfrastructureReady', 'ControlPlaneEndpointNotSet')];
    expect(clusterProblems(aged(1, { status: { conditions } }), NOW)).toEqual([]);
    expect(brief(clusterProblems(aged(30, { status: { conditions } }), NOW))).toEqual([
      'warning ControlPlaneEndpointNotSet',
    ]);
  });

  it('reports a control plane that never comes up, unless there is no provider for it', () => {
    const status = { initialization: { infrastructureProvisioned: true } };
    expect(clusterProblems(aged(30, { status }), NOW)).toEqual([]);
    expect(brief(clusterProblems(aged(90, { status }), NOW))).toEqual([
      'warning ControlPlaneNotInitialized',
    ]);
    expect(clusterProblems(aged(90, { status, spec: {} }), NOW)).toEqual([]);
  });

  it('reports a cluster that lost availability', () => {
    const c = aged(900, {
      status: {
        conditions: [falseCondition('Available', 'NotAvailable')],
        initialization: { infrastructureProvisioned: true, controlPlaneInitialized: true },
      },
    });
    expect(brief(clusterProblems(c, NOW))).toEqual(['warning NotAvailable']);
  });

  const running = (conditions: Condition[]) =>
    aged(900, {
      status: {
        conditions,
        initialization: { infrastructureProvisioned: true, controlPlaneInitialized: true },
      },
    });

  it('gives workers the time of a run, after creation and after scaling out', () => {
    const initialized = (minutes: number): Condition => ({
      type: 'ControlPlaneInitialized',
      status: 'True',
      lastTransitionTime: ago(minutes),
    });
    const down = (minutes: number) => [
      falseCondition('Available', 'NotAvailable', minutes),
      falseCondition('WorkersAvailable', 'NotAvailable', minutes),
    ];
    expect(clusterProblems(running([initialized(20), ...down(800)]), NOW)).toEqual([]);
    expect(clusterProblems(running([initialized(800), ...down(20)]), NOW)).toEqual([]);
    expect(clusterProblems(running([initialized(800), ...down(60)]), NOW)).toHaveLength(1);
  });

  it('reports a lost control plane soon, even while workers are missing', () => {
    const c = running([
      falseCondition('Available', 'NotAvailable', 10),
      falseCondition('WorkersAvailable', 'NotAvailable', 1),
      falseCondition('ControlPlaneAvailable', 'NotAvailable', 10),
    ]);
    expect(clusterProblems(c, NOW)).toHaveLength(1);
  });

  it('names the Beskar7Cluster only when the cluster has one', () => {
    const other = { kind: 'OtherCluster', name: 'x' };
    const c = aged(30, { status: {}, spec: { infrastructureRef: other } });
    expect(clusterProblems(c, NOW)[0].advice).not.toContain('Beskar7Cluster');
    expect(clusterProblems(aged(30, { status: {} }), NOW)[0].advice).toContain('Beskar7Cluster');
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
    const c = cluster();
    expect(brief(capiMachineProblems(m(45), c, NOW))).toEqual(['warning NodeNotLinked']);
    expect(capiMachineProblems(m(5), c, NOW)).toEqual([]);
    expect(capiMachineProblems(m(45, 'node0'), c, NOW)).toEqual([]);
    // Guided single-node provisioning: no control plane provider, so Cluster
    // API never links the node, and the machine is healthy all the same.
    expect(capiMachineProblems(m(45), cluster({ spec: {} }), NOW)).toEqual([]);
    expect(capiMachineProblems(m(45), undefined, NOW)).toEqual([]);
  });

  it('reports a drain that does not finish, in Cluster API’s words', () => {
    const m = capiMachine('m0');
    const [p] = capiMachineProblems(
      {
        ...m,
        metadata: { ...m.metadata, deletionTimestamp: ago(30), finalizers: ['x/machine'] },
        status: {
          phase: 'Deleting',
          conditions: [{ type: 'Deleting', status: 'True', message: 'Drain not completed yet' }],
        },
      },
      cluster(),
      NOW,
    );
    expect(p.reason).toBe('DeletionPending');
    expect(p.message).toBe('Drain not completed yet · Held by finalizers: x/machine');
    expect(p.advice).toContain('drain');
  });
});

describe('findProblems', () => {
  it('finds nothing wrong with a healthy single-node cluster from guided provisioning', () => {
    const c = cluster({
      spec: {},
      status: { phase: 'Provisioned', initialization: { infrastructureProvisioned: true } },
    });
    const m = capiMachine('m0', {}, { cluster: 'prod', namespace: 'team-a' });
    const ps = findProblems(
      {
        hosts: [],
        machines: [b7machine({ name: 'm0', namespace: 'team-a' })],
        clusters: [{ ...c, metadata: { ...c.metadata, creationTimestamp: ago(9000) } }],
        capiMachines: [
          {
            ...m,
            status: {
              phase: 'Provisioned',
              conditions: [
                { type: 'InfrastructureReady', status: 'True', lastTransitionTime: ago(8000) },
              ],
            },
          },
        ],
      },
      NOW,
    );
    expect(ps).toEqual([]);
  });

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

describe('Beskar7 v0.17', () => {
  const free = (status: PhysicalHost['status'], policy?: string) => {
    const h = host(status);
    h.spec = { ...h.spec, consumerRef: undefined, inspection: { imageURL: 'http://i', policy } };
    return h;
  };
  const hook = (h: PhysicalHost) => {
    h.metadata.annotations = { [`${PRE_BOOT_HOOK_PREFIX}fabric`]: '' };
    return h;
  };

  it('reports a boot that a pre-boot hook holds for longer than a moment', () => {
    const held = (minutes: number) =>
      free({
        state: 'Cleaning',
        conditions: [
          falseCondition('InspectorBooted', 'WaitingForBootHook', minutes),
          falseCondition('HostCleaned', 'WaitingForBootHook', 500),
        ],
      });
    const [p, ...rest] = hostProblems(hook(held(30)), NOW);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ severity: 'warning', reason: 'WaitingForBootHook', since: ago(30) });
    expect(p.advice).toContain('pre-boot.hook');
    expect(hostProblems(hook(held(1)), NOW)).toEqual([]);
    // The hook is gone, and Beskar7 has not come round to it yet.
    expect(hostProblems(held(30), NOW)).toEqual([]);
  });

  it('mentions an inspection that waits for a hook, and a held machine', () => {
    const waits = free({
      state: 'Available',
      inspection: { message: 'Waiting for pre-boot hooks: fabric' },
    });
    expect(hostProblems(waits, NOW)).toEqual([]);
    expect(brief(hostProblems(hook(waits), NOW))).toEqual(['info WaitingForBootHook']);
    const m = machine({
      phase: 'Pending',
      conditions: [falseCondition('InfrastructureReady', 'WaitingForBootHook', 10)],
    });
    expect(brief(machineProblems(m, NOW))).toEqual(['warning WaitingForBootHook']);
  });

  it('reports a written server that does not boot, unless its BMC is the cause', () => {
    const off = falseCondition('InstalledOSBooted', 'WaitingForPowerOff', 30);
    expect(brief(hostProblems(host({ state: 'Deploying', conditions: [off] }), NOW))).toEqual([
      'warning WaitingForPowerOff',
    ]);
    const clearing = falseCondition('InstalledOSBooted', 'ClearingBootOverride', 30);
    const [p] = hostProblems(host({ state: 'Deploying', conditions: [clearing] }), NOW);
    expect(p.reason).toBe('ClearingBootOverride');
    expect(ADVICE['ClearingBootOverride']).toContain('network boot');
    const bmc = falseCondition('RedfishConnectionReady', 'BMCUnreachable');
    expect(brief(hostProblems(host({ state: 'Deploying', conditions: [off, bmc] }), NOW))).toEqual([
      'warning BMCUnreachable',
    ]);
  });

  it('warns of a failed inspection that keeps the host from being claimed', () => {
    const conditions = [falseCondition('HardwareInventoried', 'OnboardingTimedOut')];
    const at = (policy?: string) =>
      brief(hostProblems(free({ state: 'Available', conditions }, policy), NOW));
    expect(at('OnRegistration')).toEqual(['warning OnboardingTimedOut']);
    expect(at()).toEqual(['info OnboardingTimedOut']);
  });
});
