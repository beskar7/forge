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
    expect(w).toContain('as soon as this is applied');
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

describe('bootWarnings', () => {
  it('judges by the live status and covers wipes as well', () => {
    const live = host('Available', '', { inspection: { observedRequest: 'r1' } });
    // The applied text has no status, as a pasted manifest does.
    expect(bootWarnings(live, { ...host('Available', 'r1'), status: undefined })).toEqual([]);
    expect(bootWarnings(live, host('Available', 'r2'))).toHaveLength(1);
    const wipe = host('', 'r1');
    wipe.spec!.cleaning = { mode: 'Metadata' };
    expect(bootWarnings(null, wipe)).toHaveLength(2);
  });

  it('warns only for Beskar7 PhysicalHosts', () => {
    const other = { ...host('Available', 'r1'), apiVersion: 'example.com/v1' } as KubeObject;
    expect(bootWarnings(null, other)).toEqual([]);
  });
});
