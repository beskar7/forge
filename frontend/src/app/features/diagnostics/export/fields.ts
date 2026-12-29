import {
  type KubeObject,
  Labels,
  PAUSED_ANNOTATION,
  PRE_BOOT_HOOK_PREFIX,
} from '../../../core/k8s';
import {
  CLUSTER_NAME_LABEL,
  CONTROL_PLANE_LABEL,
  DEPLOYMENT_NAME_LABEL,
  SET_NAME_LABEL,
} from '../../clusters/cluster-view';
import type { NameKind, Placeholders } from './placeholders';
import { stripSecrets, stripURL } from './secrets';

/**
 * What may leave in the diagnostic export (ADR-0026). A field that is not
 * listed is left out, so a new field of Beskar7 or Cluster API stays out until
 * somebody has decided how it leaves:
 *
 * - keep: numbers, flags, times, versions and enumerated values
 * - text: written by a controller or a person; secrets and names are replaced
 * - url, address, serial, mac, interface, disk: replaced as such
 * - a kind of name, such as host: replaced by a placeholder of that kind
 */
type Leaf =
  | 'keep'
  | 'text'
  | 'url'
  | 'address'
  | 'serial'
  | 'mac'
  | 'interface'
  | 'disk'
  | { name: NameKind };

/** Turns a value that needs more than a leaf into what the file holds. */
type Special = (value: unknown, ctx: Context) => unknown;

export type Fields = Readonly<Record<string, Rule>>;
export type Rule = Leaf | Special | { each: Rule } | { fields: Fields };

export interface Context {
  names: Placeholders;
  /** Collecting names, before anything is written. */
  collecting: boolean;
  /** Paths that were left out. */
  dropped: Set<string>;
}

const name = (kind: NameKind): Rule => ({ name: kind });
const each = (rule: Rule): Rule => ({ each: rule });
const fields = (f: Fields): Rule => ({ fields: f });

const NAME_KINDS: Readonly<Record<string, NameKind>> = {
  PhysicalHost: 'host',
  PhysicalHostPool: 'pool',
  // Cluster API gives the two the same name.
  Beskar7Machine: 'machine',
  Machine: 'machine',
  Beskar7MachineTemplate: 'template',
  Beskar7Cluster: 'cluster',
  Cluster: 'cluster',
  MachineDeployment: 'deployment',
  MachineSet: 'machineset',
  ClusterClass: 'class',
  Secret: 'secret',
  Node: 'node',
  Namespace: 'namespace',
  Pod: 'component',
  Deployment: 'component',
  ReplicaSet: 'component',
};

export function nameKind(kind: string | undefined): NameKind {
  return kind && Object.hasOwn(NAME_KINDS, kind) ? NAME_KINDS[kind] : 'object';
}

/** A reference to another object, whose kind says what its name is. */
const reference: Special = (v, ctx) => {
  const r = v as {
    apiVersion?: string;
    apiGroup?: string;
    kind?: string;
    name?: string;
    namespace?: string;
  };
  return walk(
    fields({
      apiVersion: 'keep',
      apiGroup: 'keep',
      kind: 'keep',
      namespace: name('namespace'),
      name: name(nameKind(r?.kind)),
    }),
    v,
    ctx,
    '(reference)',
  );
};

/** Labels whose values Forge interprets. */
const LABEL_VALUES: Readonly<Record<string, NameKind | 'keep'>> = {
  [Labels.zone]: 'zone',
  [CLUSTER_NAME_LABEL]: 'cluster',
  [CONTROL_PLANE_LABEL]: 'keep',
  [DEPLOYMENT_NAME_LABEL]: 'deployment',
  [SET_NAME_LABEL]: 'machineset',
};

/** Keys that end with a name. */
const KEY_PREFIXES: readonly { prefix: string; kind: NameKind }[] = [
  { prefix: Labels.poolPrefix, kind: 'pool' },
  { prefix: PRE_BOOT_HOOK_PREFIX, kind: 'owner' },
];

/** The key as the file shows it, or undefined if Forge does not interpret it. */
function shownKey(key: string, ctx: Context): string | undefined {
  if (Object.hasOwn(LABEL_VALUES, key) || key === PAUSED_ANNOTATION) {
    return key;
  }
  const p = KEY_PREFIXES.find((x) => key.startsWith(x.prefix));
  if (!p) {
    return undefined;
  }
  const rest = key.slice(p.prefix.length);
  if (ctx.collecting) {
    ctx.names.know(p.kind, rest);
  }
  return p.prefix + ctx.names.name(p.kind, rest);
}

/**
 * Labels or annotations as a list, because a key can hold a name. Of keys
 * that Forge does not interpret, only the number.
 */
const labels: Special = (v, ctx) => {
  const known: { key: string; value?: string }[] = [];
  let others = 0;
  for (const [key, value] of Object.entries((v ?? {}) as Record<string, unknown>)) {
    const shown = shownKey(key, ctx);
    if (shown === undefined) {
      others++;
      continue;
    }
    const kind = Object.hasOwn(LABEL_VALUES, key) ? LABEL_VALUES[key] : undefined;
    known.push({
      key: shown,
      ...(kind
        ? { value: walk(kind === 'keep' ? 'keep' : name(kind), value, ctx, key) as string }
        : {}),
    });
  }
  return { known, others };
};

/** A label selector: what it compares is a fact of the site. */
const selector: Special = (v, ctx) => {
  const s = (v ?? {}) as {
    matchLabels?: Record<string, unknown>;
    matchExpressions?: { key?: string; operator?: string; values?: unknown[] }[];
  };
  const values = (key: string, list: unknown[]) =>
    list.map((x) => {
      const kind = Object.hasOwn(LABEL_VALUES, key) ? LABEL_VALUES[key] : undefined;
      return walk(name(!kind || kind === 'keep' ? 'value' : kind), x, ctx, key);
    });
  const key = (k: string) => shownKey(k, ctx) ?? '(another key)';
  return [
    ...Object.entries(s.matchLabels ?? {}).map(([k, x]) => ({
      key: key(k),
      operator: 'In',
      values: values(k, [x]),
    })),
    ...(s.matchExpressions ?? []).map((e) => ({
      key: key(String(e.key)),
      operator: walk('keep', e.operator, ctx, 'operator'),
      ...(e.values ? { values: values(String(e.key), e.values) } : {}),
    })),
  ];
};

/** Of the kinds that are exported. Others can be named after a customer. */
const KNOWN_FINALIZER =
  /^(((physicalhost|physicalhostpool|beskar7machine|beskar7cluster)\.infrastructure|cluster|machine|(machinedeployment|machineset)(\.topology)?)\.cluster\.x-k8s\.io|cluster\.x-k8s\.io\/(machinedeployment|machineset)|foregroundDeletion|orphan)$/;

const finalizer: Special = (v, ctx) =>
  typeof v === 'string' && KNOWN_FINALIZER.test(v)
    ? stripSecrets(v)
    : walk(name('finalizer'), v, ctx, 'finalizer');

/** A list (v1beta2) or a map keyed by the name (v1beta1). */
const failureDomains: Special = (v, ctx) =>
  (Array.isArray(v)
    ? v
    : Object.entries((v ?? {}) as Record<string, object>).map(([n, d]) => ({ ...d, name: n }))
  ).map((d) =>
    walk(fields({ name: name('zone'), controlPlane: 'keep' }), d, ctx, 'failureDomains'),
  );

const METADATA: Fields = {
  name: () => undefined, // Set by exportObject, which knows the kind.
  namespace: () => undefined,
  generation: 'keep',
  creationTimestamp: 'keep',
  deletionTimestamp: 'keep',
  labels,
  annotations: labels,
  finalizers: each(finalizer),
  ownerReferences: each(reference),
};

const CONDITIONS = each(
  fields({
    type: 'keep',
    status: 'keep',
    reason: 'keep',
    severity: 'keep',
    message: 'text',
    lastTransitionTime: 'keep',
    observedGeneration: 'keep',
  }),
);

const ENDPOINT = fields({ host: 'address', port: 'keep' });
const ADDRESSES = each(fields({ type: 'keep', address: 'address' }));
const INITIALIZATION = fields({
  provisioned: 'keep',
  infrastructureProvisioned: 'keep',
  controlPlaneInitialized: 'keep',
  bootstrapDataSecretCreated: 'keep',
});
const REPLICAS: Fields = {
  desiredReplicas: 'keep',
  replicas: 'keep',
  readyReplicas: 'keep',
  availableReplicas: 'keep',
  upToDateReplicas: 'keep',
};
/** v1beta2 keeps the failure message of v1beta1 there. */
const DEPRECATED = fields({
  v1beta1: fields({ failureMessage: 'text', failureReason: 'keep' }),
});

const MACHINE_SPEC: Fields = {
  providerID: 'text',
  poolRef: name('pool'),
  inspectionImageURL: 'url',
  targetImageURL: 'url',
  targetImageDigest: 'keep',
  targetImageDigestURL: 'url',
  targetImageLayout: 'keep',
  targetDisk: 'disk',
  staticIP: 'text',
  hostSelector: selector,
  hardwareRequirements: fields({
    matchAt: 'keep',
    minCPUCores: 'keep',
    minMemoryGB: 'keep',
    minDiskGB: 'keep',
    pciDevices: each(
      fields({ vendorID: 'keep', deviceID: 'keep', classCode: 'keep', minCount: 'keep' }),
    ),
  }),
};

const REPORT: Fields = {
  timestamp: 'keep',
  manufacturer: 'keep',
  model: 'keep',
  serialNumber: 'serial',
  bootModeDetected: 'keep',
  firmwareVersion: 'keep',
  cpus: each(
    fields({
      id: 'keep',
      vendor: 'keep',
      model: 'keep',
      cores: 'keep',
      threads: 'keep',
      frequency: 'keep',
    }),
  ),
  memory: each(fields({ id: 'keep', type: 'keep', capacity: 'keep', speed: 'keep' })),
  disks: each(
    fields({ name: 'disk', model: 'keep', sizeGB: 'keep', type: 'keep', serialNumber: 'serial' }),
  ),
  nics: each(
    fields({
      name: 'interface',
      macAddress: 'mac',
      driver: 'keep',
      speed: 'keep',
      ipAddresses: each('address'),
    }),
  ),
  contractVersion: 'keep',
  bootMACAddress: 'mac',
  targetDisk: 'disk',
  pciDevices: each(
    fields({
      address: 'keep',
      vendorID: 'keep',
      deviceID: 'keep',
      classCode: 'keep',
      numaNode: 'keep',
    }),
  ),
  pciDevicesError: 'text',
};

const TEMPLATE_REFS: Fields = {
  infrastructureRef: reference,
  bootstrap: fields({ configRef: reference, dataSecretName: name('secret') }),
};

/** Per kind. The kinds that are not here are not exported. */
export const OBJECT_FIELDS: Readonly<Record<string, Fields>> = {
  PhysicalHost: {
    spec: fields({
      redfishConnection: fields({
        address: 'url',
        credentialsSecretRef: name('secret'),
        caBundleSecretRef: name('secret'),
        insecureSkipVerify: 'keep',
      }),
      consumerRef: reference,
      consumerPool: name('pool'),
      networkDataSecretRef: name('secret'),
      cleaning: fields({ mode: 'keep' }),
      inspection: fields({ imageURL: 'url', policy: 'keep' }),
      inspector: fields({ console: each('keep') }),
    }),
    status: fields({
      ready: 'keep',
      state: 'keep',
      observedPowerState: 'keep',
      errorMessage: 'text',
      hardwareDetails: fields({
        manufacturer: 'keep',
        model: 'keep',
        serialNumber: 'serial',
        status: fields({ health: 'keep', healthRollup: 'keep', state: 'keep' }),
      }),
      addresses: ADDRESSES,
      inspectionReport: fields(REPORT),
      inspectionPhase: 'keep',
      inspectionTimestamp: 'keep',
      deployingTimestamp: 'keep',
      cleaning: fields({ startedAt: 'keep' }),
      inspection: fields({
        phase: 'keep',
        message: 'text',
        startedAt: 'keep',
        completedAt: 'keep',
      }),
      bootstrap: fields({
        issuedAt: 'keep',
        expiresAt: 'keep',
        bootNonceExpiresAt: 'keep',
        bootNonceConsumedAt: 'keep',
      }),
      conditions: CONDITIONS,
    }),
  },
  PhysicalHostPool: {
    spec: fields({ hostNamespaces: each(name('namespace')), namespaceSelector: selector }),
    status: fields({
      members: 'keep',
      available: 'keep',
      claimed: 'keep',
      conditions: CONDITIONS,
    }),
  },
  Beskar7Machine: {
    spec: fields(MACHINE_SPEC),
    status: fields({
      ready: 'keep',
      phase: 'keep',
      initialization: INITIALIZATION,
      addresses: ADDRESSES,
      targetImageDigest: 'keep',
      targetImageDigestURL: 'url',
      conditions: CONDITIONS,
    }),
  },
  Beskar7MachineTemplate: {
    spec: fields({
      template: fields({
        metadata: fields({ labels, annotations: labels }),
        spec: fields(MACHINE_SPEC),
      }),
    }),
  },
  Beskar7Cluster: {
    spec: fields({ controlPlaneEndpoint: ENDPOINT, setNodeProviderID: 'keep' }),
    status: fields({
      ready: 'keep',
      initialization: INITIALIZATION,
      controlPlaneEndpoint: ENDPOINT,
      failureDomains,
      conditions: CONDITIONS,
    }),
  },
  Cluster: {
    spec: fields({
      paused: 'keep',
      infrastructureRef: reference,
      controlPlaneRef: reference,
      controlPlaneEndpoint: ENDPOINT,
      topology: fields({
        classRef: fields({ name: name('class'), namespace: name('namespace') }),
        class: name('class'),
        version: 'keep',
        controlPlane: fields({ replicas: 'keep' }),
        workers: fields({
          machineDeployments: each(
            fields({ class: name('class'), name: name('deployment'), replicas: 'keep' }),
          ),
          machinePools: each(
            fields({ class: name('class'), name: name('deployment'), replicas: 'keep' }),
          ),
        }),
      }),
    }),
    status: fields({
      phase: 'keep',
      initialization: INITIALIZATION,
      controlPlane: fields(REPLICAS),
      workers: fields(REPLICAS),
      failureDomains,
      failureMessage: 'text',
      failureReason: 'keep',
      infrastructureReady: 'keep',
      controlPlaneReady: 'keep',
      deprecated: DEPRECATED,
      conditions: CONDITIONS,
    }),
  },
  Machine: {
    spec: fields({
      clusterName: name('cluster'),
      version: 'keep',
      providerID: 'text',
      failureDomain: name('zone'),
      ...TEMPLATE_REFS,
    }),
    status: fields({
      phase: 'keep',
      nodeRef: fields({ name: name('node') }),
      // Not nodeInfo: it holds the machine and boot ID.
      addresses: ADDRESSES,
      initialization: INITIALIZATION,
      lastUpdated: 'keep',
      failureMessage: 'text',
      failureReason: 'keep',
      deprecated: DEPRECATED,
      conditions: CONDITIONS,
    }),
  },
  MachineDeployment: {
    spec: fields({
      clusterName: name('cluster'),
      replicas: 'keep',
      template: fields({
        spec: fields({ version: 'keep', failureDomain: name('zone'), ...TEMPLATE_REFS }),
      }),
    }),
    status: fields({ ...REPLICAS, phase: 'keep', conditions: CONDITIONS }),
  },
};

export const EVENT_FIELDS: Fields = {
  type: 'keep',
  reason: 'keep',
  message: 'text',
  count: 'keep',
  firstTimestamp: 'keep',
  lastTimestamp: 'keep',
  eventTime: 'keep',
  series: fields({ count: 'keep', lastObservedTime: 'keep' }),
  reportingComponent: 'keep',
  source: fields({ component: 'keep' }),
  involvedObject: reference,
};

/** Longer texts are cut, or a few of them would push objects out of the file. */
export const MAX_TEXT = 4000;

/** Only for a text in which secrets and names are replaced: half of one is not recognised. */
export function shorten(s: string): string {
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '… (shortened)' : s;
}

export function exportURL(v: string, names: Placeholders): string {
  const url = stripURL(v);
  return /^[a-z][a-z0-9+.-]{0,30}:\/\//i.test(url) ? names.url(url) : names.address(url);
}

function leaf(rule: Leaf, v: string, ctx: Context): string {
  const { names, collecting } = ctx;
  if (collecting && rule === 'keep') {
    return v; // It has no names, and what is collected is not written.
  }
  // Even a field that should hold a name or a fixed word is not trusted to.
  const safe = stripSecrets(v);
  if (typeof rule === 'object') {
    if (collecting) {
      names.know(rule.name, safe);
    }
    return names.name(rule.name, safe);
  }
  switch (rule) {
    case 'keep':
      return safe;
    case 'serial':
      if (collecting) {
        names.knowSerial(v);
      }
      return names.serial(safe);
    case 'mac':
      return names.mac(safe);
    case 'interface':
      return names.interface(safe);
    case 'disk':
      return names.disk(safe);
    case 'address':
      return names.address(safe);
    case 'url':
      return exportURL(v, names);
    case 'text':
      // What a text contains is replaced once all names are known.
      if (collecting) {
        names.learn(safe);
        return '';
      }
      return shorten(names.text(safe));
  }
}

/** Applies a rule. Undefined if nothing of the value may leave. */
export function walk(rule: Rule, v: unknown, ctx: Context, path: string): unknown {
  if (v === undefined || v === null) {
    return undefined;
  }
  if (typeof rule === 'function') {
    return rule(v, ctx);
  }
  if (typeof rule === 'object' && 'fields' in rule) {
    return typeof v === 'object' && !Array.isArray(v)
      ? walkFields(rule.fields, v as Record<string, unknown>, ctx, path)
      : drop(ctx, path);
  }
  if (typeof rule === 'object' && 'each' in rule) {
    return Array.isArray(v)
      ? v.map((e) => walk(rule.each, e, ctx, path)).filter((e) => e !== undefined)
      : drop(ctx, path);
  }
  if (typeof v === 'string') {
    return leaf(rule, v, ctx);
  }
  // A list or an object where a single value is expected is not looked at.
  return typeof v === 'number' || typeof v === 'boolean' ? v : drop(ctx, path);
}

function drop(ctx: Context, path: string): undefined {
  ctx.dropped.add(path);
  return undefined;
}

export function walkFields(
  f: Fields,
  v: Record<string, unknown>,
  ctx: Context,
  path: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(v)) {
    const at = ctx.collecting ? '' : path ? `${path}.${key}` : key;
    if (!Object.hasOwn(f, key)) {
      ctx.dropped.add(at);
      continue;
    }
    const kept = walk(f[key], value, ctx, at);
    if (kept !== undefined) {
      out[key] = kept;
    }
  }
  return out;
}

/** Whether the last request was acted on. Both sides are free text, so only that is said. */
function requestObserved(o: KubeObject, run: 'inspection' | 'cleaning'): boolean | undefined {
  const spec = (o.spec as Record<string, { request?: string } | undefined> | undefined)?.[run];
  const status = (
    o.status as Record<string, { observedRequest?: string } | undefined> | undefined
  )?.[run];
  return spec?.request ? spec.request === status?.observedRequest : undefined;
}

/** An object as the file holds it. */
export function exportObject(o: KubeObject, ctx: Context): Record<string, unknown> {
  const kind = nameKind(o.kind);
  if (ctx.collecting) {
    ctx.names.know('namespace', o.metadata.namespace);
    ctx.names.know(kind, o.metadata.name);
  }
  const alias = ctx.names.alias(kind, o.metadata.name);
  const { spec, status } = o as { spec?: unknown; status?: unknown };
  const body = walkFields(
    OBJECT_FIELDS[o.kind] ?? {},
    { ...(spec ? { spec } : {}), ...(status ? { status } : {}) },
    ctx,
    '',
  );
  const requests =
    o.kind === 'PhysicalHost'
      ? {
          inspection: requestObserved(o, 'inspection'),
          cleaning: requestObserved(o, 'cleaning'),
        }
      : {};
  return {
    kind: o.kind,
    apiVersion: o.apiVersion,
    namespace: o.metadata.namespace ? ctx.names.name('namespace', o.metadata.namespace) : undefined,
    name: ctx.names.name(kind, o.metadata.name),
    ...(alias ? { nameInTexts: alias } : {}),
    metadata: walkFields(
      METADATA,
      o.metadata as unknown as Record<string, unknown>,
      ctx,
      'metadata',
    ),
    ...body,
    ...(Object.values(requests).some((r) => r !== undefined)
      ? { lastRequestObserved: requests }
      : {}),
  };
}
