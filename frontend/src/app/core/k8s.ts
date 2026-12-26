/**
 * Minimal Kubernetes object shapes. Objects are kept as the JSON the API
 * server returned, so unknown fields survive edits; these interfaces only
 * describe what the UI reads.
 */
export interface ObjectMeta {
  name: string;
  namespace?: string;
  uid: string;
  resourceVersion: string;
  generation?: number;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  finalizers?: string[];
  ownerReferences?: {
    apiVersion: string;
    kind: string;
    name: string;
    uid: string;
    controller?: boolean;
  }[];
}

export interface KubeObject {
  apiVersion: string;
  kind: string;
  metadata: ObjectMeta;
  spec?: unknown;
  status?: unknown;
}

export interface Condition {
  type: string;
  status: 'True' | 'False' | 'Unknown';
  reason?: string;
  message?: string;
  lastTransitionTime?: string;
  observedGeneration?: number;
  severity?: string;
}

export interface ObjectReference {
  apiVersion?: string;
  kind?: string;
  name?: string;
  namespace?: string;
  uid?: string;
}

export interface PhysicalHostSpec {
  redfishConnection?: {
    address?: string;
    credentialsSecretRef?: string;
    caBundleSecretRef?: string;
    insecureSkipVerify?: boolean;
  };
  consumerRef?: ObjectReference;
  consumerPool?: string;
  networkDataSecretRef?: string;
  cleaning?: { mode?: string; request?: string };
  /** policy: from Beskar7 v0.17; unset means OnDemand. */
  inspection?: { imageURL?: string; request?: string; policy?: string };
}

export interface InspectionReport {
  timestamp?: string;
  manufacturer?: string;
  model?: string;
  serialNumber?: string;
  systemUUID?: string;
  firmwareVersion?: string;
  bootModeDetected?: string;
  bootMACAddress?: string;
  targetDisk?: string;
  contractVersion?: string;
  cpus?: {
    id?: string;
    vendor?: string;
    model?: string;
    cores?: number;
    threads?: number;
    frequency?: string;
  }[];
  memory?: { id?: string; type?: string; capacity?: string; speed?: string }[];
  disks?: {
    name?: string;
    model?: string;
    serialNumber?: string;
    sizeGB?: number;
    type?: string;
  }[];
  nics?: {
    name?: string;
    macAddress?: string;
    driver?: string;
    speed?: string;
    ipAddresses?: string[];
  }[];
  /** From Beskar7 v0.17 with inspector v0.9.0. Absent: not reported; empty: none found, not readable or discarded. */
  pciDevices?: PciDevice[];
  /** Why Beskar7 discarded the list the inspector sent. */
  pciDevicesError?: string;
}

/** One PCI function; IDs are lower-case hex without 0x. */
export interface PciDevice {
  address?: string;
  vendorID?: string;
  deviceID?: string;
  classCode?: string;
  /** -1 when not known. */
  numaNode?: number;
}

export interface PhysicalHostStatus {
  state?: string;
  ready?: boolean;
  errorMessage?: string;
  observedPowerState?: string;
  addresses?: { type: string; address: string }[];
  hardwareDetails?: {
    manufacturer?: string;
    model?: string;
    serialNumber?: string;
    status?: { health?: string; healthRollup?: string; state?: string };
  };
  inspectionPhase?: string;
  inspectionTimestamp?: string;
  inspectionReport?: InspectionReport;
  deployingTimestamp?: string;
  cleaning?: { observedRequest?: string; startedAt?: string };
  inspection?: {
    phase?: string;
    message?: string;
    startedAt?: string;
    completedAt?: string;
    runID?: string;
    observedRequest?: string;
  };
  conditions?: Condition[];
}

export interface PhysicalHost extends KubeObject {
  spec?: PhysicalHostSpec;
  status?: PhysicalHostStatus;
}

export interface Beskar7Machine extends KubeObject {
  spec?: {
    providerID?: string;
    poolRef?: string;
    targetImageURL?: string;
    /** From Beskar7 v0.16; unset means Kairos. */
    targetImageLayout?: string;
    targetImageDigest?: string;
    targetImageDigestURL?: string;
    inspectionImageURL?: string;
    targetDisk?: string;
    staticIP?: string;
    hostSelector?: LabelSelector;
    hardwareRequirements?: {
      minCPUCores?: number;
      minMemoryGB?: number;
      minDiskGB?: number;
      matchAt?: string;
      /** From Beskar7 v0.17. */
      pciDevices?: PciDeviceRequirement[];
    };
  };
  status?: {
    phase?: string;
    ready?: boolean;
    conditions?: Condition[];
    initialization?: { provisioned?: boolean };
    addresses?: { type: string; address: string }[];
    targetImageDigest?: string;
    targetImageDigestURL?: string;
  };
}

/** Every field that is set must match; classCode is a prefix. */
export interface PciDeviceRequirement {
  vendorID?: string;
  deviceID?: string;
  classCode?: string;
  minCount?: number;
}

export type Beskar7MachineSpec = NonNullable<Beskar7Machine['spec']>;

export interface Beskar7MachineTemplate extends KubeObject {
  spec?: {
    template: {
      metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> };
      spec: Beskar7MachineSpec;
    };
  };
}

/** A Cluster API reference: v1beta2 uses apiGroup, v1beta1 apiVersion. */
export interface CapiObjectRef {
  apiGroup?: string;
  apiVersion?: string;
  kind?: string;
  name?: string;
  namespace?: string;
}

/** The API group of a reference in either form: apiGroup (v1beta2) or apiVersion (v1beta1). */
export function refGroup(r: { apiGroup?: string; apiVersion?: string } | undefined): string {
  if (!r) {
    return '';
  }
  if (r.apiGroup !== undefined) {
    return r.apiGroup;
  }
  const v = r.apiVersion ?? '';
  const i = v.indexOf('/');
  return i < 0 ? '' : v.slice(0, i);
}

export interface LabelSelectorRequirement {
  key: string;
  operator: 'In' | 'NotIn' | 'Exists' | 'DoesNotExist';
  values?: string[];
}

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: LabelSelectorRequirement[];
}

/** Cluster-scoped; hosts join with the label Labels.poolPrefix + name. */
export interface PhysicalHostPool extends KubeObject {
  spec?: {
    hostNamespaces?: string[];
    namespaceSelector?: LabelSelector;
  };
  status?: {
    members?: number;
    available?: number;
    claimed?: number;
    conditions?: Condition[];
  };
}

export interface KubeEvent extends KubeObject {
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  firstTimestamp?: string;
  lastTimestamp?: string;
  eventTime?: string;
  /** events.k8s.io: repeats of the event. */
  series?: { count?: number; lastObservedTime?: string };
  involvedObject?: ObjectReference;
  source?: { component?: string };
  reportingComponent?: string;
}

/** Pauses one object only, whatever its value; a Cluster's spec.paused pauses everything in it. */
export const PAUSED_ANNOTATION = 'cluster.x-k8s.io/paused';

/**
 * While a host has an annotation with this prefix, Beskar7 (v0.17 or later)
 * does not boot it. The rest of the key names who holds the host.
 */
export const PRE_BOOT_HOOK_PREFIX = 'pre-boot.hook.beskar7.infrastructure.cluster.x-k8s.io/';

/** Who holds back the boots of this host, sorted. */
export function bootHookOwners(h: PhysicalHost): string[] {
  return Object.keys(h.metadata.annotations ?? {})
    .filter((k) => k.startsWith(PRE_BOOT_HOOK_PREFIX))
    .map((k) => k.slice(PRE_BOOT_HOOK_PREFIX.length))
    .sort();
}

export const Labels = {
  zone: 'topology.kubernetes.io/zone',
  clusterName: 'cluster.x-k8s.io/cluster-name',
  poolPrefix: 'pool.beskar7.infrastructure.cluster.x-k8s.io/',
} as const;

export function decodeObject<T extends KubeObject>(json: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(json)) as T;
}

export function encodeObject(obj: KubeObject): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(obj));
}

/** The path of an integer JSON.parse may already have rounded, if any. */
export function unsafeIntegerPath(v: unknown, path = ''): string | null {
  if (typeof v === 'number') {
    return Number.isInteger(v) && !Number.isSafeInteger(v) ? path || '/' : null;
  }
  if (v && typeof v === 'object') {
    for (const [k, e] of Object.entries(v)) {
      const p = unsafeIntegerPath(e, `${path}/${k}`);
      if (p) {
        return p;
      }
    }
  }
  return null;
}

/**
 * An object a quick action edited, for an update: without status, which an
 * update never changes, and refused if JSON.parse may have rounded one of its
 * integers, which the update would otherwise write back changed.
 */
export function encodeUpdate(obj: KubeObject): Uint8Array {
  const rest: KubeObject & { status?: unknown } = { ...obj };
  delete rest.status;
  const unsafe = unsafeIntegerPath(rest);
  if (unsafe) {
    throw new Error(
      `${unsafe} holds a number too large for the browser to keep exactly. Edit this object with kubectl.`,
    );
  }
  return encodeObject(rest as KubeObject);
}

export function condition(obj: { status?: unknown }, type: string): Condition | undefined {
  const conds = (obj.status as { conditions?: Condition[] } | undefined)?.conditions;
  return conds?.find((c) => c.type === type);
}

/** Sum of DIMM capacities in GiB, or undefined when no DIMM reports a parsable size. */
export function totalMemoryGiB(report: InspectionReport | undefined): number | undefined {
  if (!report?.memory?.length) {
    return undefined;
  }
  let total = 0;
  let any = false;
  for (const m of report.memory) {
    const gib = parseCapacityGiB(m.capacity);
    if (gib !== undefined) {
      total += gib;
      any = true;
    }
  }
  return any ? total : undefined;
}

/** Parses capacity strings such as "16GB", "16 GiB", "16384MB", "17179869184". */
export function parseCapacityGiB(v: string | undefined): number | undefined {
  if (!v) {
    return undefined;
  }
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGT]i?B?|B)?\s*$/i.exec(v);
  if (!m) {
    return undefined;
  }
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? 'B').toUpperCase().replace('IB', 'B');
  const factor: Record<string, number> = {
    B: 1 / 1024 ** 3,
    K: 1 / 1024 ** 2,
    KB: 1 / 1024 ** 2,
    M: 1 / 1024,
    MB: 1 / 1024,
    G: 1,
    GB: 1,
    T: 1024,
    TB: 1024,
  };
  const f = factor[unit];
  return f === undefined ? undefined : n * f;
}

export function totalCores(report: InspectionReport | undefined): number | undefined {
  if (!report?.cpus?.length) {
    return undefined;
  }
  let total = 0;
  let any = false;
  for (const c of report.cpus) {
    if (typeof c.cores === 'number') {
      total += c.cores;
      any = true;
    }
  }
  return any ? total : undefined;
}

export function totalDiskGB(report: InspectionReport | undefined): number | undefined {
  if (!report?.disks?.length) {
    return undefined;
  }
  let total = 0;
  let any = false;
  for (const d of report.disks) {
    if (typeof d.sizeGB === 'number') {
      total += d.sizeGB;
      any = true;
    }
  }
  return any ? total : undefined;
}
