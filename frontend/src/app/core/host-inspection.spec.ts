import { physicalHost } from '../../testing/fixtures';
import { bootWarnings, inspectionStarted } from './host-inspection';
import { type KubeObject, PAUSED_ANNOTATION, type PhysicalHost } from './k8s';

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
