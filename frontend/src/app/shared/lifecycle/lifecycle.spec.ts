import type { Beskar7Machine, Condition, PhysicalHost } from '../../core/k8s';
import { type LifecycleStep, hostLifecycle, machineLifecycle } from './lifecycle';

const T = (min: number) => new Date(Date.UTC(2026, 11, 11, 10, min)).toISOString();

function cond(
  type: string,
  status: Condition['status'],
  at: string,
  reason = '',
  message = '',
): Condition {
  return { type, status, lastTransitionTime: at, reason, message };
}

function machine(
  phase: string,
  conditions: Condition[],
  extra: Partial<Beskar7Machine['status']> = {},
): Beskar7Machine {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'Beskar7Machine',
    metadata: { name: 'cp-0', namespace: 'team-a', uid: 'u', resourceVersion: '1' },
    spec: { providerID: 'b7://hw/node-1', hardwareRequirements: { minCPUCores: 4 } },
    status: { phase, conditions, ...extra },
  };
}

function host(status: PhysicalHost['status'], claimed = true): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name: 'node-1', namespace: 'hw', uid: 'h', resourceVersion: '1' },
    spec: claimed ? { consumerRef: { name: 'cp-0', namespace: 'team-a' } } : {},
    status,
  };
}

const states = (s: LifecycleStep[]) => Object.fromEntries(s.map((x) => [x.id, x.state]));
const at = (s: LifecycleStep[], id: string) => s.find((x) => x.id === id)?.at;
const detail = (s: LifecycleStep[], id: string) => s.find((x) => x.id === id)?.detail;

const claimedC = cond('PhysicalHostAssociated', 'True', T(1));
const bootC = cond('BootstrapDataReady', 'True', T(2));

describe('machineLifecycle', () => {
  it('waits for a host, with the reason, and invents no times', () => {
    const s = machineLifecycle(
      machine('Pending', [
        cond(
          'PhysicalHostAssociated',
          'False',
          T(0),
          'NoMatchingPhysicalHost',
          'no Available host',
        ),
      ]),
    );
    expect(states(s)).toEqual({
      claim: 'current',
      bootstrap: 'pending',
      inspect: 'pending',
      hardware: 'pending',
      deploy: 'pending',
      ready: 'pending',
    });
    expect(detail(s, 'claim')).toBe('NoMatchingPhysicalHost: no Available host');
    expect(s.every((x) => x.at === undefined)).toBe(true);
  });

  it('shows the running inspection from the host’s start time', () => {
    const s = machineLifecycle(
      machine('Inspecting', [claimedC, bootC]),
      host({ state: 'Inspecting', inspectionPhase: 'Booting', inspectionTimestamp: T(3) }),
    );
    expect(states(s)).toMatchObject({
      claim: 'done',
      bootstrap: 'done',
      inspect: 'current',
      hardware: 'pending',
    });
    expect(at(s, 'claim')).toBe(T(1));
    expect(at(s, 'inspect')).toBe(T(3));
    expect(detail(s, 'claim')).toBe('Claimed hw/node-1.');
    expect(detail(s, 'inspect')).toContain('phase Booting');
  });

  it('shows deployment in progress, with inspection and the hardware check done', () => {
    const s = machineLifecycle(
      machine('Provisioning', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(3), 'PhysicalHostNotReady'),
      ]),
      host({
        state: 'Deploying',
        inspectionPhase: 'Complete',
        inspectionTimestamp: T(3),
        deployingTimestamp: T(8),
        conditions: [cond('HostInspected', 'True', T(8))],
      }),
    );
    expect(states(s)).toMatchObject({
      inspect: 'done',
      hardware: 'done',
      deploy: 'current',
      ready: 'pending',
    });
    expect(at(s, 'inspect')).toBe(T(8));
    expect(at(s, 'hardware')).toBe(T(8));
    expect(at(s, 'deploy')).toBe(T(8));
  });

  it('marks a provisioned machine ready, with the node step when reported', () => {
    const s = machineLifecycle(
      machine(
        'Provisioned',
        [
          claimedC,
          bootC,
          cond('InfrastructureReady', 'True', T(20), 'Provisioned'),
          cond('NodeProviderIDReady', 'False', T(20), 'NodeNotFound', 'no node yet'),
        ],
        { ready: true },
      ),
      host({
        state: 'Ready',
        conditions: [cond('HostInspected', 'True', T(8))],
        deployingTimestamp: T(8),
      }),
    );
    expect(states(s)).toEqual({
      claim: 'done',
      bootstrap: 'done',
      inspect: 'done',
      hardware: 'done',
      deploy: 'done',
      ready: 'done',
      node: 'current',
    });
    expect(at(s, 'deploy')).toBe(T(20));
    expect(at(s, 'ready')).toBe(T(20));
    expect(detail(s, 'ready')).toContain('b7://hw/node-1');
    expect(detail(s, 'node')).toBe('NodeNotFound: no node yet');
  });

  it('puts a terminal failure on the step it belongs to', () => {
    const hw = machineLifecycle(
      machine('Failed', [
        claimedC,
        bootC,
        // Already False since the claim: the failure keeps that transition time.
        cond('InfrastructureReady', 'False', T(1), 'HardwareRequirementsNotMet', '2 cores < 4'),
      ]),
      host({ state: 'Inspecting', inspectionPhase: 'Complete', inspectionTimestamp: T(3) }),
    );
    expect(states(hw)).toEqual({
      claim: 'done',
      bootstrap: 'done',
      inspect: 'done',
      hardware: 'failed',
      deploy: 'pending',
      ready: 'pending',
    });
    // Beskar7 records no failure time, and the claim time is not one.
    expect(at(hw, 'hardware')).toBeUndefined();
    expect(detail(hw, 'hardware')).toBe('HardwareRequirementsNotMet: 2 cores < 4');

    const deploy = machineLifecycle(
      machine('Failed', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(1), 'DeploymentTimedOut', 'over 20m'),
      ]),
      host({ state: 'Deploying', inspectionPhase: 'Complete', deployingTimestamp: T(8) }),
    );
    expect(states(deploy)).toMatchObject({ hardware: 'done', deploy: 'failed', ready: 'pending' });
    expect(at(deploy, 'deploy')).toBeUndefined();

    const inspect = machineLifecycle(
      machine('Failed', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(1), 'InspectionTimedOut'),
      ]),
    );
    expect(states(inspect)).toMatchObject({
      claim: 'done',
      inspect: 'failed',
      hardware: 'pending',
    });
  });

  it('fails the furthest step reached for a reason Forge does not know', () => {
    const s = machineLifecycle(
      machine('Failed', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(1), 'SomethingNew', 'boom'),
      ]),
      host({
        state: 'Error',
        inspectionTimestamp: T(3),
        deployingTimestamp: T(8),
        inspectionPhase: 'Complete',
      }),
    );
    expect(states(s)).toMatchObject({
      inspect: 'done',
      hardware: 'done',
      deploy: 'failed',
      ready: 'pending',
    });
    expect(detail(s, 'deploy')).toBe('SomethingNew: boom');
    expect(s.some((x) => x.state === 'current')).toBe(false);

    // Without the host: never fail a step the machine's conditions show done.
    const hidden = machineLifecycle(
      machine('Failed', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(1), 'SomethingNew'),
      ]),
    );
    expect(states(hidden)).toMatchObject({ claim: 'done', bootstrap: 'done', inspect: 'failed' });

    const early = machineLifecycle(machine('Failed', []));
    expect(states(early)['claim']).toBe('failed');
  });

  it('shows what the machine waits for on the running step', () => {
    const digest = machineLifecycle(
      machine('Pending', [
        cond(
          'InfrastructureReady',
          'False',
          T(0),
          'WaitingForTargetImageDigest',
          'digest URL unreachable',
        ),
      ]),
    );
    expect(states(digest)['claim']).toBe('current');
    expect(digest[0].note).toBe('WaitingForTargetImageDigest: digest URL unreachable');

    const bmc = machineLifecycle(
      machine('Inspecting', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(1), 'WaitingForBMC', 'down'),
      ]),
      host({ state: 'Error', inspectionPhase: 'Booting', inspectionTimestamp: T(3) }),
    );
    expect(states(bmc)['inspect']).toBe('current');
    expect(bmc.find((x) => x.id === 'inspect')?.note).toBe('WaitingForBMC: down');
    expect(bmc.filter((x) => x.note)).toHaveLength(1);

    // Deleted while waiting: the hold-up no longer applies.
    const gone = machine('Inspecting', [
      claimedC,
      bootC,
      cond('InfrastructureReady', 'False', T(1), 'WaitingForBMC', 'down'),
    ]);
    gone.metadata.deletionTimestamp = T(40);
    expect(machineLifecycle(gone).some((x) => x.note)).toBe(false);

    // The generic claimed-not-provisioned reason is not a hold-up.
    const plain = machineLifecycle(
      machine('Inspecting', [
        claimedC,
        bootC,
        cond('InfrastructureReady', 'False', T(1), 'PhysicalHostNotReady'),
      ]),
    );
    expect(plain.some((x) => x.note)).toBe(false);
  });

  it('says whether each time is a start or a finish', () => {
    const s = machineLifecycle(
      machine('Inspecting', [claimedC, bootC]),
      host({ state: 'Inspecting', inspectionPhase: 'InProgress', inspectionTimestamp: T(3) }),
    );
    expect(s.find((x) => x.id === 'claim')).toMatchObject({ at: T(1), atKind: 'finished' });
    expect(s.find((x) => x.id === 'inspect')).toMatchObject({ at: T(3), atKind: 'started' });
  });

  it('does not take a report kept from an earlier claim as this run’s', () => {
    const s = machineLifecycle(
      machine('Inspecting', [claimedC, bootC]),
      host({
        state: 'Inspecting',
        inspectionPhase: 'Booting',
        inspectionTimestamp: T(3),
        inspectionReport: { timestamp: T(-600) } as never,
        conditions: [cond('HostInspected', 'False', T(1), 'HostReleased')],
      }),
    );
    expect(states(s)['inspect']).toBe('current');
    expect(at(s, 'inspect')).toBe(T(3));
  });

  it('adds the release step while the machine is deleted', () => {
    const m = machine('Provisioned', [claimedC, bootC], { ready: true });
    m.metadata.deletionTimestamp = T(40);
    const s = machineLifecycle(m);
    expect(s.at(-1)).toMatchObject({ id: 'release', state: 'current', at: T(40) });
    expect(s.at(-1)!.detail).toContain('then wipes');

    // Deleted mid-run: the unfinished step is not reached, and only release runs.
    const mid = machine('Provisioning', [claimedC, bootC]);
    mid.metadata.deletionTimestamp = T(40);
    const s2 = machineLifecycle(
      mid,
      host({ state: 'Deploying', inspectionPhase: 'Complete', deployingTimestamp: T(8) }),
    );
    expect(s2.filter((x) => x.state === 'current').map((x) => x.id)).toEqual(['release']);
    expect(s2.find((x) => x.id === 'deploy')?.state).toBe('pending');
    expect(at(s2, 'deploy')).toBeUndefined();
  });
});

describe('final failures of Generic machines', () => {
  it('fail the step they belong to', () => {
    for (const [reason, step] of [
      ['InvalidMachineHostname', 'claim'],
      ['BootstrapFormatUnsupported', 'bootstrap'],
      ['InspectorContractUnsupported', 'inspect'],
    ]) {
      const s = machineLifecycle(
        machine('Failed', [cond('InfrastructureReady', 'False', T(1), reason, 'why')]),
      );
      expect(states(s)[step], reason).toBe('failed');
    }
  });
});

describe('hostLifecycle', () => {
  it('is empty for an Available host with no run', () => {
    expect(hostLifecycle(host({ state: 'Available' }, false))).toEqual([]);
  });

  it('follows a claimed host through inspection and deployment', () => {
    const s = hostLifecycle(
      host({
        state: 'Deploying',
        inspectionPhase: 'Complete',
        inspectionTimestamp: T(3),
        deployingTimestamp: T(8),
        conditions: [cond('HostInspected', 'True', T(8))],
      }),
    );
    expect(states(s)).toEqual({ claim: 'done', inspect: 'done', deploy: 'current' });
    expect(at(s, 'inspect')).toBe(T(8));
    expect(at(s, 'deploy')).toBe(T(8));
  });

  it('follows an inspection before a claim', () => {
    const run = (
      state: string,
      inspection: NonNullable<PhysicalHost['status']>['inspection'],
      conditions: Condition[] = [],
    ) => hostLifecycle(host({ state, inspection, conditions }, false))[0];
    expect(run('Onboarding', { phase: 'Pending' })).toMatchObject({
      id: 'onboard',
      state: 'current',
    });
    expect(run('Onboarding', { phase: 'Booting', startedAt: T(1) })).toMatchObject({
      state: 'current',
      at: T(1),
      atKind: 'started',
    });
    const done = { phase: 'Complete', startedAt: T(1), completedAt: T(4), message: 'Applied' };
    expect(run('Available', done)).toMatchObject({ state: 'done', at: T(4), atKind: 'finished' });
    expect(run('Available', done).note).toBeUndefined();
    expect(
      run('Available', done, [cond('HardwareInventoried', 'False', T(9), 'ReportCleared')]).detail,
    ).toContain('cleared');
    expect(
      run('Available', { phase: 'Timeout', completedAt: T(9), message: 'no report' }),
    ).toMatchObject({ state: 'failed', detail: 'The run timed out.', note: 'no report' });
    // A request that was only ignored is no run.
    expect(run('Available', { observedRequest: 'r', message: 'Ignored' })).toBeUndefined();
    // A claimed host shows its claim's run.
    expect(hostLifecycle(host({ state: 'InUse', inspection: done })).map((x) => x.id)).toEqual([
      'claim',
    ]);
  });

  it('reports a failed run and a cleaning run', () => {
    const failed = hostLifecycle(
      host({
        state: 'Error',
        errorMessage: 'inspector reported deploy failure: digest mismatch',
        inspectionPhase: 'Complete',
        deployingTimestamp: T(8),
      }),
    );
    expect(states(failed)['deploy']).toBe('failed');
    expect(failed.find((x) => x.id === 'deploy')?.detail).toBe('digest mismatch');
    expect(at(failed, 'deploy')).toBeUndefined();

    // Error from a BMC outage holds the run; it is not the run's outcome.
    const outage = hostLifecycle(
      host({
        state: 'Error',
        errorMessage: 'Redfish connection failed',
        inspectionPhase: 'Booting',
        inspectionTimestamp: T(3),
        deployingTimestamp: undefined,
      }),
    );
    expect(states(outage)).toEqual({ claim: 'done', inspect: 'current' });
    expect(outage.find((x) => x.id === 'inspect')?.note).toBe('Redfish connection failed');
    const outageDeploy = hostLifecycle(
      host({
        state: 'Error',
        errorMessage: 'Redfish connection failed',
        inspectionPhase: 'Complete',
        deployingTimestamp: T(8),
      }),
    );
    expect(states(outageDeploy)['deploy']).toBe('current');

    const cleaning = hostLifecycle(
      host({ state: 'Cleaning', cleaning: { startedAt: T(50) } }, false),
    );
    expect(cleaning).toEqual([
      expect.objectContaining({ id: 'clean', state: 'current', at: T(50) }),
    ]);

    const cleaned = hostLifecycle(
      host(
        { state: 'Available', conditions: [cond('HostCleaned', 'True', T(55), 'Cleaned')] },
        false,
      ),
    );
    expect(cleaned).toEqual([expect.objectContaining({ id: 'clean', state: 'done', at: T(55) })]);

    // Skipped cleaning is neither pending nor failed, even if the host later errs.
    for (const st of ['Available', 'Error']) {
      const skipped = hostLifecycle(
        host(
          {
            state: st,
            conditions: [cond('HostCleaned', 'False', T(55), 'CleaningSkipped', 'mode Disabled')],
          },
          false,
        ),
      );
      expect(skipped).toEqual([expect.objectContaining({ id: 'clean', state: 'skipped' })]);
      expect(at(skipped, 'clean')).toBeUndefined();
    }
    const timedOut = hostLifecycle(
      host(
        { state: 'Error', conditions: [cond('HostCleaned', 'False', T(55), 'CleaningTimedOut')] },
        false,
      ),
    );
    expect(states(timedOut)['clean']).toBe('failed');

    const unconfigured = hostLifecycle(
      host(
        {
          state: 'Cleaning',
          conditions: [cond('HostCleaned', 'False', T(50), 'CleaningNotConfigured', 'no image')],
        },
        false,
      ),
    );
    expect(unconfigured[0]).toMatchObject({
      state: 'current',
      note: 'CleaningNotConfigured: no image',
    });
  });
});

describe('a first boot started by Beskar7 (v0.17)', () => {
  const written = (status: Condition['status'], reason: string, message = '') =>
    host({
      state: status === 'True' ? 'Ready' : 'Deploying',
      inspectionPhase: 'Complete',
      inspectionTimestamp: T(3),
      deployingTimestamp: T(8),
      conditions: [cond('InstalledOSBooted', status, T(12), reason, message)],
    });
  const waiting = [claimedC, bootC, cond('InfrastructureReady', 'False', T(3), 'NotReady')];

  it('is a step of its own once the image is written', () => {
    const h = written('False', 'WaitingForBootHook', 'Boot held by fabric');
    for (const s of [machineLifecycle(machine('Provisioning', waiting), h), hostLifecycle(h)]) {
      expect(states(s)).toMatchObject({ deploy: 'done', firstboot: 'current' });
      expect(at(s, 'deploy')).toBe(T(12));
      expect(s.find((x) => x.id === 'firstboot')?.note).toContain('fabric');
    }
    const ready = machineLifecycle(machine('Provisioning', waiting), h).find(
      (x) => x.id === 'ready',
    );
    expect(ready?.detail).toBe('Set once the host is Ready.');
  });

  it('is done with the machine, and its time is not taken for that of the image', () => {
    const h = written('True', 'InstalledOSBooted');
    const ready = [claimedC, bootC, cond('InfrastructureReady', 'True', T(13))];
    const s = machineLifecycle(machine('Provisioned', ready, { ready: true }), h);
    expect(states(s)).toMatchObject({ deploy: 'done', firstboot: 'done', ready: 'done' });
    expect(at(s, 'firstboot')).toBe(T(12));
    expect(at(s, 'deploy')).toBeUndefined();
    expect(at(hostLifecycle(h), 'deploy')).toBeUndefined();
  });

  it('does not appear with an older inspector', () => {
    const h = host({ state: 'Deploying', deployingTimestamp: T(8) });
    expect(states(machineLifecycle(machine('Provisioning', waiting), h))).not.toHaveProperty(
      'firstboot',
    );
  });
});

describe('a boot held by a pre-boot hook (v0.17)', () => {
  it('is named before the inspection of a claimed host', () => {
    const held = cond('InfrastructureReady', 'False', T(3), 'WaitingForBootHook', 'by fabric');
    const s = machineLifecycle(
      machine('Pending', [claimedC, bootC, held]),
      host({ state: 'InUse' }),
    );
    expect(s.find((x) => x.id === 'inspect')?.note).toBe('WaitingForBootHook: by fabric');
    const deleted = machine('Pending', [claimedC, bootC, held]);
    deleted.metadata.deletionTimestamp = T(5);
    const d = machineLifecycle(deleted, host({ state: 'InUse' }));
    expect(d.every((x) => x.note === undefined)).toBe(true);
  });

  it('is named on an inspection before a claim', () => {
    const c = cond('HardwareInventoried', 'False', T(3), 'WaitingForBootHook', 'by fabric');
    const s = hostLifecycle(
      host({ state: 'Onboarding', inspection: { phase: 'Pending' }, conditions: [c] }, false),
    );
    expect(s.find((x) => x.id === 'onboard')?.note).toContain('by fabric');
  });
});

describe('an inspection that waits after one that failed (v0.17)', () => {
  it('does not give the wait as the reason of the failure', () => {
    const at = (conditions: Condition[]) =>
      hostLifecycle(
        host(
          {
            state: 'Available',
            inspection: { phase: 'Timeout', message: 'Waiting for a free onboarding slot (5/5)' },
            conditions,
          },
          false,
        ),
      ).find((x) => x.id === 'onboard');
    expect(at([])?.note).toBeUndefined();
    const why = cond('HardwareInventoried', 'False', T(3), 'OnboardingTimedOut', 'no report');
    expect(at([why])?.note).toBe('no report');
  });
});
