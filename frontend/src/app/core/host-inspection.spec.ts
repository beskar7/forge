import { physicalHost } from '../../testing/fixtures';
import { bootWarnings, holdEnded, holdNow, inspectionStarted } from './host-inspection';
import { type KubeObject, PAUSED_ANNOTATION, PRE_BOOT_HOOK_PREFIX, type PhysicalHost } from './k8s';

const IMAGE = 'http://images.example.test/inspector';

function host(
  state: string,
  request = '',
  status: Partial<NonNullable<PhysicalHost['status']>> = {},
): PhysicalHost {
  const h = physicalHost('cp0', { status: { state, ...status } });
  h.spec = {
    ...h.spec,
    consumerRef: undefined,
    ...(request ? { inspection: { imageURL: IMAGE, request } } : {}),
  };
  return h;
}

describe('inspectionStarted', () => {
  it('warns that a new request boots an available host and turns it off', () => {
    const w = inspectionStarted(host('Available'), host('Available', 'r1'));
    expect(w).toContain('at once');
    expect(w).toContain('restarting it if it is on');
    expect(w).toContain('forces it off');
  });

  it('says a request on a host that is not available waits for it', () => {
    expect(inspectionStarted(host('Error'), host('Error', 'r1'))).toContain('is Available');
    // A manifest with a request, applied where the host does not exist.
    const created = { ...host('', 'r1'), status: undefined };
    expect(inspectionStarted(null, created)).toContain('is Available');
  });

  it('is silent when no run starts', () => {
    const seen = { inspection: { observedRequest: 'r1' } };
    expect(
      inspectionStarted(host('Available', '', seen), host('Available', 'r1', seen)),
    ).toBeNull();
    // Already pending before the edit.
    expect(inspectionStarted(host('Error', 'r1'), host('Error', 'r1'))).toBeNull();
    for (const state of ['Onboarding', 'Cleaning']) {
      expect(inspectionStarted(host(state), host(state, 'r1')), state).toBeNull();
    }
    const claimed = host('Available', 'r1');
    claimed.spec!.consumerRef = { name: 'm0' };
    expect(inspectionStarted(host('Available'), claimed)).toBeNull();
    const held = {
      conditions: [{ type: 'HostCleaned', status: 'False' as const, reason: 'CleaningFailed' }],
    };
    expect(inspectionStarted(host('Error', '', held), host('Error', 'r1', held))).toBeNull();
  });

  it('warns when the edit resumes a paused host with a pending request', () => {
    const paused = host('Available', 'r1');
    paused.metadata.annotations = { [PAUSED_ANNOTATION]: 'true' };
    expect(inspectionStarted(host('Available'), paused)).toBeNull();
    expect(inspectionStarted(paused, host('Available', 'r1'))).toContain('boots the server');
  });
});

describe('inspectionStarted, with cleaning on', () => {
  it('promises no inspection to a released host that is wiped first', () => {
    const released = host('InUse', 'r1');
    released.spec!.cleaning = { mode: 'Metadata' };
    const paused = structuredClone(released);
    paused.metadata.annotations = { [PAUSED_ANNOTATION]: 'true' };
    expect(inspectionStarted(paused, released)).toBeNull();
  });

  it('says that a wipe of a pool member would come first', () => {
    const pooled = host('Available', 'r1');
    pooled.spec!.cleaning = { mode: 'Metadata' };
    pooled.metadata.labels = { 'pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a': '' };
    expect(inspectionStarted(host('Available'), pooled)).toContain('the request is ignored');
    expect(inspectionStarted(host('Available'), host('Available', 'r1'))).not.toContain('ignored');
  });
});

describe('inspectionStarted, during a run', () => {
  const paused = (h: PhysicalHost) => {
    const p = structuredClone(h);
    p.metadata.annotations = { [PAUSED_ANNOTATION]: 'true' };
    return p;
  };

  it('says what resuming the host does to its power', () => {
    const pending = host('Onboarding', 'r1', { inspection: { observedRequest: 'r1' } });
    expect(inspectionStarted(paused(pending), pending)).toContain('boots the server');
    const booted = host('Onboarding', 'r1', { inspection: { startedAt: '2026-01-01T00:00:00Z' } });
    const w = inspectionStarted(paused(booted), booted);
    expect(w).toContain('forces the server off');
    expect(w).not.toContain('boots');
    const claimed = structuredClone(booted);
    claimed.spec!.consumerRef = { name: 'm0' };
    expect(inspectionStarted(paused(claimed), claimed)).toBeNull();
  });

  it('says that removing spec.inspection ends it', () => {
    const run = { inspection: { startedAt: '2026-01-01T00:00:00Z' } };
    const w = inspectionStarted(host('Onboarding', 'r1', run), host('Onboarding', '', run));
    expect(w).toContain('ends the inspection');
    // Also when the same edit resumes the host: nothing is booted then.
    const unbooted = inspectionStarted(paused(host('Onboarding', 'r1')), host('Onboarding'));
    expect(unbooted).toBe('This ends the inspection that is running.');
    expect(w).toContain('off');
  });
});

describe('bootWarnings', () => {
  it('judges by the live status and covers wipes as well', () => {
    const live = host('Available', '', { inspection: { observedRequest: 'r1' } });
    // The applied text has no status, as a pasted manifest does.
    expect(bootWarnings(live, { ...host('Available', 'r1'), status: undefined })).toEqual([]);
    expect(bootWarnings(live, host('Available', 'r2'))).toHaveLength(1);
    // A new host with cleaning on is wiped first, and Beskar7 then ignores the request.
    const wipe = host('', 'r1');
    wipe.spec!.cleaning = { mode: 'Metadata' };
    const only = bootWarnings(null, wipe);
    expect(only).toHaveLength(1);
    expect(only[0]).toContain('What is on its disks is lost');
  });

  it('warns only for Beskar7 PhysicalHosts', () => {
    const other = { ...host('Available', 'r1'), apiVersion: 'example.com/v1' } as KubeObject;
    expect(bootWarnings(null, other)).toEqual([]);
  });
});

describe('the policy OnRegistration (Beskar7 v0.17)', () => {
  const auto = (state: string, status: Partial<NonNullable<PhysicalHost['status']>> = {}) => {
    const h = host(state, '', status);
    h.spec!.inspection = { imageURL: IMAGE, policy: 'OnRegistration' };
    return h;
  };

  it('warns that it boots a free host without a request', () => {
    const w = inspectionStarted(host('Available'), auto('Available'));
    expect(w).toContain('by itself');
    expect(w).toContain('at once');
    expect(w).toContain('no machine can claim the host');
    expect(inspectionStarted(null, { ...auto(''), status: undefined })).toContain('is Available');
    const onDemand = auto('Available');
    onDemand.spec!.inspection!.policy = 'OnDemand';
    expect(inspectionStarted(host('Available'), onDemand)).toBeNull();
  });

  it('warns for a host that is wiped first, since the wipe does not use the run up', () => {
    const wiped = auto('Cleaning');
    wiped.spec!.cleaning = { mode: 'Metadata' };
    expect(inspectionStarted(host('Cleaning'), wiped)).toContain('is Available');
  });

  it('starts nothing on a claimed host or one that already had its run', () => {
    const claimed = auto('Ready');
    claimed.spec!.consumerRef = { name: 'm0' };
    expect(bootWarnings(host('Ready'), claimed)).toEqual([]);
    const ran = { inspection: { runID: 'run-1' } };
    expect(inspectionStarted(host('Available', '', ran), auto('Available', ran))).toBeNull();
  });

  it('says that a host whose last inspection failed can no longer be claimed', () => {
    const ran = { inspection: { runID: 'run-1' } };
    const w = bootWarnings(host('Available', '', ran), auto('Available', ran));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('no machine can claim this host');
    const reported = {
      ...ran,
      conditions: [{ type: 'HardwareInventoried', status: 'True' as const }],
    };
    expect(bootWarnings(host('Available', '', reported), auto('Available', reported))).toEqual([]);
  });
});

describe('pre-boot hooks (Beskar7 v0.17)', () => {
  const hooked = (h: PhysicalHost, ...owners: string[]) => {
    const c = structuredClone(h);
    c.metadata.annotations = Object.fromEntries(owners.map((o) => [PRE_BOOT_HOOK_PREFIX + o, '']));
    return c;
  };

  it('says that a new request waits for them', () => {
    const w = inspectionStarted(host('Available'), hooked(host('Available', 'r1'), 'fabric'));
    expect(w).toContain('from v0.17 once its pre-boot hooks are gone too (fabric)');
    // v0.16 ignores hooks.
    expect(w).toContain('at once');
  });

  it('warns when the last one is removed and a wipe waits for it', () => {
    const cleaning = host('Cleaning');
    cleaning.spec!.cleaning = { mode: 'Metadata' };
    const w = bootWarnings(hooked(cleaning, 'fabric'), cleaning);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('What is on its disks is lost');
    expect(holdEnded(hooked(cleaning, 'a', 'b'), hooked(cleaning, 'a'))).toBeNull();
  });

  it('names the other boots that wait for it, and only those', () => {
    const ends = (h: PhysicalHost) => holdEnded(hooked(h, 'fabric'), h);
    expect(ends(host('Onboarding', 'r1'))).toContain('into the inspector');
    expect(ends(host('Available', 'r1'))).toContain('into the inspector');
    const claimed = host('InUse');
    claimed.spec!.consumerRef = { name: 'm0' };
    expect(ends(claimed)).toContain('into the inspector');
    const written = host('Deploying', '', {
      conditions: [{ type: 'InstalledOSBooted', status: 'False', reason: 'WaitingForBootHook' }],
    });
    written.spec!.consumerRef = { name: 'm0' };
    expect(ends(written)).toContain('installed system');
    expect(ends(host('Available'))).toBeNull();
    expect(holdEnded(null, host('Available', 'r1'))).toBeNull();
  });
});

describe('the end of a hold on a claimed host', () => {
  const ends = (state: string, status: Partial<NonNullable<PhysicalHost['status']>> = {}) => {
    const h = host(state, '', status);
    h.spec!.consumerRef = { name: 'm0' };
    const held = structuredClone(h);
    held.metadata.annotations = { [`${PRE_BOOT_HOOK_PREFIX}fabric`]: '' };
    return holdEnded(held, h);
  };

  it('is warned about while the BMC is away, but not after a failed run', () => {
    const bmc = (reason: string) => ({
      conditions: [{ type: 'RedfishConnectionReady', status: 'False' as const, reason }],
    });
    const away = bmc('BMCUnreachable');
    expect(ends('Error', away)).toContain('once it can use the BMC');
    expect(ends('Error', bmc('CredentialsNotAuthorized'))).toContain('once it can use the BMC');
    // Its machine fails for good, so nothing boots.
    expect(ends('Error', bmc('RedfishConnectionFailed'))).toBeNull();
    expect(ends('Error', { ...away, inspectionPhase: 'Timeout' })).toBeNull();
    const failed = 'inspector reported deploy failure: digest';
    expect(ends('Error', { ...away, errorMessage: failed })).toBeNull();
  });

  it('does not restart a server that already runs the inspector', () => {
    expect(ends('Inspecting', { observedPowerState: 'On' })).toBeNull();
    const w = ends('Inspecting', { observedPowerState: 'Off' });
    expect(w).toContain('If the server is off');
    expect(w).not.toContain('restarts');
  });
});

describe('resuming a host whose inspection has not booted', () => {
  it('names the hooks that hold it', () => {
    const run = host('Onboarding');
    run.metadata.annotations = { [`${PRE_BOOT_HOOK_PREFIX}fabric`]: '' };
    const paused = structuredClone(run);
    paused.metadata.annotations![PAUSED_ANNOTATION] = '';
    expect(inspectionStarted(paused, run)).toContain('fabric');
  });
});

describe('holdNow', () => {
  const held = (status: Partial<NonNullable<PhysicalHost['status']>>) => {
    const h = host('Available', '', status);
    h.metadata.annotations = { [`${PRE_BOOT_HOOK_PREFIX}fabric`]: '' };
    return h;
  };
  const cond = (type: string) => ({
    type,
    status: 'False' as const,
    reason: 'WaitingForBootHook',
    lastTransitionTime: '2026-01-01T00:00:00Z',
  });

  it('knows a free host that waits without a condition', () => {
    const message = 'Waiting for pre-boot hooks: fabric';
    expect(holdNow(held({ inspection: { message } }))).toEqual({});
    expect(holdNow(held({}))).toBeNull();
    expect(holdNow(host('Available', '', { inspection: { message } }))).toBeNull();
    const claimed = held({ state: 'InUse', inspection: { message } });
    claimed.spec = { ...claimed.spec, consumerRef: { kind: 'Beskar7Machine', name: 'm' } };
    expect(holdNow(claimed)).toBeNull();
    expect(holdNow(held({ state: 'Cleaning', inspection: { message } }))).toBeNull();
  });

  it('takes the time only from the condition that starts with the hold', () => {
    const boot = held({ conditions: [cond('HostCleaned'), cond('InspectorBooted')] });
    expect(holdNow(boot)?.since).toBe('2026-01-01T00:00:00Z');
    const clean = holdNow(held({ conditions: [cond('HostCleaned')] }));
    expect(clean).not.toBeNull();
    expect(clean?.since).toBeUndefined();
  });
});

describe('claims stopped by the policy', () => {
  const withPolicy = (h: PhysicalHost, request?: string) => {
    const c = structuredClone(h);
    c.spec!.inspection = { imageURL: IMAGE, policy: 'OnRegistration', request };
    return c;
  };
  const ran = { inspection: { runID: 'run-1' } };

  it('is not said during a run, or when the same edit asks for one', () => {
    const running = host('Onboarding', 'r1', ran);
    expect(bootWarnings(running, withPolicy(running, 'r1'))).toEqual([]);
    const free = host('Available', '', ran);
    const w = bootWarnings(free, withPolicy(free, 'r2'));
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('at once');
  });

  it('does not claim that the last run failed', () => {
    const free = host('Available', '', ran);
    expect(bootWarnings(free, withPolicy(free))[0]).toContain('no report that counts now');
  });
});

describe('wipe warnings with a pre-boot hook', () => {
  it('name the hook without promising a wait to an older Beskar7', () => {
    const wiped = host('');
    wiped.spec!.cleaning = { mode: 'Metadata' };
    wiped.metadata.annotations = { [`${PRE_BOOT_HOOK_PREFIX}fabric`]: '' };
    const [w] = bootWarnings(null, wiped);
    expect(w).toContain('as soon as this is applied, or from v0.17');
    expect(w).toContain('fabric');
  });
});
