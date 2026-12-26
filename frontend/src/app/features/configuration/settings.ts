import { stringify } from 'yaml';

import {
  type ManagerConfiguration,
  type ManagerFlag,
  ManagerFlag_State,
} from '../../gen/forge/v1alpha1/system_pb';

/**
 * What the Beskar7 manager's flags mean and which Helm value sets each one
 * (ADR-0016). The flags and the chart defaults mapped here are the same in
 * these releases, except where a setting says since when it exists; review it
 * for every new one.
 */
export const MAPPED_VERSIONS = ['0.14', '0.15', '0.16', '0.17'];

export type Value = boolean | string | string[];

export interface Setting {
  id: string;
  /** Dotted path in the chart's values. */
  helm: string;
  flag: string;
  kind: 'bool' | 'text' | 'list';
  label: string;
  hint: string;
  /** What the manager uses without the flag. */
  managerDefault: Value;
  /** What the chart's values default to. */
  chartDefault: Value;
  /** The minor release that added it, when it is not in every mapped one. */
  since?: number;
}

export const SETTINGS: readonly Setting[] = [
  {
    id: 'urlBase',
    helm: 'bootstrap.urlBase',
    flag: 'bootstrap-url-base',
    kind: 'text',
    label: 'Callback URL',
    hint: 'Base URL that booting hosts use to reach Beskar7, for example https://beskar7.example.com:8082. Empty uses the controller Service, which hosts outside the cluster cannot reach.',
    managerDefault: 'https://capb7-controller-manager.capb7-system.svc:8082',
    chartDefault: '',
  },
  {
    id: 'trustedProxies',
    helm: 'callback.trustedProxies',
    flag: 'trusted-proxies',
    kind: 'list',
    label: 'Trusted proxies',
    hint: 'CIDRs or IP addresses whose X-Forwarded-For header is believed when boot requests are rate limited. Comma-separated.',
    managerDefault: [],
    chartDefault: [],
  },
  {
    id: 'watchNamespaces',
    helm: 'watchNamespaces',
    flag: 'watch-namespaces',
    kind: 'list',
    label: 'Watched namespaces',
    hint: 'Comma-separated. Empty watches every namespace. Objects in other namespaces are ignored.',
    managerDefault: [],
    chartDefault: [],
  },
  {
    id: 'hostPools',
    helm: 'hostPools.enabled',
    flag: 'enable-host-pools',
    kind: 'bool',
    label: 'Host pools',
    hint: 'Machines may claim hosts in other namespaces through a PhysicalHostPool.',
    managerDefault: false,
    chartDefault: false,
  },
  {
    id: 'nodeProviderID',
    helm: 'nodeProviderID.enabled',
    flag: 'enable-node-provider-id',
    kind: 'bool',
    label: 'Set the provider ID on nodes',
    hint: 'Clusters that ask for it get Node.spec.providerID set by the manager, which then connects to the workload cluster.',
    managerDefault: false,
    chartDefault: false,
  },
  {
    id: 'webhook',
    helm: 'webhook.enabled',
    flag: 'enable-webhook',
    kind: 'bool',
    label: 'Admission webhook',
    hint: 'Validates and defaults Beskar7Cluster objects.',
    managerDefault: false,
    chartDefault: true,
  },
  {
    id: 'bmcProxy',
    helm: 'bmcProxy',
    flag: 'bmc-proxy',
    kind: 'text',
    label: 'BMC proxy',
    hint: 'One HTTP or HTTPS proxy for every BMC connection, for example http://proxy.example.com:3128. Empty connects directly.',
    managerDefault: '',
    chartDefault: '',
  },
  {
    id: 'cleaningImageURL',
    helm: 'cleaning.imageURL',
    flag: 'cleaning-image-url',
    kind: 'text',
    label: 'Cleaning image URL',
    hint: 'Base URL of the inspector image that released hosts boot to wipe their disks. Empty leaves hosts that ask for cleaning waiting.',
    managerDefault: '',
    chartDefault: '',
  },
  {
    id: 'cleaningTimeout',
    helm: 'cleaning.timeout',
    flag: 'cleaning-timeout',
    kind: 'text',
    label: 'Cleaning timeout',
    hint: 'For example 25m; less than 30m. Empty uses the default, 20m.',
    managerDefault: '',
    chartDefault: '',
  },
  {
    id: 'onboardingTimeout',
    helm: 'onboarding.timeout',
    flag: 'onboarding-timeout',
    kind: 'text',
    label: 'Onboarding timeout',
    hint: 'How long an inspection before a claim may take from its boot to its report, for example 15m. Empty uses the default, 10m.',
    managerDefault: '',
    chartDefault: '',
    since: 16,
  },
  {
    id: 'onboardingMax',
    helm: 'onboarding.maxConcurrent',
    flag: 'max-concurrent-host-inspections',
    kind: 'text',
    label: 'Inspections at once',
    hint: 'How many hosts Beskar7 may inspect before a claim at the same time; the others wait. 0 sets no limit. Empty uses the default, 5.',
    managerDefault: '',
    chartDefault: '',
    since: 17,
  },
];

/** The settings this manager has. One whose version is not readable is shown all of them. */
export function settingsFor(m: ManagerConfiguration): readonly Setting[] {
  const minor = /^v?0\.(\d+)\.\d+/.exec(m.version)?.[1];
  return minor === undefined
    ? SETTINGS
    : SETTINGS.filter((s) => s.since === undefined || Number(minor) >= s.since);
}

/** Flags no chart value sets, with what the chart's manager runs with. */
const CHART_FIXED: Readonly<Record<string, string>> = {
  controllers: 'all',
  'deployment-timeout': '20m',
  'health-probe-bind-address': ':8081',
  'inspection-cert-dir': '/tmp/k8s-webhook-server/serving-certs',
  'inspection-port': '8082',
  'inspection-timeout': '10m',
  kubeconfig: '',
  'leader-elect': 'true',
  'leader-elect-lease-duration': '15s',
  'leader-elect-renew-deadline': '10s',
  'leader-elect-retry-period': '2s',
  'max-concurrent-reconciles': '1',
  'metrics-bind-address': ':8443',
  'secure-metrics': 'true',
  'webhook-cert-dir': '/tmp/k8s-webhook-server/serving-certs',
  'webhook-port': '9443',
  'zap-devel': 'false',
};

/** A setting as the manager runs with it. */
export type Observed = { known: true; value: Value } | { known: false; reason: string };

export type Drafts = Readonly<Partial<Record<string, Value>>>;

function flagNamed(m: ManagerConfiguration, name: string): ManagerFlag | undefined {
  return m.flags.find((f) => f.name === name);
}

export function splitList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function sameValue(a: Value, b: Value): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    // Order means nothing to the manager for any of the lists.
    return a.length === b.length && [...a].sort().join() === [...b].sort().join();
  }
  return a === b;
}

function derivedUrl(m: ManagerConfiguration, namespace: string): string {
  return `https://${m.deployment}.${namespace}.svc:8082`;
}

export function observe(s: Setting, m: ManagerConfiguration, namespace: string): Observed {
  let f = flagNamed(m, s.flag);
  if (s.id === 'watchNamespaces') {
    // --namespace is the same setting for one namespace.
    const single = flagNamed(m, 'namespace');
    if (single && (single.state !== ManagerFlag_State.KNOWN || single.value.trim())) {
      if (f && (f.state !== ManagerFlag_State.KNOWN || f.value.trim())) {
        return { known: false, reason: 'both --namespace and --watch-namespaces are set' };
      }
      f = single;
    }
  }
  let value = s.managerDefault;
  if (!f) {
    if (m.incomplete) {
      return { known: false, reason: 'the manager’s arguments could not be read completely' };
    }
  } else if (f.state === ManagerFlag_State.REDACTED) {
    return {
      known: false,
      reason: f.value
        ? `it is ${f.value} with credentials or parameters that Forge does not show`
        : 'it is set to a value Forge does not show',
    };
  } else if (f.state !== ManagerFlag_State.KNOWN) {
    return { known: false, reason: 'its value depends on a variable set when the Pod starts' };
  } else if (s.kind === 'bool') {
    if (f.value !== 'true' && f.value !== 'false') {
      return { known: false, reason: 'its value is not a valid boolean' };
    }
    value = f.value === 'true';
  } else {
    value = s.kind === 'list' ? splitList(f.value) : f.value.trim();
  }
  if (s.id === 'urlBase' && value === derivedUrl(m, namespace)) {
    value = '';
  }
  return { known: true, value };
}

/** Whether the user's value differs from what runs. */
export function isChanged(draft: Value | undefined, o: Observed): boolean {
  return draft !== undefined && (!o.known || !sameValue(draft, o.value));
}

/** A Go duration in milliseconds, or null when it is not one. */
export function durationMs(text: string): number | null {
  const units: Record<string, number> = {
    ns: 1e-6,
    us: 1e-3,
    µs: 1e-3,
    ms: 1,
    s: 1e3,
    m: 6e4,
    h: 3.6e6,
  };
  if (!/^\+?((\d+\.?\d*|\.\d+)(ns|us|µs|ms|s|m|h))+$/.test(text)) {
    return null;
  }
  let total = 0;
  for (const [, n, u] of text.matchAll(/(\d+\.?\d*|\.\d+)(ns|us|µs|ms|s|m|h)/g)) {
    total += Number(n) * units[u];
  }
  return total;
}

function isIp(text: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    return text.split('.').every((o) => Number(o) <= 255 && String(Number(o)) === o);
  }
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(':')) {
    return false;
  }
  try {
    new URL(`http://[${text}]/`);
    return true;
  } catch {
    return false;
  }
}

function isIpOrCidr(text: string): boolean {
  const [ip, bits, extra] = text.split('/');
  if (extra !== undefined || !isIp(ip)) {
    return false;
  }
  return (
    bits === undefined ||
    (/^(0|[1-9]\d{0,2})$/.test(bits) && Number(bits) <= (ip.includes(':') ? 128 : 32))
  );
}

/** The URL when it is plain; a message, which never repeats the value, otherwise. */
function plainUrl(text: string, schemes: string[]): URL | string {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return `Enter a URL that starts with ${schemes.map((s) => `${s}://`).join(' or ')}.`;
  }
  if (!schemes.includes(u.protocol.slice(0, -1)) || !/^[a-z]+:\/\/[^/]/i.test(text)) {
    return `Enter a URL that starts with ${schemes.map((s) => `${s}://`).join(' or ')}.`;
  }
  if (u.username || u.password) {
    return 'Do not enter credentials here: they would end up in the file and in the Deployment.';
  }
  if (/[?#\s\\]/.test(text)) {
    return 'A query, a fragment, a space or a backslash is not allowed.';
  }
  return u;
}

/** Why the manager or the chart would not accept the value, or null. */
export function problem(s: Setting, v: Value): string | null {
  if (Array.isArray(v)) {
    const bad =
      s.id === 'watchNamespaces'
        ? v.find((n) => n.length > 63 || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(n))
        : v.find((n) => !isIpOrCidr(n));
    if (bad === undefined) {
      return null;
    }
    return s.id === 'watchNamespaces'
      ? `“${bad}” is not a namespace name.`
      : `“${bad}” is neither a CIDR nor an IP address.`;
  }
  if (typeof v === 'boolean' || v === '') {
    return null;
  }
  if (s.id === 'cleaningTimeout') {
    const ms = durationMs(v);
    return ms === null || ms <= 0 || ms >= 30 * 6e4
      ? 'Enter a duration above zero and below 30m, for example 25m.'
      : null;
  }
  if (s.id === 'onboardingTimeout') {
    const ms = durationMs(v);
    return ms === null || ms <= 0 ? 'Enter a duration above zero, for example 15m.' : null;
  }
  if (s.id === 'onboardingMax') {
    // The manager reads a leading zero as octal, or refuses it.
    return /^(0|[1-9]\d{0,5})$/.test(v) ? null : 'Enter a whole number, 0 or more, for example 10.';
  }
  const u = plainUrl(v, s.id === 'urlBase' ? ['https'] : ['http', 'https']);
  if (typeof u === 'string') {
    return u;
  }
  if (s.id === 'bmcProxy' && (u.port === '0' || !/^[a-z]+:\/\/[^/]+\/?$/i.test(v))) {
    return 'Enter only a host and an optional port, for example http://proxy.example.com:3128.';
  }
  return null;
}

/** What to know about the values the user chose, beyond their syntax. */
export function advice(
  values: Readonly<Record<string, Value | undefined>>,
  changed: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const url = values['urlBase'];
  if (changed.has('urlBase') && typeof url === 'string') {
    if (url === '' || /^https:\/\/[^/:]+\.svc(\.|:|\/|$)/.test(url)) {
      out.push(
        'The callback URL is a cluster-internal address. Hosts that boot outside the cluster network cannot reach it.',
      );
    } else {
      out.push(
        'The callback certificate must cover the new callback URL. With the chart, also set callback.externalNames or callback.externalIPs; Forge cannot read them, so they are not in the file. A certificate the chart generated itself (certManager.enabled=false) is reused until its Secret is deleted.',
      );
    }
  }
  const proxies = values['trustedProxies'];
  if (
    changed.has('trustedProxies') &&
    Array.isArray(proxies) &&
    proxies.some((p) => /\/0$/.test(p))
  ) {
    out.push('Trusting every address lets any client avoid the boot rate limit.');
  }
  const watched = values['watchNamespaces'];
  if (changed.has('watchNamespaces') && Array.isArray(watched) && watched.length) {
    out.push(
      'Hosts, machines and clusters in namespaces that are not listed will no longer be reconciled.',
    );
  }
  if (
    (changed.has('hostPools') || changed.has('watchNamespaces')) &&
    values['hostPools'] === true &&
    Array.isArray(watched) &&
    watched.length
  ) {
    out.push(
      'For host pools, list every host namespace of each pool and every namespace whose machines claim through one.',
    );
  }
  const atOnce = values['onboardingMax'];
  if (changed.has('onboardingMax') && atOnce === '0') {
    out.push(
      'Without a limit, all hosts that wait for an inspection are turned on together. Check that the power supply and the boot server can take that.',
    );
  }
  if (changed.has('hostPools') && values['hostPools'] === true) {
    out.push(
      'With host pools on, Beskar7 wipes every free host that has a pool label and cleaning on and no recorded wipe, as soon as it is Available. Check those hosts first.',
    );
  }
  if (changed.has('hostPools') && values['hostPools'] === false) {
    out.push(
      'Without host pools, no claim on a host in another namespace is valid. Check for machines that use a pool first.',
    );
  }
  if (changed.has('nodeProviderID') && values['nodeProviderID'] === true) {
    out.push(
      'Whoever can create a Cluster, a Beskar7Cluster and its kubeconfig Secret then chooses a server the manager connects to, from a network that reaches the BMCs.',
    );
  }
  if (changed.has('nodeProviderID') && values['nodeProviderID'] === true) {
    out.push(
      'If the chart’s network policy is on, list every workload API server port other than 443 in nodeProviderID.apiServerPorts. Chart 0.14 allows 6443 only while it is in that list.',
    );
  }
  if (changed.has('webhook') && values['webhook'] === false) {
    out.push('Without the webhook, Beskar7Cluster objects are no longer validated or defaulted.');
  }
  if (changed.has('bmcProxy') && values['bmcProxy']) {
    out.push(
      'The proxy resolves BMC names, and credentials for BMCs reached over http:// cross it in clear.',
    );
    if (!policyAllows(values['bmcProxy'])) {
      out.push(
        'The chart’s network policy may not allow the proxy’s port. If networkPolicy.enabled is on, check that a policy allows it, or every BMC becomes unreachable.',
      );
    }
  }
  return out;
}

/**
 * TCP ports the chart's NetworkPolicy lets the manager connect to in every
 * mapped release. From 0.15 it also allows 6443.
 */
const POLICY_PORTS = new Set(['53', '80', '443', '8000', '8443']);

function policyAllows(proxy: Value | undefined): boolean {
  try {
    const u = new URL(String(proxy));
    return POLICY_PORTS.has(u.port || (u.protocol === 'https:' ? '443' : '80'));
  } catch {
    return false;
  }
}

/**
 * A second instance that only serves host callbacks. It refuses most of the
 * settings here, and the chart does not deploy it.
 */
export function callbackOnly(m: ManagerConfiguration): boolean {
  // The manager ignores case and spaces here.
  return flagNamed(m, 'controllers')?.value.trim().toLowerCase() === 'none';
}

export interface OtherFlag {
  name: string;
  value: string;
  /** A Helm install of the chart would run with something else. */
  lost: boolean;
  note: string;
}

/** Flags on the manager that no chart value sets. */
export function otherFlags(m: ManagerConfiguration): OtherFlag[] {
  const mapped = new Set([...SETTINGS.map((s) => s.flag), 'namespace']);
  return m.flags
    .filter((f) => !mapped.has(f.name))
    .map((f) => {
      if (f.state !== ManagerFlag_State.KNOWN) {
        return {
          name: f.name,
          value: '',
          lost: true,
          note:
            f.state === ManagerFlag_State.UNRESOLVED
              ? 'Depends on a variable set when the Pod starts'
              : f.state === ManagerFlag_State.REDACTED
                ? 'Set to a value Forge does not show'
                : 'Forge does not know this flag',
        };
      }
      const fixed = CHART_FIXED[f.name];
      const a = durationMs(f.value);
      const same =
        f.value === fixed || (a !== null && fixed !== undefined && a === durationMs(fixed));
      return { name: f.name, value: f.value, lost: !same, note: '' };
    });
}

export interface Export {
  yaml: string;
  /** Helm paths in the file. */
  included: string[];
  /** Settings left out because Forge could not read them. */
  omitted: { helm: string; reason: string }[];
}

/**
 * The Helm values: settings that differ from the chart's defaults, and those
 * the user changed, also back to a default. With --reset-then-reuse-values a
 * missing key keeps the release's old value.
 */
export function exportValues(m: ManagerConfiguration, namespace: string, drafts: Drafts): Export {
  const values: Record<string, unknown> = {};
  const included: string[] = [];
  const omitted: Export['omitted'] = [];
  for (const s of settingsFor(m)) {
    const o = observe(s, m, namespace);
    const draft = drafts[s.id];
    if (draft === undefined && !o.known) {
      omitted.push({ helm: s.helm, reason: o.reason });
      continue;
    }
    const value = draft ?? (o as { value: Value }).value;
    if (!isChanged(draft, o) && sameValue(value, s.chartDefault)) {
      continue;
    }
    included.push(s.helm);
    const path = s.helm.split('.');
    let at = values;
    for (const key of path.slice(0, -1)) {
      at = (at[key] ??= {}) as Record<string, unknown>;
    }
    at[path[path.length - 1]] = value;
  }
  const lost = otherFlags(m).filter((f) => f.lost);
  const head = [
    `Values for the Beskar7 chart, as of ${MAPPED_VERSIONS.join(', ')}, from Deployment ${namespace}/${m.deployment}.`,
    'Holds only settings of the manager that differ from the chart defaults or were changed in Forge.',
    'Settings equal to the chart defaults are left out. If the release sets them to something else, compare with: helm get values',
    'Not included: replicas, image, resources, environment variables, certificates, callback Service and network policy.',
    ...omitted.map((o) => `Not included: ${o.helm}; Forge could not read it exactly.`),
    ...lost.map((f) => `Not included: the chart has no value for --${f.name}.`),
  ];
  // Quoted, so that no YAML version reads a name such as 0o7 as a number.
  const body = included.length
    ? stringify(values, {
        lineWidth: 0,
        defaultStringType: 'QUOTE_DOUBLE',
        defaultKeyType: 'PLAIN',
      })
    : '{}\n';
  return {
    yaml: head.map((l) => `# ${l.replace(/\s+/g, ' ')}\n`).join('') + body,
    included,
    omitted,
  };
}

/** The changed settings as manager arguments, for an install without Helm. */
export function flagChanges(
  m: ManagerConfiguration,
  namespace: string,
  drafts: Drafts,
): { remove: string[]; set: string[] } {
  const remove: string[] = [];
  const set: string[] = [];
  for (const s of settingsFor(m)) {
    const draft = drafts[s.id];
    if (draft === undefined || !isChanged(draft, observe(s, m, namespace))) {
      continue;
    }
    if (flagNamed(m, s.flag)) {
      remove.push(`--${s.flag}`);
    }
    if (s.id === 'watchNamespaces' && flagNamed(m, 'namespace')) {
      remove.push('--namespace');
    }
    // An empty callback URL means the controller's own Service.
    const value = s.id === 'urlBase' && draft === '' ? derivedUrl(m, namespace) : draft;
    if (!sameValue(value, s.managerDefault)) {
      set.push(`--${s.flag}=${Array.isArray(value) ? value.join(',') : value}`);
    }
  }
  return { remove, set };
}

const DNS_NAME = /^[a-z0-9]([-a-z0-9.]{0,61}[a-z0-9])?$/;

/**
 * The upgrade command for a Helm release, or null when Helm did not install
 * the manager or a GitOps tool does it. The names come from annotations, so anything that is not a
 * plain name becomes a placeholder rather than part of a command.
 */
export function helmCommand(m: ManagerConfiguration): string | null {
  if (!m.helmRelease || m.gitopsTool) {
    return null;
  }
  const name = (v: string, placeholder: string) => (DNS_NAME.test(v) ? v : placeholder);
  const version = /^beskar7-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/.exec(m.helmChart)?.[1];
  return [
    `helm upgrade ${name(m.helmRelease, 'RELEASE')} beskar7/beskar7`,
    `--namespace ${name(m.helmReleaseNamespace, 'NAMESPACE')}`,
    `--version ${version ?? 'CHART_VERSION'}`,
    '--reset-then-reuse-values',
    `--values ${FILE_NAME}`,
  ].join(' ');
}

export const FILE_NAME = 'beskar7-values.yaml';

/** Whether the mapping was written for this manager. */
export function mappedVersion(version: string): boolean {
  const release = /^v?(\d+\.\d+)\.\d+/.exec(version)?.[1];
  return !!release && MAPPED_VERSIONS.includes(release);
}
