import { type KubeObject, type PhysicalHost, condition } from '../../../core/k8s';
import { PAUSED_ANNOTATION } from '../../clusters/cluster-view';
import { hostPoolNames } from '../../pools/pool-view';

/** What an operator can do to a host beyond editing its spec (ADR-0019). */
export type HostOp = 'retry-clean' | 'skip-clean' | 'pause' | 'resume' | 'delete';

export function isPaused(o: KubeObject): boolean {
  return PAUSED_ANNOTATION in (o.metadata.annotations ?? {});
}

export function isClaimed(h: PhysicalHost): boolean {
  return !!h.spec?.consumerRef;
}

function wipes(h: PhysicalHost): boolean {
  return h.spec?.cleaning?.mode === 'Metadata';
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

/** A wipe is waiting or running, and has not reported success. */
function cleaningNow(h: PhysicalHost): boolean {
  return (
    !isClaimed(h) &&
    h.status?.state === 'Cleaning' &&
    condition(h, 'HostCleaned')?.status !== 'True'
  );
}

/**
 * Whether Beskar7 boots this host and wipes it when it next works on it
 * (mayBootCleaning: released, a run not booted yet, or a retry not seen yet). 'maybe': only when the
 * controller runs with host pools on, which Forge may not know.
 */
export function wipeAhead(h: PhysicalHost): 'yes' | 'maybe' | 'no' {
  if (isClaimed(h) || !wipes(h)) {
    return 'no';
  }
  const state = h.status?.state ?? '';
  if (state === 'Cleaning') {
    return cleaningNow(h) && !h.status?.cleaning?.startedAt ? 'yes' : 'no';
  }
  const request = h.spec?.cleaning?.request;
  if (cleaningHeld(h) && request && request !== h.status?.cleaning?.observedRequest) {
    return 'yes'; // a retry Beskar7 has not seen yet
  }
  const available = condition(h, 'HostAvailable');
  if (
    ['', 'InUse', 'Inspecting', 'Deploying', 'Ready'].includes(state) ||
    (available?.status === 'False' && available.reason === 'HostClaimed')
  ) {
    return 'yes';
  }
  return state === 'Available' &&
    hostPoolNames(h).length > 0 &&
    condition(h, 'HostCleaned')?.status !== 'True'
    ? 'maybe'
    : 'no';
}

/** The operations that do something for the host as it is now. */
export function availableOps(h: PhysicalHost): HostOp[] {
  if (h.metadata.deletionTimestamp) {
    return [];
  }
  if (isPaused(h)) {
    // Beskar7 ignores a paused host, its deletion included.
    return ['resume'];
  }
  const ops: HostOp[] = [];
  if (wipes(h) && cleaningHeld(h)) {
    ops.push('retry-clean');
  }
  if (wipes(h) && (cleaningHeld(h) || cleaningNow(h))) {
    ops.push('skip-clean');
  }
  return [...ops, 'pause', 'delete'];
}

/** What is already under way and explains a missing operation. */
export function opsNote(h: PhysicalHost): string | null {
  if (isPaused(h)) {
    return h.metadata.deletionTimestamp
      ? `This host is paused, so Beskar7 does not finish its deletion. Remove the annotation ${PAUSED_ANNOTATION} with kubectl to let it finish.`
      : 'This host is paused. Beskar7 ignores it, its deletion included, until it is resumed.';
  }
  if (!h.metadata.deletionTimestamp && !wipes(h) && (cleaningHeld(h) || cleaningNow(h))) {
    return 'Cleaning is turned off. Beskar7 makes the host Available without a wipe as soon as its BMC answers.';
  }
  return null;
}

/**
 * The facts a confirmation was given for. Other changes to the host, such as
 * a new power reading, do not withdraw it.
 */
export function opFacts(h: PhysicalHost): string {
  return JSON.stringify([
    h.metadata.uid,
    !!h.metadata.deletionTimestamp,
    isPaused(h),
    h.spec?.consumerRef ?? null,
    h.spec?.cleaning?.mode ?? '',
    h.spec?.cleaning?.request ?? '',
    h.status?.state ?? '',
    condition(h, 'HostCleaned')?.reason ?? '',
    !!h.status?.cleaning?.startedAt,
    hostPoolNames(h),
  ]);
}

/** The edited host for an operation that is an update. */
export function withOp(
  h: PhysicalHost,
  op: Exclude<HostOp, 'delete'>,
  request: string,
): PhysicalHost {
  const next = structuredClone(h);
  switch (op) {
    case 'retry-clean':
      next.spec = { ...next.spec, cleaning: { ...next.spec?.cleaning, request } };
      break;
    case 'skip-clean':
      next.spec = { ...next.spec, cleaning: { ...next.spec?.cleaning, mode: 'Disabled' } };
      break;
    case 'pause':
      next.metadata.annotations = { ...next.metadata.annotations, [PAUSED_ANNOTATION]: 'true' };
      break;
    case 'resume':
      delete next.metadata.annotations?.[PAUSED_ANNOTATION];
      break;
  }
  return next;
}

export function consumerName(h: PhysicalHost): string {
  const ref = h.spec?.consumerRef;
  return ref ? `${ref.namespace || h.metadata.namespace}/${ref.name}` : '';
}

/**
 * What the operation does to this host, one paragraph each. consumerGone: the
 * machine named as consumer is known not to exist any more.
 */
export function consequences(h: PhysicalHost, op: HostOp, consumerGone = false): string[] {
  const state = h.status?.state ?? '';
  const midRun = state === 'Inspecting' || state === 'Deploying' || state === 'InUse';
  switch (op) {
    case 'retry-clean':
      return [
        'Beskar7 boots the server into one new cleaning run, which wipes the first and last 8 MiB of every disk and partition. If it fails again, the host is held in Error again.',
      ];
    case 'skip-clean': {
      const pools = hostPoolNames(h);
      return [
        h.status?.cleaning?.startedAt
          ? 'A cleaning run has been booted. Beskar7 forces the server off, and the disks may be partly wiped. What is left of the last machine stays on them, possibly with join secrets.'
          : 'The disks keep what the last machine left on them, join secrets included.',
        'The host becomes Available as soon as its BMC answers, and the next machine to claim it gets those disks.' +
          (pools.length
            ? ` Machines that claim through a pool (${pools.join(', ')}) do not get it, because pools accept only wiped hosts.`
            : ''),
        pools.length
          ? 'This sets the cleaning mode to Disabled, so later releases do not wipe the host either. Setting it back to Metadata on the Form tab wipes a host in a pool at once when host pools are on, not only at its next release.'
          : 'This sets the cleaning mode to Disabled, so later releases do not wipe the host either. To have them wiped, set the mode back to Metadata on the Form tab once the host is Available.',
      ];
    }
    case 'pause':
      return [
        'Beskar7 stops working on this host: it does not check the BMC, record results, clean the host or finish a deletion. The server itself keeps running as it is.',
        ...(isClaimed(h)
          ? [
              `Machine ${consumerName(h)} is not paused. If it is deleted, Beskar7 still powers the server off and releases it.` +
                (midRun
                  ? ' Its provisioning does not advance meanwhile, and its timeouts keep running.'
                  : ''),
            ]
          : [
              'Pausing is not maintenance: a machine can still claim the host if it is Available, and would then wait for it.',
            ]),
        ...(cleaningNow(h)
          ? [
              'A wipe that has started continues on the server, and its timeout keeps running. If it has not reported by the time you resume, it can count as timed out.',
            ]
          : []),
      ];
    case 'resume': {
      const wipe = wipeAhead(h);
      return [
        'Beskar7 works on this host again from the state it is in now.',
        ...(wipe === 'yes'
          ? [
              'Cleaning is on for this host, so Beskar7 boots the server and wipes its disk metadata.',
            ]
          : []),
        ...(wipe === 'maybe'
          ? [
              'The host is in a pool and was not wiped yet. If host pools are on in Beskar7, it boots the server and wipes its disk metadata.',
            ]
          : []),
      ];
    }
    case 'delete': {
      const secret = h.spec?.redfishConnection?.credentialsSecretRef;
      return [
        ...(isClaimed(h)
          ? [
              'The server keeps running its current system. Beskar7 does not power it off or wipe it, and can no longer do so later.',
              ...(consumerGone
                ? []
                : [
                    `If machine ${consumerName(h)} stays, it can claim another available host and overwrite that host's disks.`,
                  ]),
              'If you register this server again, Beskar7 takes it as free: it can be wiped or claimed while the old system still runs.',
            ]
          : [
              'This removes the host from the inventory. Nothing is sent to its BMC: the server keeps its power state, and its disks are not wiped.',
            ]),
        ...(cleaningNow(h)
          ? ['A wipe is waiting or running. Its result is lost, and the server may stay on.']
          : []),
        ...(cleaningHeld(h) ? ['The last wipe failed, so the disks may still hold old data.'] : []),
        ...(secret ? [`The credentials Secret ${secret} stays in the namespace.`] : []),
      ];
    }
  }
}
