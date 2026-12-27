import { type Beskar7Machine, type PhysicalHost, condition } from '../../core/k8s';

/**
 * Provisioning lifecycle, built only from what Beskar7 records: status
 * timestamps, condition transition times and phases. Beskar7 emits almost no
 * events, so they are not used. A step without a recorded time shows none;
 * Forge never estimates one. Beskar7 records no failure time (a terminal
 * failure re-uses a condition that was already False), so failed steps
 * carry none.
 */
export type StepState = 'done' | 'current' | 'failed' | 'skipped' | 'pending';

export interface LifecycleStep {
  id: string;
  title: string;
  state: StepState;
  /** A time Beskar7 recorded for the step; `atKind` says whether it started or finished then. */
  at?: string;
  atKind?: 'started' | 'finished';
  detail: string;
  /** What Beskar7 currently reports as holding the step up, when it says. */
  note?: string;
}

/** Terminal reasons on InfrastructureReady (Beskar7Machine phase Failed), by the step they fail. */
const FAILURE_STEP: Record<string, string> = {
  InvalidHostSelector: 'claim',
  PhysicalHostAssociationFailed: 'claim',
  InvalidMachineHostname: 'claim',
  BootstrapDataUnavailable: 'bootstrap',
  BootstrapFormatUnsupported: 'bootstrap',
  PhysicalHostError: 'inspect',
  InspectionTimedOut: 'inspect',
  InspectionFailed: 'inspect',
  InspectorContractUnsupported: 'inspect',
  HardwareRequirementsNotMet: 'hardware',
  DeploymentTimedOut: 'deploy',
  DeploymentFailed: 'deploy',
};

const ORDER = ['claim', 'bootstrap', 'inspect', 'hardware', 'deploy', 'ready'];

/** Upstream marks a host's failed deploy with this errorMessage prefix (report_handlers.go). */
export const DEPLOY_FAILURE_PREFIX = 'inspector reported deploy failure: ';

function why(c: { reason?: string; message?: string } | undefined): string {
  return [c?.reason, c?.message].filter(Boolean).join(': ');
}

function time(at: string | undefined, atKind: 'started' | 'finished') {
  return at ? { at, atKind } : {};
}

/**
 * The first boot of the installed system, when Beskar7 (v0.17, with inspector
 * v0.9.0) starts it. An older inspector restarts the server by itself, and the
 * host then has no such condition.
 */
function firstBoot(h: PhysicalHost | undefined): LifecycleStep | null {
  const c = h && condition(h, 'InstalledOSBooted');
  if (!c) {
    return null;
  }
  const done = c.status === 'True';
  return {
    id: 'firstboot',
    title: 'First boot',
    state: done ? 'done' : 'current',
    ...(done ? time(c.lastTransitionTime, 'finished') : {}),
    detail: done
      ? 'Beskar7 turned the server on into its installed system.'
      : 'The image is written. Beskar7 turns the server on into its installed system once it is off.',
    ...(done || !why(c) ? {} : { note: why(c) }),
  };
}

/**
 * The steps of one Beskar7Machine's provisioning run. `host` is the host the
 * machine claimed (its consumerRef names the machine), or undefined when
 * there is none or it could not be read: host-side times are then missing,
 * and the steps follow the machine's phase only.
 */
export function machineLifecycle(m: Beskar7Machine, host?: PhysicalHost): LifecycleStep[] {
  const phase = m.status?.phase ?? '';
  const failed = phase === 'Failed';
  const infra = condition(m, 'InfrastructureReady');
  const assoc = condition(m, 'PhysicalHostAssociated');
  const boot = condition(m, 'BootstrapDataReady');
  const hs = host?.status;
  // How far the run got: the machine's phase, and the host's own run
  // timestamps (cleared on release, so they belong to this claim).
  const reached = Math.max(
    phase === 'Provisioned'
      ? ORDER.indexOf('ready')
      : phase === 'Provisioning'
        ? ORDER.indexOf('deploy')
        : phase === 'Inspecting'
          ? ORDER.indexOf('inspect')
          : assoc?.status === 'True'
            ? ORDER.indexOf('bootstrap')
            : ORDER.indexOf('claim'),
    hs?.deployingTimestamp
      ? ORDER.indexOf('deploy')
      : hs?.inspectionTimestamp || hs?.inspectionPhase
        ? ORDER.indexOf('inspect')
        : 0,
  );
  // A reason Forge does not know still fails a step: the first one reached
  // that the machine's own conditions do not show finished.
  const firstOpen =
    reached <= ORDER.indexOf('claim') && assoc?.status === 'True'
      ? boot?.status === 'True'
        ? ORDER.indexOf('inspect')
        : ORDER.indexOf('bootstrap')
      : reached <= ORDER.indexOf('bootstrap') && boot?.status === 'True' && assoc?.status === 'True'
        ? ORDER.indexOf('inspect')
        : reached;
  const failedId = failed ? (FAILURE_STEP[infra?.reason ?? ''] ?? ORDER[firstOpen]) : '';
  const failedIndex = failedId ? ORDER.indexOf(failedId) : -1;

  const state = (id: string, doneWhen: boolean): StepState => {
    const i = ORDER.indexOf(id);
    if (failedIndex >= 0) {
      return i === failedIndex ? 'failed' : i < failedIndex || doneWhen ? 'done' : 'pending';
    }
    if (doneWhen) {
      return 'done';
    }
    return i === reached ? 'current' : i < reached ? 'done' : 'pending';
  };
  const failure = why(infra) || 'The machine failed without a reason.';
  // Non-terminal hold-ups the machine reports (WaitingForBMC,
  // WaitingForTargetImageDigest, WaitingForNetworkData, ...).
  const waiting =
    !failed && infra?.status === 'False' && infra.reason?.startsWith('Waiting') ? why(infra) : '';

  const steps: LifecycleStep[] = [];

  const claimed = assoc?.status === 'True';
  const hostName = host ? `${host.metadata.namespace}/${host.metadata.name}` : '';
  const claimState = state('claim', claimed);
  steps.push({
    id: 'claim',
    title: 'Host claimed',
    state: claimState,
    ...(claimed ? time(assoc?.lastTransitionTime, 'finished') : {}),
    detail:
      claimState === 'failed'
        ? failure
        : claimed
          ? hostName
            ? `Claimed ${hostName}.`
            : 'A host is claimed.'
          : why(assoc) || 'Looks for a matching Available host.',
  });

  const bootReady = boot?.status === 'True';
  const bootState = state('bootstrap', bootReady);
  steps.push({
    id: 'bootstrap',
    title: 'Bootstrap data',
    state: bootState,
    ...(bootReady ? time(boot?.lastTransitionTime, 'finished') : {}),
    detail:
      bootState === 'failed'
        ? failure
        : bootReady
          ? 'The bootstrap data Secret exists and the host has its bootstrap URL.'
          : why(boot) || 'Waits for the bootstrap provider to write the data Secret.',
  });

  // HostInspected is reset on release, so its True transition belongs to this
  // claim; status.inspectionReport is kept across claims until a wipe.
  const inspected = host ? condition(host, 'HostInspected') : undefined;
  const reportAt = inspected?.status === 'True' ? inspected.lastTransitionTime : undefined;
  const inspectDone = hs?.inspectionPhase === 'Complete' || reached > ORDER.indexOf('inspect');
  const inspectState = state('inspect', inspectDone && failedId !== 'inspect');
  steps.push({
    id: 'inspect',
    title: 'Inspection',
    state: inspectState,
    ...(inspectState === 'done'
      ? time(reportAt, 'finished')
      : inspectState === 'current'
        ? time(hs?.inspectionTimestamp, 'started')
        : {}),
    detail:
      inspectState === 'failed'
        ? failure
        : inspectState === 'done'
          ? 'The inspector booted over the network and reported the hardware.'
          : inspectState === 'current'
            ? `The host boots the inspector${hs?.inspectionPhase ? ` (phase ${hs.inspectionPhase})` : ''}.`
            : 'The host boots the inspection image over the network and reports its hardware.',
  });

  const deployStarted = reached >= ORDER.indexOf('deploy');
  const hwState = state('hardware', deployStarted && failedId !== 'hardware');
  steps.push({
    id: 'hardware',
    title: 'Hardware check',
    state: hwState,
    // The check passes the moment the machine sends the host to Deploying.
    ...(hwState === 'done' ? time(hs?.deployingTimestamp, 'finished') : {}),
    detail:
      hwState === 'failed'
        ? failure
        : m.spec?.hardwareRequirements
          ? "The report is checked against the template's hardware requirements."
          : 'No hardware requirements are set.',
  });

  const ready = !!m.status?.ready;
  const boot1 = failed ? null : firstBoot(host);
  const booting = boot1?.state === 'current';
  const deployState = state('deploy', ready || !!boot1);
  steps.push({
    id: 'deploy',
    title: 'Image written',
    state: deployState,
    ...(deployState === 'done'
      ? time(
          booting
            ? // Set to False when the inspector reported the image written.
              condition(host!, 'InstalledOSBooted')?.lastTransitionTime
            : !boot1 && infra?.status === 'True'
              ? infra.lastTransitionTime
              : undefined,
          'finished',
        )
      : deployState === 'current'
        ? time(hs?.deployingTimestamp, 'started')
        : {}),
    detail:
      deployState === 'failed'
        ? failure
        : deployState === 'current'
          ? 'The inspector writes the digest-pinned image to disk and injects the bootstrap data.'
          : 'The inspector writes the image and reports provisioned.',
  });

  if (boot1) {
    steps.push(boot1);
  }

  steps.push({
    id: 'ready',
    title: 'Machine ready',
    state: ready ? 'done' : failed ? 'pending' : state('ready', false),
    ...(ready && infra?.status === 'True' ? time(infra.lastTransitionTime, 'finished') : {}),
    detail: ready
      ? `Provider ID ${m.spec?.providerID ?? 'set'}. Cluster API now waits for the node to join.`
      : boot1
        ? 'Set once the server is on in its installed system.'
        : 'Set once the host reports the image written.',
  });

  const node = condition(m, 'NodeProviderIDReady');
  if (node) {
    steps.push({
      id: 'node',
      title: 'Node provider ID',
      state: node.status === 'True' ? 'done' : 'current',
      ...(node.status === 'True' ? time(node.lastTransitionTime, 'finished') : {}),
      detail: node.status === 'True' ? "The node carries this machine's provider ID." : why(node),
    });
  }

  if (waiting) {
    // Before its inspection a machine can wait with no step under way.
    const cur =
      steps.find((s) => s.state === 'current') ??
      (m.metadata.deletionTimestamp ? undefined : steps.find((s) => s.state === 'pending'));
    if (cur) {
      cur.note = waiting;
    }
  }

  if (m.metadata.deletionTimestamp) {
    // The run stops here: unfinished steps will not be reached.
    for (const s of steps) {
      if (s.state === 'current') {
        s.state = 'pending';
        delete s.at;
        delete s.atKind;
        delete s.note;
      }
    }
    steps.push({
      id: 'release',
      title: 'Release',
      state: 'current',
      ...time(m.metadata.deletionTimestamp, 'started'),
      detail:
        'The machine is being deleted: Beskar7 powers the host off and releases it. A host with cleaning enabled then wipes its disk metadata before it is Available.',
    });
  }
  return steps;
}

/**
 * What the host itself records about its current run, and about a cleaning
 * run after release. Only steps the host has evidence for are listed; an
 * Available host with no history yields an empty list. Timeouts the machine
 * enforces are not visible here: the machine's page has the run's outcome.
 */
export function hostLifecycle(h: PhysicalHost): LifecycleStep[] {
  const s = h.status;
  const st = s?.state ?? '';
  const steps: LifecycleStep[] = [];
  const claimed = !!h.spec?.consumerRef?.name;
  const errored = st === 'Error';
  const deployFailed = errored && !!s?.errorMessage?.startsWith(DEPLOY_FAILURE_PREFIX);
  // Error for another reason (a BMC outage, say) holds the run; it is not its outcome.
  const errorNote = errored && !deployFailed ? s?.errorMessage || 'The host is in Error.' : '';

  if (claimed) {
    steps.push({
      id: 'claim',
      title: 'Claimed',
      state: 'done',
      detail: `By Beskar7Machine ${h.spec?.consumerRef?.namespace ? h.spec.consumerRef.namespace + '/' : ''}${h.spec?.consumerRef?.name}.`,
    });
  }
  if (claimed && (s?.inspectionTimestamp || s?.inspectionPhase)) {
    const phase = s?.inspectionPhase ?? '';
    const failedRun = phase === 'Failed' || phase === 'Timeout';
    const done = phase === 'Complete';
    const inspected = condition(h, 'HostInspected');
    steps.push({
      id: 'inspect',
      title: 'Inspection',
      state: failedRun ? 'failed' : done ? 'done' : 'current',
      ...(done
        ? time(inspected?.status === 'True' ? inspected.lastTransitionTime : undefined, 'finished')
        : failedRun
          ? {}
          : time(s?.inspectionTimestamp, 'started')),
      detail: failedRun
        ? `Inspection ${phase === 'Timeout' ? 'timed out' : 'failed'}.`
        : done
          ? 'Hardware reported.'
          : `In progress${phase ? ` (phase ${phase})` : ''}.`,
    });
  }
  const boot1 = claimed && !errored ? firstBoot(h) : null;
  if (claimed && (s?.deployingTimestamp || st === 'Deploying' || st === 'Ready')) {
    const written = st === 'Ready' || !!boot1;
    steps.push({
      id: 'deploy',
      title: 'Image written',
      state: written ? 'done' : deployFailed ? 'failed' : 'current',
      ...(boot1?.state === 'current'
        ? time(condition(h, 'InstalledOSBooted')?.lastTransitionTime, 'finished')
        : written || deployFailed
          ? {}
          : time(s?.deployingTimestamp, 'started')),
      detail:
        st === 'Ready'
          ? 'The inspector reported the image written. The host is Ready.'
          : written
            ? 'The inspector reported the image written.'
            : deployFailed
              ? s!.errorMessage!.slice(DEPLOY_FAILURE_PREFIX.length) || 'The deploy failed.'
              : 'The inspector writes the image to disk.',
    });
  }
  if (boot1) {
    steps.push(boot1);
  }
  if (errorNote) {
    const cur = steps.find((x) => x.state === 'current');
    if (cur) {
      cur.note = errorNote;
    }
  }

  const run = s?.inspection;
  if (!claimed && (st === 'Onboarding' || run?.phase)) {
    const inventoried = condition(h, 'HardwareInventoried');
    const phase = run?.phase ?? '';
    const running = st === 'Onboarding';
    const ended: StepState = phase === 'Complete' ? 'done' : 'failed';
    // From v0.17 the message can also say what the next run waits for.
    const outcome = run?.message?.startsWith('Waiting for') ? inventoried?.message : run?.message;
    steps.push({
      id: 'onboard',
      title: running ? 'Inspection before a claim' : 'Last inspection before a claim',
      state: running ? 'current' : ended,
      ...(running ? time(run?.startedAt, 'started') : time(run?.completedAt, 'finished')),
      detail: running
        ? phase === 'Complete'
          ? 'Hardware reported. Beskar7 forces the server off.'
          : run?.startedAt
            ? 'The server was booted into the inspector, which has not reported yet.'
            : 'Beskar7 boots the server into the inspector.'
        : phase === 'Complete'
          ? inventoried?.reason === 'ReportCleared'
            ? 'Hardware reported. A later cleaning cleared the report.'
            : 'Hardware reported.'
          : `The run ${phase === 'Timeout' ? 'timed out' : 'failed'}.`,
      // After a run the message says why it failed, or why a later request was ignored.
      ...(!running && outcome && (ended === 'failed' || outcome.startsWith('Ignored'))
        ? { note: outcome }
        : running && inventoried?.reason === 'WaitingForBootHook'
          ? { note: why(inventoried) }
          : {}),
    });
  }

  const cleaned = condition(h, 'HostCleaned');
  if (st === 'Cleaning' || s?.cleaning?.startedAt) {
    steps.push({
      id: 'clean',
      title: 'Cleaning',
      state: 'current',
      ...time(s?.cleaning?.startedAt, 'started'),
      detail: 'The inspector wipes the disk metadata before the host is Available again.',
      ...(cleaned?.status === 'False' && cleaned.reason ? { note: why(cleaned) } : {}),
    });
  } else if (cleaned && !claimed) {
    const r = cleaned.reason ?? '';
    // Upstream holds a host in Error only for these two (cleaningHeld).
    const cleanFailed = r === 'CleaningFailed' || r === 'CleaningTimedOut';
    const st2: StepState =
      cleaned.status === 'True'
        ? 'done'
        : cleanFailed
          ? 'failed'
          : r === 'CleaningSkipped'
            ? 'skipped'
            : 'pending';
    steps.push({
      id: 'clean',
      title: 'Last cleaning',
      state: st2,
      ...(st2 === 'done' ? time(cleaned.lastTransitionTime, 'finished') : {}),
      detail: why(cleaned),
    });
  }
  return steps;
}
