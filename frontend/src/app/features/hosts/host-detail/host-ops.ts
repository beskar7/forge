import { cleaningHeld, isClaimed, isPaused, wipeAhead } from '../../../core/host-cleaning';
import {
  NO_REPORT_COUNTS,
  awaitsReport,
  bootHeld,
  inspectionAhead,
  inspectionStarted,
  policyRunDue,
} from '../../../core/host-inspection';
import { PAUSED_ANNOTATION, type PhysicalHost, bootHookOwners, condition } from '../../../core/k8s';
import { hostPoolNames } from '../../pools/pool-view';

/** What an operator can do to a host beyond editing its spec (ADR-0019). */
export type HostOp =
  | 'inspect'
  | 'auto-inspect'
  | 'stop-auto-inspect'
  | 'retry-clean'
  | 'skip-clean'
  | 'pause'
  | 'resume'
  | 'delete';

function wipes(h: PhysicalHost): boolean {
  return h.spec?.cleaning?.mode === 'Metadata';
}

/** A wipe is waiting or running, and has not reported success. */
function cleaningNow(h: PhysicalHost): boolean {
  return (
    !isClaimed(h) &&
    h.status?.state === 'Cleaning' &&
    condition(h, 'HostCleaned')?.status !== 'True'
  );
}

/** An inspection before a claim is running. */
function inspectingNow(h: PhysicalHost): boolean {
  return h.status?.state === 'Onboarding' && !isClaimed(h);
}

/** Beskar7 inspects the host by itself: after it was registered, and after every wipe. */
export function autoInspects(h: PhysicalHost): boolean {
  return h.spec?.inspection?.policy === 'OnRegistration';
}

/**
 * The operations that do something for the host as it is now. canInspect:
 * Beskar7 may be one that inspects before a claim; canAutoInspect: one that
 * does so by itself.
 */
export function availableOps(
  h: PhysicalHost,
  canInspect = false,
  canAutoInspect = false,
): HostOp[] {
  if (h.metadata.deletionTimestamp) {
    return [];
  }
  if (isPaused(h)) {
    // Beskar7 ignores a paused host, its deletion included.
    return ['resume'];
  }
  const ops: HostOp[] = [];
  // Otherwise Beskar7 ignores the request, or keeps it and acts on it later.
  if (
    canInspect &&
    h.status?.state === 'Available' &&
    !inspectionAhead(h) &&
    inspectionAhead(withOp(h, 'inspect', 'a new one', 'http://any'))
  ) {
    ops.push('inspect');
  }
  if (autoInspects(h)) {
    ops.push('stop-auto-inspect');
  } else if (canAutoInspect) {
    ops.push('auto-inspect');
  }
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
  const hooks = bootHookOwners(h).join(', ');
  if (hooks && bootHeld(h)) {
    const what =
      h.status?.state === 'Cleaning'
        ? 'boot this server and wipe its disk metadata'
        : 'boot this server';
    return `Beskar7 waits to ${what} until its pre-boot hooks are gone: ${hooks}. Whoever set a hook removes it when the server may boot; Beskar7 never does.`;
  }
  if (inspectionAhead(h)) {
    const waits = hooks
      ? `Beskar7 starts it once the pre-boot hooks of this host are gone (${hooks}).`
      : h.status?.inspection?.message?.startsWith('Waiting for a free onboarding slot')
        ? 'Beskar7 limits how many hosts it inspects at once, and starts this one when another has ended.'
        : `Beskar7 v0.${policyRunDue(h) ? 17 : 16} or later starts it once the host is Available.`;
    return policyRunDue(h)
      ? `The policy OnRegistration asks for an inspection that has not started. ${waits} No machine can claim the host before it has reported. To do without it, stop automatic inspection${inspectionAhead(withOp(h, 'stop-auto-inspect', '')) ? ', and remove spec.inspection.request on the YAML tab' : ''}.`
      : `An inspection was requested and has not started. ${waits} To withdraw the request, remove spec.inspection on the YAML tab.`;
  }
  if (!isClaimed(h) && h.status?.state === 'Available' && awaitsReport(h)) {
    return 'No machine can claim this host: its policy OnRegistration needs an inspection report, and none counts now. Inspect it, after correcting the cause if the last inspection failed, or stop automatic inspection.';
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
    h.spec?.inspection?.imageURL ?? '',
    h.spec?.inspection?.request ?? '',
    h.spec?.inspection?.policy ?? '',
    policyRunDue(h),
    awaitsReport(h),
    bootHookOwners(h),
    h.status?.inspection?.observedRequest ?? '',
    !!h.status?.inspection?.startedAt,
    h.status?.state ?? '',
    condition(h, 'HostCleaned')?.reason ?? '',
    !!h.status?.cleaning?.startedAt,
    hostPoolNames(h),
  ]);
}

/** The edited host for an operation that is an update. imageURL is the inspector to boot, for the two that inspect. */
export function withOp(
  h: PhysicalHost,
  op: Exclude<HostOp, 'delete'>,
  request: string,
  imageURL = '',
): PhysicalHost {
  const next = structuredClone(h);
  switch (op) {
    case 'inspect':
      next.spec = { ...next.spec, inspection: { ...next.spec?.inspection, imageURL, request } };
      break;
    case 'auto-inspect':
      next.spec = {
        ...next.spec,
        inspection: { ...next.spec?.inspection, imageURL, policy: 'OnRegistration' },
      };
      break;
    case 'stop-auto-inspect':
      next.spec = { ...next.spec, inspection: { ...next.spec?.inspection, policy: 'OnDemand' } };
      break;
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

/** What is wrong with an inspector URL, or null. */
export function imageUrlProblem(v: string): string | null {
  // Beskar7 finds these out only once the server has been restarted.
  if (
    !/^https?:\/\/[^\s/?#]+[^\s]*$/.test(v) ||
    /\p{Cc}|%(?![0-9A-Fa-f]{2})/u.test(v) ||
    !URL.canParse(v)
  ) {
    return 'Enter an http:// or https:// URL with a host and without spaces.';
  }
  if (/[?#]/.test(v)) {
    return 'Leave out ? and #: Beskar7 adds the names of the boot files to the end of this URL.';
  }
  const u = new URL(v);
  return u.username || u.password
    ? 'Leave out the user name and password: the URL is stored readable on the host.'
    : null;
}

/** Whether the server may be running something that an inspection cuts off. */
export function maybeOn(h: PhysicalHost): boolean {
  return h.status?.observedPowerState !== 'Off';
}

/**
 * Whether resuming this host makes Beskar7 wipe its disks, or boot a server
 * that may be running something.
 */
export function resumeEndangers(h: PhysicalHost): boolean {
  return (
    wipeAhead(h) !== 'no' || (maybeOn(h) && inspectionStarted(h, withOp(h, 'resume', '')) !== null)
  );
}

export function consumerName(h: PhysicalHost): string {
  const ref = h.spec?.consumerRef;
  return ref ? `${ref.namespace || h.metadata.namespace}/${ref.name}` : '';
}

/** Whether turning automatic inspection on boots a server that may be running something. */
export function autoInspectBoots(h: PhysicalHost): boolean {
  return maybeOn(h) && inspectionAhead(withOp(h, 'auto-inspect', '', 'http://any'));
}

/** What the policy OnRegistration does to this host now, and later. */
function autoInspectEffects(h: PhysicalHost): string[] {
  const after = withOp(h, 'auto-inspect', '', 'http://any');
  const started = inspectionStarted(h, after);
  const boots = 'boots the server into the inspector and then forces it off';
  const now = (): string => {
    if (started) {
      return started;
    }
    if (isClaimed(h)) {
      return policyRunDue(after)
        ? `Nothing happens while the host is claimed. Once it is released, and wiped if cleaning is on, Beskar7 ${boots}. No machine can claim the host before that has reported.`
        : awaitsReport(after)
          ? `Nothing happens while the host is claimed. After its release no machine can claim it until an inspection has reported, and Beskar7 ${boots} by itself only after a wipe.`
          : `Nothing happens while the host is claimed. If it is wiped after its release, Beskar7 then ${boots}, and no machine can claim the host before that has reported.`;
    }
    if (cleaningHeld(h)) {
      return policyRunDue(after)
        ? `Nothing happens while the host is held after its failed wipe. Once it is Available, Beskar7 ${boots}. No machine can claim the host before that has reported.`
        : `Nothing happens while the host is held after its failed wipe. Once a retried wipe has succeeded, Beskar7 ${boots}. If the wipe is skipped instead, it does not, and no machine can claim the host until you inspect it.`;
    }
    if (inspectionAhead(h)) {
      return 'An inspection was already requested, and Beskar7 starts it as before. No machine can claim the host until one has reported.';
    }
    if (inspectingNow(h)) {
      return 'The inspection that is running goes on. No machine can claim the host unless it reports.';
    }
    return awaitsReport(after)
      ? NO_REPORT_COUNTS
      : 'The host has its inspection report, so nothing happens now and machines can still claim it. After every wipe, Beskar7 inspects it again, and no machine can claim it before that has reported.';
  };
  return [
    now(),
    'Nothing is written to the disks by an inspection. If one fails, Beskar7 does not repeat it by itself: the host stays closed to machines until you inspect it again or stop automatic inspection.',
  ];
}

function hookNote(h: PhysicalHost): string[] {
  const hooks = bootHookOwners(h);
  return hooks.length
    ? [
        `The host has pre-boot hooks (${hooks.join(', ')}). Beskar7 v0.17 or later waits with the boot until they are gone.`,
      ]
    : [];
}

/** What the inspection policy adds once a held host is free again. */
function thenInspected(h: PhysicalHost): string[] {
  return policyRunDue(h)
    ? [
        'The host has the inspection policy OnRegistration: once it is Available, Beskar7 boots the server into the inspector and then forces it off. No machine can claim the host before that has reported.',
      ]
    : [];
}

/**
 * What the operation does to this host, one paragraph each. consumerGone: the
 * machine named as consumer is known not to exist any more.
 */
export function consequences(h: PhysicalHost, op: HostOp, consumerGone = false): string[] {
  const state = h.status?.state ?? '';
  const midRun = state === 'Inspecting' || state === 'Deploying' || state === 'InUse';
  switch (op) {
    case 'inspect': {
      const power = h.status?.observedPowerState;
      return [
        (power === 'Off'
          ? 'Beskar7 turns the server on and boots it over the network into the inspector.'
          : power === 'On'
            ? 'The server is on. Beskar7 restarts it without a shutdown and boots it over the network into the inspector, which cuts off whatever runs on it.'
            : 'Beskar7 boots the server over the network into the inspector. If it is on, it is restarted without a shutdown, which cuts off whatever runs on it.') +
          ' Nothing is written to its disks.',
        'When the inspector has reported, Beskar7 forces the server off, also if it was on before, and makes the host Available again.',
        'No machine can claim the host meanwhile. If no report comes within the onboarding timeout, 10 minutes unless it was configured, the run ends the same way and an earlier report is kept.',
        ...(autoInspects(h)
          ? [
              'Automatic inspection is on, so an earlier report no longer counts once this run starts: if it fails, no machine can claim the host until another inspection has reported or automatic inspection is stopped.',
            ]
          : []),
        ...hookNote(h),
        ...(wipeAhead(h) === 'maybe'
          ? [
              'Cleaning is on and no wipe is recorded for this host. If Beskar7 wipes it first, because host pools are on, it ignores this request.',
            ]
          : []),
      ];
    }
    case 'auto-inspect':
      return autoInspectEffects(h);
    case 'stop-auto-inspect': {
      const ahead = inspectionAhead(withOp(h, 'stop-auto-inspect', ''));
      const coming = ahead || inspectingNow(h);
      return [
        'Beskar7 no longer inspects this host by itself. You can still inspect it from here while it is free.',
        ...(inspectingNow(h) ? ['The inspection that is running goes on.'] : []),
        ...(ahead
          ? [
              'An inspection was also requested, and Beskar7 still starts it. To withdraw it, remove spec.inspection.request on the YAML tab.',
            ]
          : []),
        isClaimed(h)
          ? 'Once the host is released and Available, machines can claim it without a new inspection, and install on its disks.'
          : !awaitsReport(h)
            ? 'Machines can claim the host as before, and after a later wipe also without a new inspection.'
            : 'Machines can then claim the host without a new inspection as soon as it is Available, and install on its disks. ' +
              (h.status?.inspectionReport
                ? 'Machines that check the hardware at claim time (matchAt: Claim) judge it by its earlier report' +
                  (coming ? ' until that inspection brings a new one.' : '.')
                : 'Machines that check the hardware at claim time (matchAt: Claim) still pass it over, because it has no report' +
                  (coming ? ', unless that inspection brings one.' : '.')),
      ];
    }
    case 'retry-clean':
      return [
        'Beskar7 boots the server into one new cleaning run, which wipes the first and last 8 MiB of every disk and partition. If it fails again, the host is held in Error again.',
        ...hookNote(h),
        ...thenInspected(h),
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
        ...thenInspected(h),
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
        ...(inspectingNow(h)
          ? [
              h.status?.inspection?.startedAt
                ? 'The inspection that is running continues on the server, and its timeout keeps running. The server stays on until you resume.'
                : 'An inspection was started, but the server is not booted yet. Beskar7 boots it when you resume.',
            ]
          : []),
      ];
    case 'resume': {
      const wipe = wipeAhead(h);
      const inspect = inspectionStarted(h, withOp(h, 'resume', ''));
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
        ...(wipe !== 'no' ? hookNote(h) : []),
        ...(inspect ? [inspect] : []),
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
        ...(inspectingNow(h)
          ? ['An inspection was started. Its result is lost, and the server may stay on.']
          : []),
        ...(cleaningHeld(h) ? ['The last wipe failed, so the disks may still hold old data.'] : []),
        ...(secret ? [`The credentials Secret ${secret} stays in the namespace.`] : []),
      ];
    }
  }
}
