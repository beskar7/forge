import { type Beskar7Machine, type PhysicalHost, condition } from '../../core/k8s';

/**
 * Provisioning lifecycle, built only from what Beskar7 records: status
 * timestamps, condition transition times and phases. Beskar7 emits almost no
 * events, so they are not used. A step without a recorded time shows none;
 * Forge never estimates one.
 */
export type StepState = 'done' | 'current' | 'failed' | 'pending';

export interface LifecycleStep {
  id: string;
  title: string;
  state: StepState;
  /** When the step finished (done), started (current) or failed, when Beskar7 recorded it. */
  at?: string;
  detail: string;
}

/** Terminal reasons on InfrastructureReady (Beskar7Machine phase Failed), by the step they fail. */
const FAILURE_STEP: Record<string, string> = {
  InvalidHostSelector: 'claim',
  PhysicalHostAssociationFailed: 'claim',
  BootstrapDataUnavailable: 'bootstrap',
  PhysicalHostError: 'inspect',
  InspectionTimedOut: 'inspect',
  InspectionFailed: 'inspect',
  HardwareRequirementsNotMet: 'hardware',
  DeploymentTimedOut: 'deploy',
  DeploymentFailed: 'deploy',
};

const ORDER = ['claim', 'bootstrap', 'inspect', 'hardware', 'deploy', 'ready'];

function why(c: { reason?: string; message?: string } | undefined): string {
  return [c?.reason, c?.message].filter(Boolean).join(': ');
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
  const failedStep = failed ? (FAILURE_STEP[infra?.reason ?? ''] ?? '') : '';
  const failedIndex = failedStep ? ORDER.indexOf(failedStep) : -1;
  // How far the run got, from the machine's phase (also without the host).
  const reached =
    phase === 'Provisioned'
      ? ORDER.indexOf('ready')
      : phase === 'Provisioning'
        ? ORDER.indexOf('deploy')
        : phase === 'Inspecting'
          ? ORDER.indexOf('inspect')
          : assoc?.status === 'True'
            ? ORDER.indexOf('bootstrap')
            : ORDER.indexOf('claim');

  const state = (id: string, doneWhen: boolean): StepState => {
    const i = ORDER.indexOf(id);
    if (failedIndex >= 0) {
      return i < failedIndex || (doneWhen && i !== failedIndex)
        ? 'done'
        : i === failedIndex
          ? 'failed'
          : 'pending';
    }
    if (doneWhen) {
      return 'done';
    }
    return i === reached ? 'current' : i < reached ? 'done' : 'pending';
  };
  const failure = why(infra);

  const steps: LifecycleStep[] = [];

  const claimed = assoc?.status === 'True';
  const hostName = host ? `${host.metadata.namespace}/${host.metadata.name}` : '';
  steps.push({
    id: 'claim',
    title: 'Host claimed',
    state: state('claim', claimed),
    at: claimed ? assoc?.lastTransitionTime : undefined,
    detail: claimed
      ? hostName
        ? `Claimed ${hostName}.`
        : 'A host is claimed.'
      : failedStep === 'claim'
        ? failure
        : why(assoc) || 'Waiting for a matching Available host.',
  });

  const bootReady = boot?.status === 'True';
  steps.push({
    id: 'bootstrap',
    title: 'Bootstrap data',
    state: state('bootstrap', bootReady),
    at: bootReady ? boot?.lastTransitionTime : undefined,
    detail: bootReady
      ? 'The bootstrap data Secret exists and the host has its bootstrap URL.'
      : failedStep === 'bootstrap'
        ? failure
        : why(boot) || 'Waiting for the bootstrap provider to write the data Secret.',
  });

  // HostInspected is reset on release, so its True transition belongs to this
  // claim; status.inspectionReport is kept across claims until a wipe.
  const inspected = host ? condition(host, 'HostInspected') : undefined;
  const reportAt = inspected?.status === 'True' ? inspected.lastTransitionTime : undefined;
  const inspectDone = hs?.inspectionPhase === 'Complete' || reached > ORDER.indexOf('inspect');
  const inspectState = state('inspect', inspectDone && failedStep !== 'inspect');
  steps.push({
    id: 'inspect',
    title: 'Inspection',
    state: inspectState,
    at:
      inspectState === 'done'
        ? reportAt
        : inspectState === 'current'
          ? hs?.inspectionTimestamp
          : inspectState === 'failed'
            ? (infra?.lastTransitionTime ?? hs?.inspectionTimestamp)
            : undefined,
    detail:
      inspectState === 'failed'
        ? failure
        : inspectState === 'done'
          ? 'The inspector booted over the network and reported the hardware.'
          : inspectState === 'current'
            ? `The host boots the inspector${hs?.inspectionPhase ? ` (phase ${hs.inspectionPhase})` : ''}.`
            : 'The host boots the inspection image over the network and reports its hardware.',
  });

  const deployStarted = !!hs?.deployingTimestamp || reached >= ORDER.indexOf('deploy');
  const hwState = state('hardware', deployStarted && failedStep !== 'hardware');
  steps.push({
    id: 'hardware',
    title: 'Hardware check',
    state: hwState,
    // The check passes the moment the machine sends the host to Deploying.
    at:
      hwState === 'done'
        ? hs?.deployingTimestamp
        : hwState === 'failed'
          ? infra?.lastTransitionTime
          : undefined,
    detail:
      hwState === 'failed'
        ? failure
        : m.spec?.hardwareRequirements
          ? "The report is checked against the template's hardware minimums."
          : 'No hardware minimums are set.',
  });

  const ready = !!m.status?.ready;
  const deployState = state('deploy', ready);
  steps.push({
    id: 'deploy',
    title: 'Image written',
    state: deployState,
    at:
      deployState === 'done'
        ? infra?.status === 'True'
          ? infra.lastTransitionTime
          : undefined
        : deployState === 'current'
          ? hs?.deployingTimestamp
          : deployState === 'failed'
            ? infra?.lastTransitionTime
            : undefined,
    detail:
      deployState === 'failed'
        ? failure
        : deployState === 'current'
          ? 'The inspector writes the digest-pinned image to disk and injects the bootstrap data.'
          : 'The inspector writes the image and reports provisioned.',
  });

  steps.push({
    id: 'ready',
    title: 'Machine ready',
    state: ready ? 'done' : failed ? 'pending' : state('ready', false),
    at: ready && infra?.status === 'True' ? infra.lastTransitionTime : undefined,
    detail: ready
      ? `Provider ID ${m.spec?.providerID ?? 'set'}. Cluster API now waits for the node to join.`
      : 'Set once the host reports the image written.',
  });

  const node = condition(m, 'NodeProviderIDReady');
  if (node) {
    steps.push({
      id: 'node',
      title: 'Node provider ID',
      state: node.status === 'True' ? 'done' : 'current',
      at: node.lastTransitionTime,
      detail: node.status === 'True' ? "The node carries this machine's provider ID." : why(node),
    });
  }

  if (m.metadata.deletionTimestamp) {
    steps.push({
      id: 'release',
      title: 'Release',
      state: 'current',
      at: m.metadata.deletionTimestamp,
      detail:
        'The machine is being deleted: Beskar7 powers the host off and releases it (with a metadata wipe first when the host has cleaning enabled).',
    });
  }
  return steps;
}

/**
 * What the host itself records about its current or last run, and about a
 * cleaning run after release. Only steps the host has evidence for are
 * listed; an Available host with no history yields an empty list.
 */
export function hostLifecycle(h: PhysicalHost): LifecycleStep[] {
  const s = h.status;
  const st = s?.state ?? '';
  const steps: LifecycleStep[] = [];
  const claimed = !!h.spec?.consumerRef?.name;
  const errored = st === 'Error';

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
      at: done
        ? inspected?.status === 'True'
          ? inspected.lastTransitionTime
          : undefined
        : s?.inspectionTimestamp,
      detail: failedRun
        ? `Inspection ${phase === 'Timeout' ? 'timed out' : 'failed'}.`
        : done
          ? 'Hardware reported.'
          : `In progress${phase ? ` (phase ${phase})` : ''}.`,
    });
  }
  if (claimed && (s?.deployingTimestamp || st === 'Deploying' || st === 'Ready')) {
    const deployFailed = errored && !!s?.deployingTimestamp;
    steps.push({
      id: 'deploy',
      title: 'Image written',
      state: st === 'Ready' ? 'done' : deployFailed ? 'failed' : 'current',
      at: st === 'Ready' ? undefined : s?.deployingTimestamp,
      detail:
        st === 'Ready'
          ? 'The inspector reported the image written. The host is Ready.'
          : deployFailed
            ? s?.errorMessage || 'The run failed.'
            : 'The inspector writes the image to disk.',
    });
  }
  const cleaned = condition(h, 'HostCleaned');
  if (st === 'Cleaning' || s?.cleaning?.startedAt) {
    steps.push({
      id: 'clean',
      title: 'Cleaning',
      state: 'current',
      at: s?.cleaning?.startedAt,
      detail: 'The inspector wipes the disk metadata before the host is Available again.',
    });
  } else if (cleaned && !claimed) {
    steps.push({
      id: 'clean',
      title: 'Cleaning',
      state: cleaned.status === 'True' ? 'done' : errored ? 'failed' : 'pending',
      at: cleaned.lastTransitionTime,
      detail: why(cleaned),
    });
  }
  return steps;
}
