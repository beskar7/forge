import type { FormPolicy } from '../shared/schema-form/form-state';
import type { KindId } from './kinds';

const infra = 'infrastructure.cluster.x-k8s.io';

const claimed =
  'Set by the Beskar7Machine controller when a machine claims the host, and cleared on release.';

/** Beskar7 wipes such a host at once when cleaning is turned on (releasedForCleaning). */
function freeUnwipedPoolHost(live: unknown): boolean {
  const h = live as {
    metadata?: { labels?: Record<string, string> };
    spec?: { consumerRef?: unknown };
    status?: { state?: string; conditions?: { type: string; status: string }[] };
  };
  return (
    h.status?.state === 'Available' &&
    !h.spec?.consumerRef &&
    Object.keys(h.metadata?.labels ?? {}).some((k) => k.startsWith(`pool.beskar7.${infra}/`)) &&
    !h.status.conditions?.some((c) => c.type === 'HostCleaned' && c.status === 'True')
  );
}

const physicalHost: FormPolicy = {
  'spec.redfishConnection': { label: 'BMC connection' },
  'spec.redfishConnection.address': {
    label: 'BMC address',
    help: 'Redfish URL of the BMC, http:// or https://. Its host must be listed in the credentials Secret\'s bmc-addresses annotation; http:// also needs bmc-insecure-transport: "true" on that Secret.',
  },
  'spec.redfishConnection.credentialsSecretRef': {
    label: 'Credentials Secret',
    help: 'Name of a Secret in this namespace with username and password. To change the credentials themselves, use the credential rotation on the Summary tab.',
  },
  'spec.redfishConnection.insecureSkipVerify': {
    label: 'Skip TLS verification',
    help: 'Needs bmc-insecure-transport: "true" on the credentials Secret, and cannot be combined with a CA bundle.',
    warn: (v) =>
      v === true
        ? "The BMC's certificate will not be checked, so the connection can be intercepted."
        : null,
  },
  'spec.redfishConnection.caBundleSecretRef': {
    label: 'CA bundle Secret',
    help: 'Secret in this namespace with ca.crt (or tls.crt) to verify the BMC. The credentials Secret must name it in its bmc-ca-secret annotation.',
  },
  'spec.networkDataSecretRef': {
    label: 'Network data Secret',
    help: "Secret in this namespace with a networkData key (up to 64 KiB), annotated network-data-host with this host's name.",
  },
  'spec.cleaning': { label: 'Disk cleaning' },
  'spec.cleaning.mode': {
    label: 'Cleaning mode',
    help: 'Applies at the next release; a free host in a pool is wiped at once. Metadata wipes the first and last 8 MiB of each disk and partition, and needs the manager flag --cleaning-image-url.',
    warn: (v, live) => {
      const state = (live as { status?: { state?: string } }).status?.state ?? '';
      const before = (live as { spec?: { cleaning?: { mode?: string } } }).spec?.cleaning?.mode;
      const disabling = (v ?? 'Disabled') === 'Disabled' && before === 'Metadata';
      if (disabling && (state === 'Cleaning' || state === 'Error')) {
        return `The host is ${state}: disabling cleaning now makes it Available without wiping its disks.`;
      }
      return v === 'Metadata' && before !== 'Metadata' && freeUnwipedPoolHost(live)
        ? 'This host is free and in a pool, and no wipe is recorded. With host pools on, Beskar7 boots it and wipes its disks as soon as this is applied.'
        : null;
    },
  },
  'spec.cleaning.request': {
    label: 'Cleaning retry token',
    help: 'Set a new value to retry a failed cleaning run while the host is held in Error. Any other time it has no effect.',
  },
  'spec.consumerRef': { label: 'Claimed by', mode: 'readonly', reason: claimed },
  'spec.consumerPool': { label: 'Claimed through pool', mode: 'readonly', reason: claimed },
  'spec.inspector': { label: 'Inspector' },
  'spec.inspector.console': {
    label: 'Kernel consoles',
    item: 'Console',
    help: 'Where the inspector shows its progress, for example tty0 or ttyS0,115200n8; up to 4. Used from the next inspection or cleaning boot. With inspector v0.6.0 or older, put the one you watch last.',
  },
  // Served from Beskar7 v0.15, but its controller does not act on it yet.
  'spec.inspection': { mode: 'hidden' },
};

const physicalHostPool: FormPolicy = {
  'spec.hostNamespaces': {
    label: 'Host namespaces',
    item: 'Namespace',
    help: 'Namespaces whose labelled PhysicalHosts belong to this pool, 1 to 32. A labelled host in any other namespace is ignored.',
  },
  'spec.namespaceSelector': {
    label: 'Who may claim',
    help: 'Selects the namespaces whose machines may claim hosts from this pool. With no labels and no rules, every namespace may, including ones created later.',
    warn: (v) => {
      const s = (v ?? {}) as { matchLabels?: object; matchExpressions?: unknown[] };
      const labels = s.matchLabels ? Object.keys(s.matchLabels).length : 0;
      return labels || s.matchExpressions?.length
        ? null
        : "Any namespace, including ones created later, may claim this pool's hosts.";
    },
  },
  'spec.namespaceSelector.matchLabels': {
    label: 'Namespace labels',
    help: 'Namespaces with all of these labels.',
  },
  'spec.namespaceSelector.matchExpressions': {
    label: 'Namespace label rules',
    item: 'Rule',
    help: 'Set-based rules, all of which must match.',
  },
  'spec.namespaceSelector.matchExpressions.operator': {
    help: 'In, NotIn, Exists or DoesNotExist.',
  },
  'spec.namespaceSelector.matchExpressions.values': {
    item: 'Value',
    help: 'Needed for In and NotIn; must be empty for Exists and DoesNotExist.',
  },
};

const POLICIES: Record<string, FormPolicy> = {
  [`${infra}/PhysicalHost`]: physicalHost,
  [`${infra}/PhysicalHostPool`]: physicalHostPool,
};

/** Forge's wording and rules for the schema-derived form of a kind. */
export function formPolicy(kind: KindId): FormPolicy {
  return POLICIES[`${kind.group}/${kind.kind}`] ?? {};
}
