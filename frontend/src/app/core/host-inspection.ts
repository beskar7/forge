import { DEPLOY_FAILURE_PREFIX } from '../shared/lifecycle/lifecycle';
import { cleaningHeld, isClaimed, isPaused, wipeAhead, wipeWarnings } from './host-cleaning';
import {
  type Condition,
  type KubeObject,
  type PhysicalHost,
  bootHookOwners,
  condition,
} from './k8s';

/** spec.inspection.request holds a value Beskar7 (v0.16 or later) has not seen, and will act on. */
function requestAhead(h: PhysicalHost): boolean {
  const request = h.spec?.inspection?.request;
  return (
    !!request &&
    request !== h.status?.inspection?.observedRequest &&
    // Wiped first, the host only records the value.
    h.status?.state !== 'Cleaning' &&
    wipeAhead(h) !== 'yes'
  );
}

/**
 * The host has the policy OnRegistration (Beskar7 v0.17) and no inspection
 * since it was registered or last wiped, so Beskar7 starts one by itself once
 * the host is Available and free.
 */
export function policyRunDue(h: PhysicalHost): boolean {
  return h.spec?.inspection?.policy === 'OnRegistration' && !h.status?.inspection?.runID;
}

/** With the policy OnRegistration no machine can claim a host before an inspection has reported. */
export function awaitsReport(h: PhysicalHost): boolean {
  return (
    h.spec?.inspection?.policy === 'OnRegistration' &&
    condition(h, 'HardwareInventoried')?.status !== 'True'
  );
}

/** What the policy OnRegistration means once no run is due any more, or never reported. */
export const NO_REPORT_COUNTS =
  'With the policy OnRegistration, no machine can claim this host until an inspection has reported. It has no report that counts now, and Beskar7 starts an inspection only on a new spec.inspection.request or after a wipe.';

/** The condition with which Beskar7 says that a boot of this host waits for pre-boot hooks. */
export function bootHeld(h: PhysicalHost): Condition | undefined {
  return ['InspectorBooted', 'InstalledOSBooted', 'HostCleaned', 'HardwareInventoried']
    .map((t) => condition(h, t))
    .find((c) => c?.status === 'False' && c.reason === 'WaitingForBootHook');
}

/**
 * Whether Beskar7 waits for the pre-boot hooks of this host now, and since when
 * if it says so. A claimed host held before its inspection does not record it:
 * its machine does.
 */
export function holdNow(h: PhysicalHost): { since?: string } | null {
  if (!bootHookOwners(h).length) {
    return null;
  }
  const c = bootHeld(h);
  if (c) {
    // The other conditions can be False since before the hold.
    return { since: c.type === 'InspectorBooted' ? c.lastTransitionTime : undefined };
  }
  // The message is about a run that an Available host waits to start, and can outlive the wait.
  return !isClaimed(h) &&
    h.status?.state === 'Available' &&
    h.status?.inspection?.message?.startsWith('Waiting for pre-boot hooks')
    ? {}
    : null;
}

/**
 * Whether Beskar7 boots this host into an onboarding run without anything else
 * being changed: on a request it has not seen, or by policy. A claimed host,
 * one that is being inspected and one held after a failed wipe start none. A
 * host that is not Available yet starts it once it is; so does one with a
 * pre-boot hook, once the hook is gone.
 */
export function inspectionAhead(h: PhysicalHost): boolean {
  return (
    (requestAhead(h) || policyRunDue(h)) &&
    !h.metadata.deletionTimestamp &&
    !isClaimed(h) &&
    !isPaused(h) &&
    h.status?.state !== 'Onboarding' &&
    !cleaningHeld(h)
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
        : 'An inspection was started before the host was paused. Beskar7 boots the server into the inspector, restarting it if it is on, and then forces it off.' +
            (bootHookOwners(after).length
              ? ` From v0.17 it waits with that until the pre-boot hooks of the host are gone (${bootHookOwners(after).join(', ')}).`
              : '');
    }
    return null;
  }
  if (!inspectionAhead(after) || (before && inspectionAhead(before))) {
    return null;
  }
  const requested = requestAhead(after);
  const hooks = bootHookOwners(after);
  return (
    (requested
      ? 'spec.inspection.request asks for an inspection that has not run. Beskar7 v0.16 or later boots the server into the inspector '
      : 'With the policy OnRegistration, Beskar7 inspects this host by itself. It boots the server into the inspector ') +
    (after.status?.state === 'Available' ? 'at once' : 'as soon as the host is Available') +
    // v0.16 ignores hooks.
    (hooks.length
      ? `, or from v0.17 once its pre-boot hooks are gone too (${hooks.join(', ')})`
      : '') +
    ', restarting it if it is on, and then forces it off.' +
    (requested && !policyRunDue(after) && wipeAhead(after) === 'maybe'
      ? ' If the host is wiped first, because host pools are on, the request is ignored.'
      : '') +
    (policyRunDue(after)
      ? ' Until the inspection has reported, no machine can claim the host. Every wipe is followed by another inspection.'
      : '')
  );
}

/**
 * What to say before a change that removes the last pre-boot hook of a host
 * for which a boot is waiting, or null.
 */
export function holdEnded(before: PhysicalHost | null, after: PhysicalHost): string | null {
  if (
    !before ||
    !bootHookOwners(before).length ||
    bootHookOwners(after).length ||
    isPaused(after) ||
    after.metadata.deletionTimestamp
  ) {
    return null;
  }
  const start = 'This removes the last pre-boot hook. Beskar7 then boots the server ';
  const wipe = isPaused(before) ? 'no' : wipeAhead(after);
  if (wipe !== 'no') {
    return (
      `${start}and wipes the first and last 8 MiB of every disk and partition` +
      (wipe === 'maybe' ? ', if host pools are on. ' : '. ') +
      'What is on its disks is lost.'
    );
  }
  if (condition(after, 'InstalledOSBooted')?.status === 'False') {
    return `${start}into its installed system.`;
  }
  const state = after.status?.state ?? '';
  if (isClaimed(after) && state === 'Inspecting') {
    // Booted already: Beskar7 only turns it on again if it finds it off.
    return after.status?.observedPowerState === 'On'
      ? null
      : 'This removes the last pre-boot hook. If the server is off, Beskar7 then turns it on into the inspector.';
  }
  const failed =
    !!after.status?.errorMessage?.startsWith(DEPLOY_FAILURE_PREFIX) ||
    ['Timeout', 'Failed'].includes(after.status?.inspectionPhase ?? '');
  // A claimed host goes to Error when its BMC cannot be used before its
  // inspection. Its machine waits for these two faults only, and fails on others.
  const bmc = condition(after, 'RedfishConnectionReady');
  const waitsForBmc =
    isClaimed(after) &&
    state === 'Error' &&
    !failed &&
    bmc?.status === 'False' &&
    ['BMCUnreachable', 'CredentialsNotAuthorized'].includes(bmc.reason ?? '');
  const inspected = isClaimed(after)
    ? state === 'InUse' || waitsForBmc
    : inspectionAhead(after) || (runGoesOn(after) && !after.status?.inspection?.startedAt);
  return inspected
    ? `${start}into the inspector${waitsForBmc ? ' once it can use the BMC' : ''}, and restarts it if it is on.`
    : null;
}

/** What to say before a change after which machines can no longer claim a free host, or null. */
function claimsStopped(before: PhysicalHost | null, after: PhysicalHost): string | null {
  return before &&
    !isClaimed(after) &&
    after.status?.state !== 'Onboarding' &&
    !inspectionAhead(after) &&
    !policyRunDue(after) &&
    awaitsReport(after) &&
    !awaitsReport(before)
    ? NO_REPORT_COUNTS
    : null;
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
    const after = { ...result, status: live?.status } as PhysicalHost;
    for (const f of [inspectionStarted, holdEnded, claimsStopped]) {
      const w = f(live, after);
      if (w) {
        out.push(w);
      }
    }
  }
  return out;
}
