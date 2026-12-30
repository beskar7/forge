import { eventTime } from '../../../core/events';
import { type KubeEvent, type KubeObject, type PhysicalHost, refGroup } from '../../../core/k8s';
import {
  Capability_State,
  ComponentHealth_State,
  type ComponentNamespace,
  type GetCapabilitiesResponse,
  type GetInfoResponse,
  ManagerFlag_State,
  type ManagerConfiguration,
} from '../../../gen/forge/v1alpha1/system_pb';
import { isoTime } from '../component-view';
import { type Problem, type Sources, findProblems } from '../problems';
import {
  type Context,
  EVENT_FIELDS,
  exportObject,
  exportURL,
  nameKind,
  shorten,
  walkFields,
} from './fields';
import { type NameKind, Placeholders } from './placeholders';
import { type Root, objectId, poolsOf, relatedObjects } from './related';
import { stripSecrets } from './secrets';

/** Why a part of the file is missing. Never the text of an error: it names the user. */
export type Missing =
  | 'not permitted'
  | 'not served'
  | 'timed out'
  | 'failed'
  | 'too many to read'
  | 'not found'
  | `perhaps incomplete, because ${ObjectKind} was not found or not read`;

/** One list or answer: what was read, and why the rest was not. */
export interface Read<T> {
  value: T;
  missing?: Missing;
  /** The same for the other namespace of a host and its machine. */
  missingElsewhere?: Missing;
}

export const OBJECT_KINDS = [
  'PhysicalHost',
  'PhysicalHostPool',
  'Beskar7Machine',
  'Beskar7MachineTemplate',
  'Beskar7Cluster',
  'Cluster',
  'Machine',
  'MachineDeployment',
] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

/** Everything the file is made from, as the gateway returned it. */
export interface Collected {
  /** Empty: all namespaces. */
  namespace: string;
  /** Only this object and what belongs to it goes into the file. */
  root?: Root;
  readAt: number;
  objects: Record<ObjectKind, Read<KubeObject[]>>;
  events: Read<KubeEvent[]>;
  info: Read<GetInfoResponse | null>;
  capabilities: Read<GetCapabilitiesResponse | null>;
  health: Read<ComponentNamespace[]>;
  managers: Read<{ namespace: string; managers: ManagerConfiguration[] } | null>;
  /** The signed-in user, only to keep them out of the file. */
  user: { username: string; displayName: string; email: string; groups: string[] } | null;
}

export interface Limits {
  objects: number;
  events: number;
  problems: number;
  bytes: number;
}
export const LIMITS: Limits = { objects: 500, events: 500, problems: 500, bytes: 5_000_000 };

export interface ExportFile {
  text: string;
  bytes: number;
  counts: { label: string; count: number }[];
  /** What is missing or was cut, in words. */
  notes: string[];
}

type Json = Record<string, unknown>;

/** Flags whose value names something of the site. Other values are numbers, times and switches. */
const FLAG_NAMES: Readonly<Record<string, 'url' | 'namespaces' | 'addresses' | 'path'>> = {
  'bmc-proxy': 'url',
  'bootstrap-url-base': 'url',
  'cleaning-image-url': 'url',
  namespace: 'namespaces',
  'watch-namespaces': 'namespaces',
  'trusted-proxies': 'addresses',
  kubeconfig: 'path',
};
/** Flags whose value stays. One that is in neither list is shown without its value. */
const FLAG_VALUES = new Set([
  'cleaning-timeout',
  'controllers',
  'deployment-timeout',
  'enable-host-pools',
  'enable-node-provider-id',
  'enable-webhook',
  'health-probe-bind-address',
  'inspection-cert-dir',
  'inspection-port',
  'inspection-timeout',
  'leader-elect',
  'leader-elect-lease-duration',
  'leader-elect-renew-deadline',
  'leader-elect-retry-period',
  'max-concurrent-host-inspections',
  'max-concurrent-reconciles',
  'metrics-bind-address',
  'onboarding-timeout',
  'secure-metrics',
  'webhook-cert-dir',
  'webhook-port',
  'zap-devel',
  'zap-encoder',
  'zap-log-level',
  'zap-stacktrace-level',
  'zap-time-encoding',
]);

const idOf = (o: KubeObject) => objectId(o.kind, o.metadata.namespace, o.metadata.name);
const aboutId = (e: KubeEvent) =>
  objectId(e.involvedObject?.kind ?? '', e.involvedObject?.namespace, e.involvedObject?.name);

const ofExportedGroup = (e: KubeEvent) =>
  /(^|\.)cluster\.x-k8s\.io$/.test(refGroup(e.involvedObject));

/** Builds the file. The same input gives the same text. */
export function buildExport(
  data: Collected,
  options: { placeholders: boolean },
  limits: Limits = LIMITS,
): ExportFile {
  const names = new Placeholders(options.placeholders);
  const list = <T extends KubeObject>(kind: ObjectKind) => data.objects[kind].value as T[];
  const related = data.root && relatedObjects(data.root, data.objects);
  const inScope = (id: string) => !related || related.ids.has(id);
  const problems = findProblems(
    {
      hosts: list('PhysicalHost'),
      machines: list('Beskar7Machine'),
      clusters: list('Cluster'),
      capiMachines: list('Machine'),
    } as Sources,
    data.readAt,
  ).filter((p) => inScope(objectId(p.kind, p.namespace, p.name)));
  // Worst first, so the first one of an object is its rank.
  const rank = new Map<string, number>();
  problems.forEach((p, i) => {
    const id = objectId(p.kind, p.namespace, p.name);
    if (!rank.has(id)) {
      rank.set(id, i);
    }
  });

  const pools = data.root
    ? list('PhysicalHostPool')
    : usedPools(list('PhysicalHostPool'), list('PhysicalHost'), data.namespace);
  const objects = OBJECT_KINDS.flatMap((k) =>
    (k === 'PhysicalHostPool' ? pools : list(k)).filter((o) => inScope(idOf(o))),
  );
  const ofGroup = data.events.value.filter(ofExportedGroup);
  const events = ofGroup.filter((e) => inScope(aboutId(e)));

  const dropped: Record<string, Set<string>> = {};
  const context = (kind: string, collecting: boolean): Context => ({
    names,
    collecting,
    dropped: collecting ? new Set() : (dropped[kind] ??= new Set()),
  });

  // Names first, from everything that was read, also what a limit cuts or the
  // scope leaves out: messages of a cluster name its other machines.
  knowUser(data, names);
  knowComponents(data, names);
  OBJECT_KINDS.forEach((k) => list(k).forEach((o) => exportObject(o, context(k, true))));
  data.events.value.forEach((e) =>
    walkFields(EVENT_FIELDS, e as unknown as Json, context('Event', true), ''),
  );

  const notes: string[] = [];
  const cut: Json = {};
  const noteCut = (what: string, n: number) => {
    if (n > 0) {
      cut[what] = ((cut[what] as number | undefined) ?? 0) + n;
    }
  };

  const out = {} as Record<ObjectKind, { key: string; json: Json }[]>;
  for (const kind of OBJECT_KINDS) {
    const all = objects
      .filter((o) => o.kind === kind)
      .map((o) => ({ o, at: rank.get(idOf(o)) ?? Infinity }))
      .sort((a, b) => (a.at === b.at ? 0 : a.at - b.at));
    noteCut(kind, all.length - limits.objects);
    out[kind] = all
      .slice(0, limits.objects)
      .map(({ o }) => ({ key: idOf(o), json: exportObject(o, context(kind, false)) }));
  }

  const sorted = events
    .map((e) => ({
      e,
      time: Date.parse(eventTime(e)) || 0,
      wrong: rank.has(aboutId(e)),
    }))
    .sort((a, b) => Number(b.wrong) - Number(a.wrong) || b.time - a.time);
  noteCut('Event', sorted.length - limits.events);
  const outEvents = sorted
    .slice(0, limits.events)
    .map(({ e }) => walkFields(EVENT_FIELDS, e as unknown as Json, context('Event', false), ''));

  noteCut('Problem', problems.length - limits.problems);

  const missing: Json = {};
  const noteMissing = (what: string, why: Missing | undefined) => {
    if (why) {
      missing[what] = why;
      notes.push(`${what}: ${why}`);
    }
  };
  for (const kind of OBJECT_KINDS) {
    const { missing: here, missingElsewhere: there } = data.objects[kind];
    // One that should be in a list that failed is not known to be gone.
    const own = kind === 'PhysicalHostPool' ? '' : data.root?.namespace;
    const gone = [...(related?.notFound.get(kind) ?? [])].some(
      (ns) => !(ns === own ? here : there),
    );
    const by = related?.unknown.get(kind);
    noteMissing(
      kind,
      here ??
        (gone ? 'not found' : by && `perhaps incomplete, because ${by} was not found or not read`),
    );
    noteMissing(`${kind} in the other namespace`, there);
  }
  noteMissing('Events', data.events.missing);
  noteMissing('Events in the other namespace', data.events.missingElsewhere);
  noteMissing('Versions of Forge', data.info.missing);
  noteMissing('Capabilities', data.capabilities.missing);
  noteMissing('Component health', data.health.missing);
  noteMissing('Manager configuration', data.managers.missing);

  const doc = {
    format: 'forge-diagnostic-export',
    formatVersion: 1,
    readAt: new Date(data.readAt).toISOString(),
    scope: scope(data, names),
    placeholders: options.placeholders
      ? 'Names, addresses and serial numbers that Forge knows are replaced. The same value has the same placeholder everywhere in this file.'
      : 'Not used: names, addresses and serial numbers are as they are in the cluster.',
    versions: versions(data),
    problems: problems.slice(0, limits.problems).map((p) => exportProblem(p, names)),
    components: data.health.value.map((n) => componentNamespace(n, names)),
    managers: managers(data, names),
    objects: {} as Record<string, Json[]>,
    events: outEvents,
    leftOut: {
      explanation:
        'missing: could not be read, or not found although something refers to it. cut: number left out because of a limit. fields: not on the list of what may leave, so their values are not in this file.',
      missing,
      cut,
      eventsOfOtherKinds: data.events.value.length - ofGroup.length,
      ...(related ? { eventsOfOtherObjects: ofGroup.length - events.length } : {}),
      fields: Object.fromEntries(
        Object.entries(dropped)
          .filter(([, s]) => s.size)
          .map(([k, s]) => [k, [...s].sort()]),
      ),
    },
  };
  const render = () => {
    doc.objects = Object.fromEntries(
      OBJECT_KINDS.map((k) => [k, out[k].map((x) => x.json)] as const).filter(([, l]) => l.length),
    );
    const text = JSON.stringify(doc, null, 2) + '\n';
    return { text, bytes: new TextEncoder().encode(text).length };
  };

  let file = render();
  // Drops items from the end of a list until the file should fit.
  const shorten = (l: unknown[], what: string) => {
    let over = file.bytes - limits.bytes;
    let n = 0;
    while (l.length && over > 0) {
      over -= JSON.stringify(l.pop(), null, 2).length;
      n++;
    }
    noteCut(what, n);
    file = render();
  };
  // The same for the objects of all kinds, the least important first.
  const dropObjects = (withProblem: boolean) => {
    let over = file.bytes - limits.bytes;
    const candidates = OBJECT_KINDS.flatMap((kind) =>
      out[kind].map((x) => ({ kind, x, at: rank.get(x.key) ?? Infinity })),
    )
      .filter((c) => (c.at !== Infinity) === withProblem)
      .sort((a, b) => (a.at === b.at ? 0 : b.at - a.at));
    const gone = new Set<unknown>();
    for (const { kind, x } of candidates) {
      if (over <= 0) {
        break;
      }
      over -= JSON.stringify(x.json, null, 2).length;
      gone.add(x);
      noteCut(kind, 1);
    }
    for (const kind of OBJECT_KINDS) {
      out[kind] = out[kind].filter((x) => !gone.has(x));
    }
    file = render();
  };
  const dropPci = (withProblem: boolean) => {
    let n = 0;
    for (const { key, json } of out.PhysicalHost) {
      const report = (json['status'] as Json | undefined)?.['inspectionReport'] as Json | undefined;
      if (rank.has(key) === withProblem && Array.isArray(report?.['pciDevices'])) {
        n++;
        report['pciDevices'] = `left out: ${report['pciDevices'].length} devices`;
      }
    }
    if (n) {
      noteCut('PCI devices of hosts', n);
      file = render();
    }
  };
  // In the order of ADR-0026: what helps least goes first.
  const steps: (() => void)[] = [
    () => dropPci(false),
    () => shorten(doc.events, 'Event'),
    () => dropObjects(false),
    () => dropPci(true),
    () => dropObjects(true),
    () => shorten(doc.problems, 'Problem'),
  ];
  for (const step of steps) {
    // A step that dropped a little too few does so again.
    for (let last = Infinity; file.bytes > limits.bytes && file.bytes < last;) {
      last = file.bytes;
      step();
    }
  }

  for (const [what, n] of Object.entries(cut)) {
    notes.push(`${what}: ${n as number} left out because of the limits`);
  }
  return {
    ...file,
    counts: [
      { label: 'Problems', count: doc.problems.length },
      ...OBJECT_KINDS.map((k) => ({ label: k, count: out[k].length })),
      { label: 'Events', count: doc.events.length },
      { label: 'Controllers', count: data.health.value.flatMap((n) => n.components).length },
    ],
    notes,
  };
}

function scope(data: Collected, names: Placeholders): Json | string {
  if (data.root) {
    return {
      kind: data.root.kind,
      namespace: names.name('namespace', data.root.namespace),
      name: names.name(nameKind(data.root.kind), data.root.name),
      includes:
        'This object and what belongs to it: the host with its pools, the machines, their template and MachineDeployment, and the cluster with its Beskar7Cluster. The versions, components and managers are those of the installation.',
    };
  }
  return data.namespace
    ? { namespace: names.name('namespace', data.namespace) }
    : 'all namespaces the user may read';
}

/** Pools have no namespace: for one namespace, only those its hosts are in. */
function usedPools(pools: KubeObject[], hosts: PhysicalHost[], namespace: string): KubeObject[] {
  if (!namespace) {
    return pools;
  }
  const used = new Set(hosts.flatMap(poolsOf));
  return pools.filter((p) => used.has(p.metadata.name));
}

function knowUser(data: Collected, names: Placeholders): void {
  const u = data.user;
  if (u) {
    // The gateway puts a prefix before names, which texts can lack.
    const forms = (v: string) => [v, v.slice(v.lastIndexOf(':') + 1)];
    forms(u.username).forEach((v) => names.know('person', v));
    names.know('person', u.displayName);
    names.know('email', u.email);
    // Those of Kubernetes itself are the same everywhere.
    u.groups
      .filter((g) => !g.startsWith('system:'))
      .flatMap(forms)
      .forEach((v) => names.know('group', v));
  }
  for (const c of data.info.value?.clusters ?? []) {
    names.know('cluster', c.name);
    names.know('cluster', c.displayName);
  }
  names.know('namespace', data.namespace);
  if (data.root) {
    names.know(nameKind(data.root.kind), data.root.name);
  }
}

function knowComponents(data: Collected, names: Placeholders): void {
  for (const n of data.health.value) {
    names.know('namespace', n.namespace);
    for (const c of n.components) {
      names.know('component', c.deployment);
      for (const p of c.pods) {
        names.know('component', p.name);
        // Its ReplicaSet, which Deployment messages name.
        names.know('component', p.name.replace(/-[a-z0-9]+$/, ''));
      }
    }
  }
  const m = data.managers.value;
  names.know('namespace', m?.namespace);
  for (const x of m?.managers ?? []) {
    names.know('component', x.deployment);
    names.know('component', x.helmRelease);
    names.know('namespace', x.helmReleaseNamespace);
    for (const f of x.flags) {
      if (FLAG_NAMES[f.name] === 'namespaces') {
        splitList(f.value).forEach((v) => names.know('namespace', v));
      }
    }
  }
}

const splitList = (v: string) =>
  v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

function exportProblem(p: Problem, names: Placeholders): Json {
  const kind: NameKind = nameKind(p.kind);
  return {
    severity: p.severity,
    kind: p.kind,
    namespace: p.namespace ? names.name('namespace', p.namespace) : undefined,
    name: names.name(kind, p.name),
    reason: stripSecrets(p.reason),
    message: shorten(names.text(stripSecrets(p.message))),
    // Forge's own words, without names.
    advice: p.advice,
    since: p.since,
  };
}

function versions(data: Collected): Json {
  const info = data.info.value;
  const caps = data.capabilities.value;
  return {
    forge: info ? { version: info.gatewayVersion, commit: info.gitCommit } : undefined,
    kubernetes: caps?.kubernetesVersion,
    components: caps?.components.map((c) => ({
      name: stripSecrets(c.name),
      version: stripSecrets(c.version),
      // The gateway writes the names of the namespace and the Deployment after it.
      source: c.source.startsWith('Deployment ') ? 'Deployment' : 'API discovery',
    })),
    // Without the reasons: one that says why a read failed can name an account.
    capabilities: caps?.capabilities.map((c) => ({
      id: c.id,
      state: Capability_State[c.state] ?? 'UNSPECIFIED',
    })),
  };
}

function componentNamespace(n: ComponentNamespace, names: Placeholders): Json {
  return {
    namespace: names.name('namespace', n.namespace),
    ...(n.error || n.podsError || n.forbidden
      ? { missing: (n.forbidden ? 'not permitted' : 'failed') satisfies Missing }
      : {}),
    controllers: n.components.map((c) => ({
      provider: stripSecrets(c.provider),
      name: names.name('component', c.deployment),
      version: stripSecrets(c.version),
      state: ComponentHealth_State[c.state] ?? 'UNSPECIFIED',
      message: shorten(names.text(stripSecrets(c.message))),
      desiredReplicas: c.desiredReplicas,
      availableReplicas: c.availableReplicas,
      pods: c.pods.map((p) => ({
        phase: p.phase,
        ready: p.ready,
        restarts: p.restarts,
        waitingReason: stripSecrets(p.waitingReason),
        lastTermination: stripSecrets(p.lastTermination),
        lastTerminatedAt: isoTime(p.lastTerminatedAt) || undefined,
        createdAt: isoTime(p.createdAt) || undefined,
      })),
    })),
  };
}

function managers(data: Collected, names: Placeholders): Json[] {
  return (data.managers.value?.managers ?? []).map((m) => ({
    name: names.name('component', m.deployment),
    version: stripSecrets(m.version),
    replicas: m.replicas,
    rolledOut: m.rolledOut,
    helmChart: stripSecrets(m.helmChart),
    gitopsTool: stripSecrets(m.gitopsTool),
    flagsIncomplete: m.incomplete,
    flags: m.flags.map((f) => ({
      name: f.name,
      state: ManagerFlag_State[f.state] ?? 'UNSPECIFIED',
      value: flagValue(f.name, f.value, names),
    })),
  }));
}

function flagValue(flag: string, value: string, names: Placeholders): string | undefined {
  const v = stripSecrets(value);
  if (!v) {
    return undefined;
  }
  switch (FLAG_NAMES[flag]) {
    case 'url':
      return exportURL(value, names);
    case 'namespaces':
      return splitList(v)
        .map((x) => names.name('namespace', x))
        .join(',');
    case 'addresses':
      return splitList(v)
        .map((x) => names.address(x))
        .join(',');
    case 'path':
      return '(set)';
    default:
      return FLAG_VALUES.has(flag) ? names.text(v) : '(set)';
  }
}
