import {
  type KubeObject,
  Labels,
  PAUSED_ANNOTATION,
  type PhysicalHost,
  bootHookOwners,
  condition,
} from './k8s';

export function isPaused(o: KubeObject): boolean {
  return PAUSED_ANNOTATION in (o.metadata.annotations ?? {});
}

export function isClaimed(h: PhysicalHost): boolean {
  return !!h.spec?.consumerRef;
}

/** The host is held in Error after a failed wipe (Beskar7's cleaningHeld). */
export function cleaningHeld(h: PhysicalHost): boolean {
  const c = condition(h, 'HostCleaned');
  return (
    !isClaimed(h) &&
    h.status?.state === 'Error' &&
    c?.status === 'False' &&
    (c.reason === 'CleaningFailed' || c.reason === 'CleaningTimedOut')
  );
}

/**
 * Whether Beskar7 boots this host and wipes it without anything else being
 * changed (mayBootCleaning: released, a run not booted yet, or a retry not
 * seen yet). 'maybe': a pool member without a wipe behind it, which is wiped
 * as soon as it is Available, but only when the controller runs with host
 * pools on, which Forge may not know. It need not be Available now: a host in
 * Error because of its BMC becomes Available by itself when the BMC answers.
 */
export function wipeAhead(h: PhysicalHost): 'yes' | 'maybe' | 'no' {
  if (isClaimed(h) || h.spec?.cleaning?.mode !== 'Metadata') {
    return 'no';
  }
  const state = h.status?.state ?? '';
  const cleaned = condition(h, 'HostCleaned')?.status === 'True';
  if (state === 'Cleaning') {
    return !cleaned && !h.status?.cleaning?.startedAt ? 'yes' : 'no';
  }
  const available = condition(h, 'HostAvailable');
  if (
    ['', 'InUse', 'Inspecting', 'Deploying', 'Ready'].includes(state) ||
    (available?.status === 'False' && available.reason === 'HostClaimed')
  ) {
    return 'yes';
  }
  if (cleaningHeld(h)) {
    const request = h.spec.cleaning.request;
    // A retry Beskar7 has not seen yet.
    return request && request !== h.status?.cleaning?.observedRequest ? 'yes' : 'no';
  }
  const inPool = Object.keys(h.metadata.labels ?? {}).some((k) => k.startsWith(Labels.poolPrefix));
  return inPool && !cleaned ? 'maybe' : 'no';
}

/**
 * What to say before a change that makes Beskar7 wipe a host, or null. before
 * is the host as it is (null when it is being created), after as it would be
 * stored. Every way to edit a host asks this one function.
 */
export function wipeStarted(before: PhysicalHost | null, after: PhysicalHost): string | null {
  const ahead = (h: PhysicalHost) => (isPaused(h) ? 'no' : wipeAhead(h));
  const now = ahead(after);
  if (now === 'no' || (before && ahead(before) !== 'no')) {
    return null;
  }
  // A host held after a failed wipe is retried at once; any other host in
  // Error is waiting for its BMC.
  const when =
    after.status?.state === 'Error' && !cleaningHeld(after)
      ? 'as soon as its BMC answers'
      : 'as soon as this is applied';
  const hooks = bootHookOwners(after);
  // Beskar7 before v0.17 ignores hooks.
  const held = hooks.length
    ? `, or from v0.17 once its pre-boot hooks are gone too (${hooks.join(', ')}),`
    : '';
  return (
    (now === 'maybe'
      ? 'Cleaning is on and no wipe is recorded for this host. With host pools on, Beskar7 boots a free host in a pool '
      : 'Cleaning is on for this host. Beskar7 boots it ') +
    `${when}${held} and wipes the first and last 8 MiB of every disk and partition. What is on its disks is lost.`
  );
}

/** wipeStarted for an edit of any object: before, and the dry run's result. */
export function wipeWarnings(before: KubeObject | null, result: KubeObject): string[] {
  if (
    result.kind !== 'PhysicalHost' ||
    !result.apiVersion.startsWith('infrastructure.cluster.x-k8s.io/')
  ) {
    return [];
  }
  // An edit never changes status; the text being applied may lack it.
  const live = before as PhysicalHost | null;
  const w = wipeStarted(live, { ...result, status: live?.status } as PhysicalHost);
  return w ? [w] : [];
}
