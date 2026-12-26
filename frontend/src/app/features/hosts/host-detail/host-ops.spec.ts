import type { PhysicalHost } from '../../../core/k8s';
import { PAUSED_ANNOTATION, PRE_BOOT_HOOK_PREFIX } from '../../../core/k8s';
import { poolLabel } from '../../pools/pool-view';
import { wipeAhead } from '../../../core/host-cleaning';
import {
  autoInspectBoots,
  availableOps,
  consequences,
  imageUrlProblem,
  opFacts,
  opsNote,
  resumeEndangers,
  withOp,
} from './host-ops';

function host(over: {
  state?: string;
  mode?: string;
  cleaned?: [string, string];
  claimed?: boolean;
  paused?: boolean;
  deleting?: boolean;
}): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: {
      name: 'cp0',
      namespace: 'hw',
      uid: 'u',
      resourceVersion: '1',
      annotations: { note: 'kept', ...(over.paused ? { [PAUSED_ANNOTATION]: '' } : {}) },
      ...(over.deleting ? { deletionTimestamp: '2026-01-01T00:00:00Z' } : {}),
    },
    spec: {
      redfishConnection: { address: 'https://bmc', credentialsSecretRef: 'bmc' },
      ...(over.mode ? { cleaning: { mode: over.mode, request: 'old' } } : {}),
      ...(over.claimed ? { consumerRef: { kind: 'Beskar7Machine', name: 'm0' } } : {}),
    },
    status: {
      state: over.state ?? 'Available',
      conditions: over.cleaned
        ? [{ type: 'HostCleaned', status: over.cleaned[0], reason: over.cleaned[1] }]
        : [],
    },
  } as PhysicalHost;
}
const failed = { state: 'Error', mode: 'Metadata', cleaned: ['False', 'CleaningFailed'] as const };
const held = () => host({ ...failed, cleaned: [...failed.cleaned] });

describe('inspecting a free host', () => {
  it('asks for one run with the chosen inspector and nothing else', () => {
    const next = withOp(host({}), 'inspect', 'r1', 'http://images/inspector');
    expect(next.spec?.inspection).toEqual({ imageURL: 'http://images/inspector', request: 'r1' });
    expect({ ...next.spec, inspection: undefined }).toEqual({
      ...host({}).spec,
      inspection: undefined,
    });
    expect(opFacts(next)).not.toBe(opFacts(host({})));
    expect(opsNote(next)).toContain('has not started');
  });

  it('says what happens to the power', () => {
    const at = (observedPowerState?: string) => {
      const h = host({});
      h.status = { ...h.status, observedPowerState };
      return consequences(h, 'inspect').join(' ');
    };
    expect(at('On')).toContain('restarts it without a shutdown');
    expect(at('Off')).toContain('turns the server on');
    expect(at('Off')).not.toContain('cuts off');
    expect(at()).toContain('If it is on');
    expect(at('Off')).toContain('forces the server off');
  });

  it('says that a wipe of a pool member would come first', () => {
    const h = host({ mode: 'Metadata' });
    expect(consequences(h, 'inspect').join(' ')).not.toContain('ignores this request');
    h.metadata.labels = { [poolLabel('rack-a')]: '' };
    expect(consequences(h, 'inspect').join(' ')).toContain('ignores this request');
  });

  it('says what pausing or deleting does to a run', () => {
    const running = host({ state: 'Onboarding' });
    expect(consequences(running, 'pause').join(' ')).toContain('not booted yet');
    running.status!.inspection = { startedAt: '2026-01-01T00:00:00Z' };
    expect(consequences(running, 'pause').join(' ')).toContain('stays on until you resume');
    expect(consequences(running, 'delete').join(' ')).toContain('may stay on');
  });

  it('refuses URLs Beskar7 refuses, and credentials in them', () => {
    expect(imageUrlProblem('http://192.0.2.1:8090/x')).toBeNull();
    for (const v of [
      '',
      'ftp://x',
      'http://a b',
      'x',
      'http://u:p@host/x',
      'http:///x',
      'http://a/%zz',
      'http://a/\u0007',
      'http://a/x?y=1',
      'http://a/x#y',
    ]) {
      expect(imageUrlProblem(v), v).not.toBeNull();
    }
  });
});

describe('resuming a host with an inspection', () => {
  it('says that the server is booted, and withdraws the confirmation when that changes', () => {
    const h = host({ paused: true });
    expect(consequences(h, 'resume')).toHaveLength(1);
    const facts = opFacts(h);
    h.spec!.inspection = { imageURL: 'http://images/inspector', request: 'r1' };
    expect(consequences(h, 'resume').join(' ')).toContain('boots the server into the inspector');
    expect(opFacts(h)).not.toBe(facts);
  });

  it('asks for the name unless nothing is wiped and no running server booted', () => {
    const h = host({ paused: true });
    expect(resumeEndangers(h)).toBe(false);
    h.spec!.inspection = { imageURL: 'http://images/inspector', request: 'r1' };
    expect(resumeEndangers(h)).toBe(true); // Nobody knows its power.
    h.status!.observedPowerState = 'Off';
    expect(resumeEndangers(h)).toBe(false);
  });
});

describe('host operations', () => {
  it('offers only what does something in the current state', () => {
    expect(availableOps(host({}))).toEqual(['pause', 'delete']);
    expect(availableOps(host({}), true)).toEqual(['inspect', 'pause', 'delete']);
    for (const h of [
      host({ claimed: true }),
      host({ state: 'Error' }),
      host({ state: 'Onboarding' }),
      host({ state: 'Cleaning' }),
      host({ paused: true }),
      host({ deleting: true }),
      withOp(host({}), 'inspect', 'r1', 'http://x'),
    ]) {
      expect(availableOps(h, true)).not.toContain('inspect');
    }
    expect(availableOps(held())).toEqual(['retry-clean', 'skip-clean', 'pause', 'delete']);
    expect(
      availableOps(
        host({ state: 'Cleaning', mode: 'Metadata', cleaned: ['False', 'CleaningInProgress'] }),
      ),
    ).toEqual(['skip-clean', 'pause', 'delete']);
    // Reported wiped: Beskar7 is about to make it Available.
    expect(
      availableOps(host({ state: 'Cleaning', mode: 'Metadata', cleaned: ['True', 'HostCleaned'] })),
    ).toEqual(['pause', 'delete']);
    // An Error that cleaning did not cause, or a claimed host, has no wipe to act on.
    expect(
      availableOps(
        host({ state: 'Error', mode: 'Metadata', cleaned: ['False', 'CleaningSkipped'] }),
      ),
    ).toEqual(['pause', 'delete']);
    expect(
      availableOps(host({ ...failed, cleaned: ['False', 'CleaningFailed'], claimed: true })),
    ).toEqual(['pause', 'delete']);
    expect(availableOps(host({ deleting: true }))).toEqual([]);
  });

  it('offers nothing but resume on a paused host, which Beskar7 would not delete', () => {
    const h = host({ paused: true });
    expect(availableOps(h)).toEqual(['resume']);
    expect(opsNote(h)).toContain('until it is resumed');
    expect(opsNote(host({ paused: true, deleting: true }))).toContain('does not finish');
  });

  it('explains a skip that waits for the BMC', () => {
    const h = held();
    h.spec!.cleaning!.mode = 'Disabled';
    expect(availableOps(h)).toEqual(['pause', 'delete']);
    expect(opsNote(h)).toContain('as soon as its BMC answers');
  });

  it('changes only the field of the operation', () => {
    const h = held();
    const before = structuredClone(h);
    expect(withOp(h, 'retry-clean', 'new').spec).toEqual({
      ...h.spec,
      cleaning: { mode: 'Metadata', request: 'new' },
    });
    expect(withOp(h, 'skip-clean', 'new').spec?.cleaning).toEqual({
      mode: 'Disabled',
      request: 'old',
    });
    const paused = withOp(h, 'pause', '');
    expect(paused.metadata.annotations).toEqual({ note: 'kept', [PAUSED_ANNOTATION]: 'true' });
    expect(withOp(paused, 'resume', '').metadata.annotations).toEqual({ note: 'kept' });
    expect(h).toEqual(before);
  });

  it('says what deleting a claimed host leaves behind', () => {
    const claimed = consequences(host({ state: 'Ready', claimed: true }), 'delete').join(' ');
    expect(claimed).toContain('keeps running');
    expect(claimed).toContain('hw/m0');
    expect(claimed).toContain('overwrite');
    const free = consequences(host({}), 'delete').join(' ');
    expect(free).toContain('Nothing is sent to its BMC');
    expect(free).toContain('Secret bmc stays');
  });

  it('warns that resuming can wipe', () => {
    expect(
      consequences(host({ state: 'Ready', mode: 'Metadata', paused: true }), 'resume'),
    ).toHaveLength(2);
    expect(
      consequences(
        host({ state: 'Ready', mode: 'Metadata', paused: true, claimed: true }),
        'resume',
      ),
    ).toHaveLength(1);
  });

  it('knows when Beskar7 would wipe, as releasedForCleaning does', () => {
    const h = (state: string, extra: object = {}) => host({ state, mode: 'Metadata', ...extra });
    expect(wipeAhead(h('Ready'))).toBe('yes');
    expect(wipeAhead(h('Ready', { claimed: true }))).toBe('no');
    expect(wipeAhead(host({ state: 'Ready' }))).toBe('no');
    expect(wipeAhead(held())).toBe('yes'); // a retry Beskar7 has not seen
    const seen = held();
    seen.status!.cleaning = { observedRequest: 'old' };
    expect(wipeAhead(seen)).toBe('no');
    // Released while paused, after a failed run: the claim marker is still there.
    const released = h('Error');
    released.status!.conditions = [
      { type: 'HostAvailable', status: 'False', reason: 'HostClaimed' },
    ] as never;
    expect(wipeAhead(released)).toBe('yes');
    // An Available host is wiped only as a pool member without a wipe behind it.
    expect(wipeAhead(h('Available'))).toBe('no');
    const member = h('Available');
    member.metadata.labels = { [poolLabel('rack-a')]: '' };
    expect(wipeAhead(member)).toBe('maybe');
    // Any other state leads there by itself, such as Error after a failed BMC contact.
    for (const state of ['Error', 'Enrolling', 'Onboarding', 'Unknown']) {
      const on = h(state);
      on.metadata.labels = member.metadata.labels;
      expect(wipeAhead(on)).toBe('maybe');
    }
    seen.metadata.labels = member.metadata.labels;
    expect(wipeAhead(seen)).toBe('no'); // held after a failed wipe
    const wiped = h('Available', { cleaned: ['True', 'HostCleaned'] });
    wiped.metadata.labels = member.metadata.labels;
    expect(wipeAhead(wiped)).toBe('no');
    // Waiting to boot, booted, reported.
    const waiting = h('Cleaning', { cleaned: ['False', 'CleaningPending'] });
    expect(wipeAhead(waiting)).toBe('yes');
    waiting.status!.cleaning = { startedAt: '2026-01-01T00:00:00Z' };
    expect(wipeAhead(waiting)).toBe('no');
    expect(wipeAhead(h('Cleaning', { cleaned: ['True', 'HostCleaned'] }))).toBe('no');
  });

  it('tells what skipping means for a pool member and for a booted run', () => {
    const plain = consequences(held(), 'skip-clean').join(' ');
    expect(plain).not.toContain('pool');
    const h = held();
    h.metadata.labels = { [poolLabel('rack-a')]: '' };
    h.status!.cleaning = { startedAt: '2026-01-01T00:00:00Z' };
    const text = consequences(h, 'skip-clean').join(' ');
    expect(text).toContain('through a pool (rack-a) do not get it');
    expect(text).toContain('wipes a host in a pool at once');
    expect(text).toContain('forces the server off');
  });

  it('ignores changes that do not matter to a confirmation', () => {
    const a = host({});
    const b = host({});
    b.metadata.resourceVersion = '2';
    b.status!.observedPowerState = 'On';
    expect(opFacts(b)).toBe(opFacts(a));
    expect(opFacts(host({ claimed: true }))).not.toBe(opFacts(a));
    expect(opFacts(host({ state: 'InUse' }))).not.toBe(opFacts(a));
  });
});

describe('Beskar7 v0.17', () => {
  const auto = (h: PhysicalHost, status: PhysicalHost['status'] = {}) => {
    h.spec = { ...h.spec, inspection: { imageURL: 'http://images/i', policy: 'OnRegistration' } };
    h.status = { ...h.status, ...status };
    return h;
  };
  const hook = (h: PhysicalHost) => {
    h.metadata.annotations = { ...h.metadata.annotations, [PRE_BOOT_HOOK_PREFIX + 'fabric']: '' };
    return h;
  };

  it('explains an inspection that the policy asks for, and offers no second one', () => {
    const h = auto(host({}));
    expect(availableOps(h, true)).not.toContain('inspect');
    expect(opsNote(h)).toContain('OnRegistration');
    expect(opsNote(h)).toContain('stop automatic inspection');
    expect(opsNote(h)).not.toContain('YAML');
    const waiting = { inspection: { message: 'Waiting for a free onboarding slot (5/5 running)' } };
    expect(opsNote(auto(host({}), waiting))).toContain('limits how many');
    expect(opsNote(hook(auto(host({}))))).toContain('fabric');
  });

  it('offers a new inspection after one that failed, and keeps the policy', () => {
    const h = auto(host({}), { inspection: { runID: 'r', phase: 'Timeout' } });
    expect(availableOps(h, true)).toContain('inspect');
    expect(opsNote(h)).toContain('No machine can claim this host');
    expect(withOp(h, 'inspect', 'r1', 'http://b').spec?.inspection?.policy).toBe('OnRegistration');
  });

  it('withdraws a confirmation when a hook or the policy changes', () => {
    expect(opFacts(hook(host({})))).not.toBe(opFacts(host({})));
    expect(opFacts(auto(host({})))).not.toBe(opFacts(host({})));
    expect(consequences(hook(host({})), 'inspect').join(' ')).toContain('fabric');
  });

  it('names who holds a boot', () => {
    const h = hook(host({ state: 'Cleaning', cleaned: ['False', 'WaitingForBootHook'] }));
    h.spec!.cleaning = { mode: 'Metadata' };
    expect(opsNote(h)).toContain('fabric');
    // The wipe comes before the inspection that the policy asks for.
    expect(opsNote(auto(h))).toContain('wipe its disk metadata');
    expect(consequences(hook(held()), 'retry-clean').join(' ')).toContain('fabric');
  });

  it('says that an inspection follows a retried or skipped wipe', () => {
    expect(consequences(auto(held()), 'skip-clean').join(' ')).toContain('OnRegistration');
    expect(consequences(auto(held()), 'retry-clean').join(' ')).toContain('OnRegistration');
    expect(consequences(held(), 'skip-clean').join(' ')).not.toContain('OnRegistration');
  });

  it('offers to turn automatic inspection on or off', () => {
    expect(availableOps(host({}), true)).not.toContain('auto-inspect');
    expect(availableOps(host({}), true, true)).toContain('auto-inspect');
    // Turning it off does not depend on what is known about the version.
    expect(availableOps(auto(host({})))).toContain('stop-auto-inspect');
    expect(availableOps(auto(host({})), true, true)).not.toContain('auto-inspect');
    expect(availableOps(auto(host({ paused: true })), true, true)).toEqual(['resume']);
  });

  it('says what a failed inspection costs a host with the policy', () => {
    expect(consequences(auto(host({})), 'inspect').join(' ')).toContain('no longer counts');
    expect(consequences(host({}), 'inspect').join(' ')).not.toContain('no longer counts');
  });

  it('changes only the policy and the inspector', () => {
    const h = host({});
    h.spec!.inspection = { imageURL: 'http://a', request: 'old' };
    const on = withOp(h, 'auto-inspect', 'r', 'http://b');
    expect(on.spec?.inspection).toEqual({
      imageURL: 'http://b',
      request: 'old',
      policy: 'OnRegistration',
    });
    const off = withOp(on, 'stop-auto-inspect', 'r');
    expect(off.spec?.inspection).toEqual({ ...on.spec?.inspection, policy: 'OnDemand' });
    expect(opFacts(off)).not.toBe(opFacts(on));
  });

  it('says when automatic inspection boots the server', () => {
    const text = (h: PhysicalHost) => consequences(h, 'auto-inspect').join(' ');
    expect(text(host({}))).toContain('at once');
    expect(autoInspectBoots(host({}))).toBe(true);
    const off = host({});
    off.status!.observedPowerState = 'Off';
    expect(autoInspectBoots(off)).toBe(false);
    expect(text(hook(host({})))).toContain('fabric');

    const claimed = host({ state: 'Ready', claimed: true });
    expect(text(claimed)).toContain('Once it is released');
    expect(autoInspectBoots(claimed)).toBe(false);
    claimed.status!.inspection = { runID: 'r' };
    expect(text(claimed)).toContain('by itself only after a wipe');
    claimed.status!.conditions = [{ type: 'HardwareInventoried', status: 'True' }];
    expect(text(claimed)).toContain('If it is wiped after its release');
    expect(text(held())).toContain('Once it is Available');
    // Beskar7 v0.16 did not clear the last run when the wipe began.
    const upgraded = held();
    upgraded.status!.inspection = { runID: 'r' };
    expect(text(upgraded)).toContain('If the wipe is skipped instead');

    const ran = host({ cleaned: ['True', 'CleaningSucceeded'] });
    ran.status!.inspection = { runID: 'r' };
    expect(text(ran)).toContain('no report that counts now');
    expect(autoInspectBoots(ran)).toBe(false);
    ran.status!.conditions = [{ type: 'HardwareInventoried', status: 'True' }];
    expect(text(ran)).toContain('machines can still claim it');
    const running = host({ state: 'Onboarding' });
    running.status!.inspection = { runID: 'r' };
    expect(text(running)).toContain('is running goes on');
  });

  it('says what stopping automatic inspection opens and leaves', () => {
    const text = (h: PhysicalHost) => consequences(h, 'stop-auto-inspect').join(' ');
    expect(text(auto(host({})))).toContain('still pass it over');
    // An earlier report is kept when a later run fails, and matchAt: Claim uses it.
    const kept = auto(host({}), { inspection: { runID: 'r' }, inspectionReport: {} });
    expect(text(kept)).toContain('by its earlier report');
    expect(text(kept)).not.toContain('pass it over');
    expect(text(auto(host({ state: 'Ready', claimed: true })))).toContain(
      'Once the host is released',
    );
    const reported = auto(host({}), {
      inspection: { runID: 'r' },
      conditions: [{ type: 'HardwareInventoried', status: 'True' }],
    });
    expect(text(reported)).toContain('after a later wipe');
    const asked = auto(host({}));
    asked.spec!.inspection!.request = 'new';
    expect(text(asked)).toContain('still starts it');
    expect(opsNote(asked)).toContain('spec.inspection.request');
    expect(text(asked)).toContain('unless that inspection brings one');
    const running = auto(host({ state: 'Onboarding' }));
    expect(text(running)).toContain('goes on');
    expect(text(running)).toContain('unless that inspection brings one');
    running.status!.inspectionReport = {};
    expect(text(running)).toContain('until that inspection brings a new one');
    expect(text(auto(host({})))).not.toContain('that inspection');
  });
});
