import { cleaningHeld, isClaimed, isPaused, wipeAhead, wipeWarnings } from './host-cleaning';
import type { KubeObject, PhysicalHost } from './k8s';

/**
 * Whether Beskar7 (v0.16 or later) boots this host into an onboarding run
 * without anything else being changed: spec.inspection.request holds a value
 * it has not seen. On a claimed, onboarding or cleaning host, and on one that
 * is wiped first, the value is only recorded and never starts a run. On any other host that is not Available yet
 * it stays pending, and starts the run once the host is Available.
 */
export function inspectionAhead(h: PhysicalHost): boolean {
  const request = h.spec?.inspection?.request;
  const state = h.status?.state ?? '';
  return (
    !!request &&
    request !== h.status?.inspection?.observedRequest &&
    !h.metadata.deletionTimestamp &&
    !isClaimed(h) &&
    !isPaused(h) &&
    state !== 'Onboarding' &&
    state !== 'Cleaning' &&
    !cleaningHeld(h) &&
    wipeAhead(h) !== 'yes'
  );
}

/** An unclaimed host whose run was started: Beskar7 carries it on unless the host is paused. */
function runGoesOn(h: PhysicalHost): boolean {
  return (
    h.status?.state === 'Onboarding' &&
    !h.metadata.deletionTimestamp &&
    !isClaimed(h) &&
    !isPaused(h)
  );
}

/**
 * What to say before a change that makes Beskar7 boot a host to inspect it, or
 * turn it off because its run ends, or null. before is the host as it is (null when it is being created), after as
 * it would be stored.
 */
export function inspectionStarted(before: PhysicalHost | null, after: PhysicalHost): string | null {
  const booted = !!after.status?.inspection?.startedAt;
  if (runGoesOn(after)) {
    if (before?.spec?.inspection && !after.spec?.inspection) {
      return (
        'This ends the inspection that is running' +
        (booted ? ', and Beskar7 forces the server off.' : '.')
      );
    }
    if (before && isPaused(before)) {
      return booted
        ? 'An inspection was running when the host was paused. Beskar7 forces the server off when the run ends, at once if its time is up.'
        : 'An inspection was started before the host was paused. Beskar7 boots the server into the inspector, restarting it if it is on, and then forces it off.';
    }
    return null;
  }
  if (!inspectionAhead(after) || (before && inspectionAhead(before))) {
    return null;
  }
  return (
    'spec.inspection.request asks for an inspection that has not run. Beskar7 v0.16 or later boots the server into the inspector ' +
    (after.status?.state === 'Available' ? 'at once' : 'as soon as the host is Available') +
    ', restarting it if it is on, and then forces it off.' +
    (wipeAhead(after) === 'maybe'
      ? ' If the host is wiped first, because host pools are on, the request is ignored.'
      : '')
  );
}

/** Warnings for an edit of any object that makes Beskar7 boot a server: before, and the dry run's result. */
export function bootWarnings(before: KubeObject | null, result: KubeObject): string[] {
  const out = wipeWarnings(before, result);
  if (
    result.kind === 'PhysicalHost' &&
    result.apiVersion.startsWith('infrastructure.cluster.x-k8s.io/')
  ) {
    // An edit never changes status; the text being applied may lack it.
    const live = before as PhysicalHost | null;
    const w = inspectionStarted(live, { ...result, status: live?.status } as PhysicalHost);
    if (w) {
      out.push(w);
    }
  }
  return out;
}
