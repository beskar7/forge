import { type Beskar7Machine, type KubeObject, type PhysicalHost, condition } from '../../core/k8s';
import type { CapiCluster, CapiMachine } from '../clusters/cluster-view';
import { CLUSTER_NAME_LABEL, PAUSED_ANNOTATION } from '../clusters/cluster-view';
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
  /**
   * When the condition last changed, or the deletion began. A condition
   * keeps this time while its reason changes, so it can predate the reason.
   */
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
/** Beskar7 releases a host within about two minutes. */
const DELETE_GRACE = 10 * MINUTE;
/** A host boots its image and joins within this, normally. */
const JOIN_GRACE = 30 * MINUTE;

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
                : 'Beskar7 does not act on this machine until it is resumed.',
      }),
    );
  }
  return out;
}

function annotatedPause(o: KubeObject): boolean {
  return PAUSED_ANNOTATION in (o.metadata.annotations ?? {});
}

export function hostProblems(h: PhysicalHost, now: number): Problem[] {
  const link = ['/hosts', h.metadata.namespace ?? '', h.metadata.name];
  const out = common(h, link, now, annotatedPause(h));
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
        since: cleaningHeld ? cleaned?.lastTransitionTime : undefined,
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
  if (cleaned?.status === 'False' && cleaned.reason === 'CleaningNotConfigured') {
    out.push(
      problem(h, link, {
        severity: 'warning',
        reason: cleaned.reason,
        message: cleaned.message ?? '',
        since: cleaned.lastTransitionTime,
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
  if (!h.status?.state && olderThan(h.metadata.creationTimestamp, WAIT_GRACE, now)) {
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

export function machineProblems(m: Beskar7Machine, now: number): Problem[] {
  const link = ['/machines', m.metadata.namespace ?? '', m.metadata.name];
  const out = common(m, link, now, annotatedPause(m));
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
  } else if (!m.metadata.deletionTimestamp && !m.status?.ready) {
    // The first step that is held up explains the later ones. Only reasons
    // with advice count: others are ordinary progress.
    const held = ['PhysicalHostAssociated', 'BootstrapDataReady', 'InfrastructureReady']
      .map((t) => condition(m, t))
      .find((c) => c?.status === 'False' && c.reason && c.reason in ADVICE);
    if (held && olderThan(held.lastTransitionTime, WAIT_GRACE, now)) {
      out.push(
        problem(m, link, {
          severity: 'warning',
          reason: held.reason!,
          message: held.message ?? '',
          since: held.lastTransitionTime,
        }),
      );
    }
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
  const out = common(c, link, now, !!c.spec?.paused || annotatedPause(c));
  const failure = c.status?.failureMessage || c.status?.deprecated?.v1beta1?.failureMessage || '';
  const available = condition(c, 'Available');
  if (failure || c.status?.phase === 'Failed') {
    out.push(problem(c, link, { severity: 'error', reason: 'Failed', message: failure }));
  } else if (
    !c.metadata.deletionTimestamp &&
    c.status?.initialization?.controlPlaneInitialized &&
    available?.status === 'False' &&
    olderThan(available.lastTransitionTime, WAIT_GRACE, now)
  ) {
    out.push(
      problem(c, link, {
        severity: 'warning',
        reason: available.reason || 'NotAvailable',
        message: available.message ?? '',
        since: available.lastTransitionTime,
      }),
    );
  }
  return out;
}

/** Cluster API Machines: only what the Beskar7Machine cannot show. */
export function capiMachineProblems(m: CapiMachine, now: number): Problem[] {
  const cluster = m.spec?.clusterName ?? m.metadata.labels?.[CLUSTER_NAME_LABEL] ?? '';
  const link = cluster ? ['/clusters', m.metadata.namespace ?? '', cluster] : [];
  const out: Problem[] = [];
  const infra = condition(m, 'InfrastructureReady');
  if (
    m.status?.phase === 'Provisioned' &&
    !m.status.nodeRef?.name &&
    !m.metadata.deletionTimestamp &&
    infra?.status === 'True' &&
    olderThan(infra.lastTransitionTime, JOIN_GRACE, now)
  ) {
    out.push(
      problem(m, link, {
        severity: 'warning',
        reason: 'NodeNotJoined',
        advice:
          'The image is on the host, but no node is linked to the machine. Either the node never joined, or it registered with a provider ID other than the machine’s. Check the host’s console, then the node in the workload cluster.',
        message: m.spec?.providerID ? `Expected provider ID ${m.spec.providerID}` : '',
        since: infra.lastTransitionTime,
      }),
    );
  }
  return out;
}

/** Every problem, worst first, then the most recent change. */
export function findProblems(s: Sources, now: number): Problem[] {
  return [
    ...s.hosts.flatMap((h) => hostProblems(h, now)),
    ...s.machines.flatMap((m) => machineProblems(m, now)),
    ...s.clusters.flatMap((c) => clusterProblems(c, now)),
    ...s.capiMachines.flatMap((m) => capiMachineProblems(m, now)),
  ].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      (Date.parse(b.since ?? '') || 0) - (Date.parse(a.since ?? '') || 0) ||
      a.key.localeCompare(b.key),
  );
}
