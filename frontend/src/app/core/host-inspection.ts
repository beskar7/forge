import { cleaningHeld, isClaimed, isPaused, wipeWarnings } from './host-cleaning';
import type { KubeObject, PhysicalHost } from './k8s';

/**
 * Whether Beskar7 (v0.16 or later) boots this host into an onboarding run
 * without anything else being changed: spec.inspection.request holds a value
 * it has not seen. On a claimed, onboarding or cleaning host the value is only
 * recorded and never starts a run. On any other host that is not Available yet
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
    !cleaningHeld(h)
  );
}

/**
 * What to say before a change that makes Beskar7 boot a host to inspect it, or
 * null. before is the host as it is (null when it is being created), after as
 * it would be stored.
 */
export function inspectionStarted(before: PhysicalHost | null, after: PhysicalHost): string | null {
  if (!inspectionAhead(after) || (before && inspectionAhead(before))) {
    return null;
  }
  const when =
    after.status?.state === 'Available'
      ? 'as soon as this is applied'
      : 'as soon as the host is Available';
  return (
    'spec.inspection.request is a value Beskar7 has not seen for this host. ' +
    `Beskar7 v0.16 or later boots the server into the inspector ${when}, restarting it if it is on, and then forces it off.`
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
