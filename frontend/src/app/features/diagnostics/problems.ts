import {
  PAUSED_ANNOTATION,
  type Beskar7Machine,
  type Condition,
  type KubeObject,
  type PhysicalHost,
  bootHookOwners,
  condition,
} from '../../core/k8s';
import { awaitsReport, bootHeld } from '../../core/host-inspection';
import type { CapiCluster, CapiMachine } from '../clusters/cluster-view';
import { CLUSTER_NAME_LABEL } from '../clusters/cluster-view';
import { DEPLOY_FAILURE_PREFIX } from '../../shared/lifecycle/lifecycle';
import { ADVICE } from './advice';

/**
 * error: failed or held until someone acts. warning: not progressing, or
 * degraded. info: worth knowing while looking for a cause.
 */
export type Severity = 'error' | 'warning' | 'info';

export interface Problem {
  key: string;
  severity: Severity;
  kind: string;
  namespace: string;
  name: string;
  /** Forge page that shows the object. */
  link: string[];
  reason: string;
  /** What the controller reports, unchanged. */
  message: string;
  advice: string;
  /** Since when the object has not been as it should, or is being deleted. */
  since?: string;
}

export interface Sources {
  hosts: PhysicalHost[];
  machines: Beskar7Machine[];
  clusters: CapiCluster[];
  capiMachines: CapiMachine[];
}

const MINUTE = 60_000;
/** Ordinary provisioning passes through the waiting reasons for a moment. */
const WAIT_GRACE = 5 * MINUTE;
/**
 * Longer than a whole run with Beskar7's default timeouts (10 minutes to
 * inspect, 20 to write the image), and than a first control plane needs
 * before workers get their bootstrap data.
 */
const RUN_GRACE = 45 * MINUTE;
const INIT_GRACE = 60 * MINUTE;
/** Beskar7 releases a host within about two minutes. */
const DELETE_GRACE = 10 * MINUTE;
/** A host boots its image and joins within this, normally. */
const JOIN_GRACE = 30 * MINUTE;

/** Reasons that mean something outside the run is missing. Others are ordinary progress for a while. */
const WAITS_ON_OTHERS = new Set([
  'WaitingForPhysicalHost',
  'NoMatchingPhysicalHost',
  'PoolNotAvailable',
  'PhysicalHostAssociationFailed',
  'WaitingForBMC',
  'WaitingForNetworkData',
  'WaitingForTargetImageDigest',
  'WaitingForBootHook',
  'BootstrapCredentialsConflict',
]);

const RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

function olderThan(ts: string | undefined, ms: number, now: number): boolean {
  const t = Date.parse(ts ?? '');
  return !Number.isNaN(t) && now - t > ms;
}

function problem(
  o: KubeObject,
  link: string[],
  p: Pick<Problem, 'severity' | 'reason'> & Partial<Problem>,
): Problem {
  const namespace = o.metadata.namespace ?? '';
  return {
    key: `${o.kind}/${namespace}/${o.metadata.name}/${p.reason}`,
    kind: o.kind,
    namespace,
    name: o.metadata.name,
    link,
    message: '',
    advice: ADVICE[p.reason] ?? '',
    ...p,
  };
}

/**
 * The latest change of any of the conditions. A condition keeps its
 * transition time while only its reason changes, so the step it reports can
 * have begun no earlier than the last change around it.
 */
function lastChange(conditions: (Condition | undefined)[]): string | undefined {
  return conditions
    .map((c) => c?.lastTransitionTime)
    .filter((t): t is string => !!t)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

/** Deletion that takes longer than it should, and pauses. */
function common(o: KubeObject, link: string[], now: number, paused: boolean): Problem[] {
  const out: Problem[] = [];
  const deleted = o.metadata.deletionTimestamp;
  if (deleted && olderThan(deleted, DELETE_GRACE, now)) {
    const held = o.metadata.finalizers ?? [];
    out.push(
      problem(o, link, {
        severity: 'warning',
        reason: 'DeletionPending',
        message: held.length ? `Held by finalizers: ${held.join(', ')}` : '',
        advice: paused
          ? 'The object is paused, so its controller does not finish the deletion. Resume it.'
          : 'The controller that owns the finalizer has not finished. Check that it runs and what it reports. Removing a finalizer by hand skips that work.',
        since: deleted,
      }),
    );
  }
  if (paused) {
    out.push(
      problem(o, link, {
        severity: 'info',
        reason: 'Paused',
        advice:
          o.kind === 'PhysicalHost'
            ? 'Beskar7 does not act on this host. It can still be claimed by a machine.'
            : o.kind === 'Cluster' && !(o as CapiCluster).spec?.paused
              ? 'Only the annotation is set: Cluster API does not act on the Cluster object, but Beskar7 still acts on its machines. Set spec.paused to pause those too.'
              : o.kind === 'Cluster'
                ? 'Controllers act neither on the cluster nor on its machines until it is resumed.'
                : o.kind === 'Machine'
                  ? 'Cluster API does not act on this machine until it is resumed.'
                  : 'Beskar7 does not act on this machine until it is resumed.',
      }),
    );
  }
  return out;
}

/** The Paused condition also covers a pause of the whole cluster. */
function isPaused(o: KubeObject & { status?: { conditions?: Condition[] } }): boolean {
  return (
    PAUSED_ANNOTATION in (o.metadata.annotations ?? {}) || condition(o, 'Paused')?.status === 'True'
  );
}

export function hostProblems(h: PhysicalHost, now: number): Problem[] {
  const link = ['/hosts', h.metadata.namespace ?? '', h.metadata.name];
  const paused = isPaused(h);
  const out = common(h, link, now, paused);
  const inError = h.status?.state === 'Error';
  const redfish = condition(h, 'RedfishConnectionReady');
  const cleaned = condition(h, 'HostCleaned');
  const network = condition(h, 'NetworkDataReady');
  const cleaningHeld =
    cleaned?.status === 'False' &&
    (cleaned.reason === 'CleaningFailed' || cleaned.reason === 'CleaningTimedOut');

  // A failed run or a held wipe is what keeps the host in Error. The BMC can
  // be unreachable at the same time, which is a problem of its own.
  const runFailure = h.status?.errorMessage?.startsWith(DEPLOY_FAILURE_PREFIX)
    ? 'DeploymentFailed'
    : h.status?.inspectionPhase === 'Timeout'
      ? 'InspectionTimedOut'
      : '';
  const bmcFault = redfish?.status === 'False' ? redfish : undefined;
  const bmcIsCause = inError && !cleaningHeld && !runFailure && !!bmcFault;

  if (inError && !bmcIsCause) {
    out.push(
      problem(h, link, {
        severity: 'error',
        reason: (cleaningHeld ? cleaned?.reason : runFailure) || 'Error',
        message: h.status?.errorMessage || (cleaningHeld ? (cleaned?.message ?? '') : ''),
        // No time: HostCleaned is False from the release on, not from the failure.
      }),
    );
  } else if (!inError && !bmcFault && h.status?.errorMessage) {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: 'ErrorReported',
        message: h.status.errorMessage,
      }),
    );
  }
  if (bmcFault) {
    out.push(
      problem(h, link, {
        severity: bmcIsCause ? 'error' : 'warning',
        reason: bmcFault.reason || 'RedfishConnectionReady',
        message: bmcFault.message || (bmcIsCause ? (h.status?.errorMessage ?? '') : ''),
        since: bmcFault.lastTransitionTime,
      }),
    );
  }
  const released = lastChange([
    cleaned,
    condition(h, 'HostAvailable'),
    condition(h, 'HostInspected'),
  ]);
  if (
    cleaned?.status === 'False' &&
    (cleaned.reason === 'CleaningNotConfigured' ||
      (cleaned.reason === 'CleaningPending' && !paused && olderThan(released, DELETE_GRACE, now)))
  ) {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: cleaned.reason,
        message: cleaned.message ?? '',
      }),
    );
  }
  const inventoried = condition(h, 'HardwareInventoried');
  // It stays on a host that is claimed later, where it no longer matters.
  if (
    !h.spec?.consumerRef &&
    inventoried?.status === 'False' &&
    (inventoried.reason === 'OnboardingTimedOut' || inventoried.reason === 'OnboardingFailed')
  ) {
    out.push(
      problem(h, link, {
        // By policy no machine can claim it until a run has reported.
        severity: awaitsReport(h) ? 'warning' : 'info',
        reason: inventoried.reason,
        message: inventoried.message ?? '',
        since: inventoried.lastTransitionTime,
      }),
    );
  }
  const hold = bootHeld(h);
  // While the BMC does not answer, Beskar7 cannot take back a hold whose hooks are gone.
  const hooked = bootHookOwners(h).length > 0;
  const waitsForHook = h.status?.inspection?.message?.startsWith('Waiting for pre-boot hooks');
  if (hold && hooked && !paused && olderThan(hold.lastTransitionTime, WAIT_GRACE, now)) {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: 'WaitingForBootHook',
        message: hold.message ?? '',
        // HostCleaned can be False since before the hold.
        ...(hold.type === 'InspectorBooted' ? { since: hold.lastTransitionTime } : {}),
      }),
    );
  } else if (!hold && hooked && !paused && !h.spec?.consumerRef && waitsForHook) {
    out.push(
      problem(h, link, {
        severity: 'info',
        reason: 'WaitingForBootHook',
        message: h.status?.inspection?.message ?? '',
      }),
    );
  }
  const booted = condition(h, 'InstalledOSBooted');
  if (
    booted?.status === 'False' &&
    !hold &&
    !paused &&
    !bmcFault &&
    olderThan(booted.lastTransitionTime, DELETE_GRACE, now)
  ) {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: booted.reason || 'InstalledOSBooted',
        message: booted.message ?? '',
        since: booted.lastTransitionTime,
      }),
    );
  }
  if (network?.status === 'False') {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: network.reason || 'NetworkDataReady',
        message: network.message ?? '',
        since: network.lastTransitionTime,
      }),
    );
  }
  if (!h.status?.state && !paused && olderThan(h.metadata.creationTimestamp, WAIT_GRACE, now)) {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: 'NotReconciled',
        advice:
          'Beskar7 has not reported a state for this host. Check that the manager runs and watches this namespace.',
        since: h.metadata.creationTimestamp,
      }),
    );
  }
  return out;
}

/** A machine that does not progress, or that lost its host after it was ready. */
function heldMachine(m: Beskar7Machine, link: string[], now: number): Problem[] {
  const associated = condition(m, 'PhysicalHostAssociated');
  const infra = condition(m, 'InfrastructureReady');
  // status.ready stays true when the host is lost later on.
  const steps = m.status?.ready
    ? [associated, infra]
    : [associated, condition(m, 'BootstrapDataReady'), infra];
  // The first step that is held up explains the later ones.
  const held = steps.find((c) => c?.status === 'False');
  if (!held) {
    return !m.status?.conditions?.length &&
      !m.status?.phase &&
      olderThan(m.metadata.creationTimestamp, WAIT_GRACE, now)
      ? [
          problem(m, link, {
            severity: 'warning',
            reason: 'NotReconciled',
            advice:
              'Beskar7 has not reported anything for this machine. Check that the manager runs and watches this namespace, and that a Cluster API Machine owns it.',
            since: m.metadata.creationTimestamp,
          }),
        ]
      : [];
  }
  const reason = held.reason || held.type;
  const since = lastChange(steps);
  if (!olderThan(since, WAITS_ON_OTHERS.has(reason) ? WAIT_GRACE : RUN_GRACE, now)) {
    return [];
  }
  // Beskar7 also uses these reasons when the machine's own host is gone. Its
  // provider ID still names that host, so no other host can take its place.
  const lostHost =
    !!m.spec?.providerID &&
    (reason === 'WaitingForPhysicalHost' || reason === 'NoMatchingPhysicalHost');
  return [
    problem(m, link, {
      severity: 'warning',
      reason,
      message: held.message ?? '',
      since,
      ...(lostHost
        ? {
            advice:
              'The machine already ran on the host its provider ID names, and that host is missing or no longer claimed by it. Another host cannot take its place, so do not free or relabel one for it. Find out what happened to that host.',
          }
        : m.status?.ready && reason === 'WaitingForHostAdoption'
          ? {
              advice:
                'The machine lost the host its provider ID names and then claimed another one, which it can never use. It does not recover by itself. Find out what happened to the first host before you replace the machine.',
            }
          : {}),
    }),
  ];
}

export function machineProblems(m: Beskar7Machine, now: number): Problem[] {
  const link = ['/machines', m.metadata.namespace ?? '', m.metadata.name];
  const paused = isPaused(m);
  const out = common(m, link, now, paused);
  const infra = condition(m, 'InfrastructureReady');
  if (m.status?.phase === 'Failed') {
    out.push(
      problem(m, link, {
        severity: 'error',
        reason: infra?.reason || 'Failed',
        // No time: a final failure reuses a condition that was already False.
        message: infra?.message ?? '',
      }),
    );
  } else if (!m.metadata.deletionTimestamp && !paused) {
    out.push(...heldMachine(m, link, now));
  }
  const claim = condition(m, 'PoolClaimValid');
  if (claim?.status === 'False') {
    out.push(
      problem(m, link, {
        severity: 'error',
        reason: claim.reason || 'PoolClaimValid',
        message: claim.message ?? '',
        since: claim.lastTransitionTime,
      }),
    );
  }
  const node = condition(m, 'NodeProviderIDReady');
  if (node?.status === 'False' && node.reason === 'NodeProviderIDMismatch') {
    out.push(
      problem(m, link, {
        severity: 'error',
        reason: node.reason,
        message: node.message ?? '',
        since: node.lastTransitionTime,
      }),
    );
  }
  return out;
}

export function clusterProblems(c: CapiCluster, now: number): Problem[] {
  const link = ['/clusters', c.metadata.namespace ?? '', c.metadata.name];
  const paused = !!c.spec?.paused || isPaused(c);
  const out = common(c, link, now, paused);
  const failure = c.status?.failureMessage || c.status?.deprecated?.v1beta1?.failureMessage || '';
  if (failure || c.status?.phase === 'Failed') {
    out.push(problem(c, link, { severity: 'error', reason: 'Failed', message: failure }));
  } else if (!c.metadata.deletionTimestamp && !paused) {
    out.push(...heldCluster(c, link, now));
  }
  return out;
}

function heldCluster(c: CapiCluster, link: string[], now: number): Problem[] {
  const init = c.status?.initialization;
  const infra = condition(c, 'InfrastructureReady');
  const available = condition(c, 'Available');
  if (!(init?.infrastructureProvisioned || c.status?.infrastructureReady)) {
    return olderThan(c.metadata.creationTimestamp, WAIT_GRACE, now)
      ? [
          problem(c, link, {
            severity: 'warning',
            reason: infra?.reason || 'InfrastructureNotReady',
            message: infra?.message ?? '',
            advice:
              c.spec?.infrastructureRef?.kind === 'Beskar7Cluster'
                ? 'The cluster’s infrastructure is not ready. Check that its Beskar7Cluster exists and has a control plane endpoint.'
                : 'The cluster’s infrastructure is not ready. Check the object its infrastructureRef names.',
            since: c.metadata.creationTimestamp,
          }),
        ]
      : [];
  }
  if (!(init?.controlPlaneInitialized || c.status?.controlPlaneReady)) {
    // Without a control plane provider Cluster API never marks this.
    return c.spec?.controlPlaneRef && olderThan(c.metadata.creationTimestamp, INIT_GRACE, now)
      ? [
          problem(c, link, {
            severity: 'warning',
            reason: 'ControlPlaneNotInitialized',
            advice:
              'The first control plane node has not come up. Check that machine and its host, then the control plane object.',
            since: c.metadata.creationTimestamp,
          }),
        ]
      : [];
  }
  // Available is False from the creation on, and again whenever workers are
  // added: new workers get the time a whole run takes.
  const workers = condition(c, 'WorkersAvailable');
  const onlyWorkers =
    workers?.status === 'False' &&
    !['ControlPlaneAvailable', 'RemoteConnectionProbe', 'InfrastructureReady'].some(
      (t) => condition(c, t)?.status === 'False',
    );
  const since = lastChange([
    available,
    condition(c, 'ControlPlaneInitialized'),
    onlyWorkers ? workers : undefined,
  ]);
  return available?.status === 'False' &&
    olderThan(since, onlyWorkers ? RUN_GRACE : WAIT_GRACE, now)
    ? [
        problem(c, link, {
          severity: 'warning',
          reason: available.reason || 'NotAvailable',
          message: available.message ?? '',
          since,
        }),
      ]
    : [];
}

/** Cluster API Machines: only what the Beskar7Machine cannot show. */
export function capiMachineProblems(
  m: CapiMachine,
  cluster: CapiCluster | undefined,
  now: number,
): Problem[] {
  const name = clusterName(m);
  const link = name ? ['/clusters', m.metadata.namespace ?? '', name] : [];
  const paused = isPaused(m);
  const out = common(m, link, now, paused);
  const deleting = condition(m, 'Deleting');
  for (const p of out) {
    if (p.reason === 'DeletionPending' && !paused) {
      p.message = [deleting?.message, p.message].filter(Boolean).join(' · ');
      p.advice =
        'Cluster API drains the node, then waits for Beskar7 to release the host. A pod that may not be evicted holds the drain.';
    }
  }
  const infra = condition(m, 'InfrastructureReady');
  if (
    // Without a control plane provider Cluster API has no access to the
    // workload cluster and never links nodes, however healthy they are.
    (cluster?.spec?.controlPlaneRef || cluster?.status?.initialization?.controlPlaneInitialized) &&
    m.status?.phase === 'Provisioned' &&
    !m.status.nodeRef?.name &&
    !m.metadata.deletionTimestamp &&
    !paused &&
    infra?.status === 'True' &&
    olderThan(infra.lastTransitionTime, JOIN_GRACE, now)
  ) {
    out.push(
      problem(m, link, {
        severity: 'warning',
        reason: 'NodeNotLinked',
        advice:
          'The image is on the host, but Cluster API has not linked a node to the machine. The node did not join, or it has another provider ID, or the management cluster cannot reach the workload cluster. Look at the node in the workload cluster before you replace the machine: replacing it wipes the host.',
        message: m.spec?.providerID ? `Expected provider ID ${m.spec.providerID}` : '',
        since: infra.lastTransitionTime,
      }),
    );
  }
  return out;
}

function clusterName(m: CapiMachine): string {
  return m.spec?.clusterName ?? m.metadata.labels?.[CLUSTER_NAME_LABEL] ?? '';
}

/** Every problem, worst first, then the most recent change. */
export function findProblems(s: Sources, now: number): Problem[] {
  const clusters = new Map(
    s.clusters.map((c) => [`${c.metadata.namespace ?? ''}/${c.metadata.name}`, c]),
  );
  return [
    ...s.hosts.flatMap((h) => hostProblems(h, now)),
    ...s.machines.flatMap((m) => machineProblems(m, now)),
    ...s.clusters.flatMap((c) => clusterProblems(c, now)),
    ...s.capiMachines.flatMap((m) =>
      capiMachineProblems(m, clusters.get(`${m.metadata.namespace ?? ''}/${clusterName(m)}`), now),
    ),
  ].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      (Date.parse(b.since ?? '') || 0) - (Date.parse(a.since ?? '') || 0) ||
      a.key.localeCompare(b.key),
  );
}
