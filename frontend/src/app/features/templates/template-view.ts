import { diskLinkError } from '../../core/target-disk';
import type {
  Beskar7Machine,
  Beskar7MachineSpec,
  Beskar7MachineTemplate,
  CapiObjectRef,
  KubeObject,
  PciDeviceRequirement,
} from '../../core/k8s';
import { refGroup } from '../../core/k8s';
import { imageName } from '../machines/machine-view';
import { parseMatchLabels, poolNameProblem, selectorSummary } from '../pools/pool-view';

const INFRA_GROUP = 'infrastructure.cluster.x-k8s.io';
const KIND = 'Beskar7MachineTemplate';
/** Set by Cluster API on every object it clones from a template. */
export const CLONED_FROM_NAME = 'cluster.x-k8s.io/cloned-from-name';
export const CLONED_FROM_GROUPKIND = 'cluster.x-k8s.io/cloned-from-groupkind';

const HTTP_URL = /^https?:\/\/[^\s]+$/;
const HTTPS_URL = /^https:\/\/[^\s]+$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const DISK = /^[A-Za-z0-9._:/+-]+$/;
const STATIC_IP =
  /^([0-9]{1,3}\.){3}[0-9]{1,3}::(([0-9]{1,3}\.){3}[0-9]{1,3})?:(([0-9]{1,3}\.){3}[0-9]{1,3}|[0-9]{1,2})(:([0-9]{1,3}\.){3}[0-9]{1,3})?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export interface TemplateRow {
  key: string;
  name: string;
  namespace: string;
  image: string;
  /** How the image is verified: a pinned digest or a digest URL. */
  digest: 'digest' | 'url' | '';
  pool: string;
  selector: string;
  created: string;
  template: Beskar7MachineTemplate;
}

export function templateRow(t: Beskar7MachineTemplate): TemplateRow {
  const s = t.spec?.template?.spec;
  return {
    key: `${t.metadata.namespace ?? ''}/${t.metadata.name}`,
    name: t.metadata.name,
    namespace: t.metadata.namespace ?? '',
    image: imageName(s?.targetImageURL),
    digest: s?.targetImageDigest ? 'digest' : s?.targetImageDigestURL ? 'url' : '',
    pool: s?.poolRef ?? '',
    selector: s?.hostSelector ? selectorSummary(s.hostSelector) : '',
    created: t.metadata.creationTimestamp ?? '',
    template: t,
  };
}

export function templateSearch(r: TemplateRow, text: string): boolean {
  const q = text.trim().toLowerCase();
  return (
    !q || [r.name, r.namespace, r.image, r.pool, r.selector].join(' ').toLowerCase().includes(q)
  );
}

/** Machines Cluster API cloned from this template (same namespace, by annotation). */
export function machinesFrom(
  t: Beskar7MachineTemplate,
  machines: Beskar7Machine[],
): Beskar7Machine[] {
  return machines.filter(
    (m) =>
      m.metadata.namespace === t.metadata.namespace &&
      m.metadata.annotations?.[CLONED_FROM_NAME] === t.metadata.name &&
      m.metadata.annotations?.[CLONED_FROM_GROUPKIND] === `${KIND}.${INFRA_GROUP}`,
  );
}

function namesTemplate(r: CapiObjectRef | undefined, name: string): boolean {
  return r?.kind === KIND && r.name === name && refGroup(r) === INFRA_GROUP;
}

export interface TemplateUser {
  kind:
    | 'ClusterClass'
    | 'KairosControlPlane'
    | 'KubeadmControlPlane'
    | 'MachineDeployment'
    | 'MachineSet';
  name: string;
}

/** The objects in a template's namespace that may create machines from it. */
export interface PossibleUsers {
  deployments: KubeObject[];
  machineSets: KubeObject[];
  controlPlanes: KubeObject[];
  kairosControlPlanes: KubeObject[];
  clusterClasses: KubeObject[];
}

interface WithInfraRef extends KubeObject {
  spec?: {
    template?: { spec?: { infrastructureRef?: CapiObjectRef } };
    machineTemplate?: {
      infrastructureRef?: CapiObjectRef;
      spec?: { infrastructureRef?: CapiObjectRef };
    };
  };
}

interface ClassRefs extends KubeObject {
  spec?: {
    controlPlane?: {
      machineInfrastructure?: { templateRef?: CapiObjectRef; ref?: CapiObjectRef };
    };
    workers?: {
      machineDeployments?: {
        infrastructure?: { templateRef?: CapiObjectRef };
        template?: { infrastructure?: { ref?: CapiObjectRef } };
      }[];
    };
  };
}

function ownedByDeployment(o: KubeObject): boolean {
  return !!o.metadata.ownerReferences?.some(
    (r) => r.kind === 'MachineDeployment' && refGroup(r) === 'cluster.x-k8s.io',
  );
}

/**
 * Objects in the template's namespace that create machines from it:
 * MachineDeployments, MachineSets no MachineDeployment owns,
 * KubeadmControlPlanes, KairosControlPlanes (spec.machineTemplate.infrastructureRef)
 * and ClusterClasses (v1beta2 and v1beta1 field paths).
 */
export function templateUsers(t: Beskar7MachineTemplate, u: PossibleUsers): TemplateUser[] {
  const ns = t.metadata.namespace;
  const name = t.metadata.name;
  const here = (o: KubeObject) => o.metadata.namespace === ns;
  const users: TemplateUser[] = [];
  for (const d of u.deployments as WithInfraRef[]) {
    if (here(d) && namesTemplate(d.spec?.template?.spec?.infrastructureRef, name)) {
      users.push({ kind: 'MachineDeployment', name: d.metadata.name });
    }
  }
  for (const m of u.machineSets as WithInfraRef[]) {
    if (
      here(m) &&
      !ownedByDeployment(m) &&
      namesTemplate(m.spec?.template?.spec?.infrastructureRef, name)
    ) {
      users.push({ kind: 'MachineSet', name: m.metadata.name });
    }
  }
  const planes: [KubeObject[], TemplateUser['kind']][] = [
    [u.controlPlanes, 'KubeadmControlPlane'],
    [u.kairosControlPlanes, 'KairosControlPlane'],
  ];
  for (const [list, kind] of planes) {
    for (const c of list as WithInfraRef[]) {
      const mt = c.spec?.machineTemplate;
      if (
        here(c) &&
        (namesTemplate(mt?.spec?.infrastructureRef, name) ||
          namesTemplate(mt?.infrastructureRef, name))
      ) {
        users.push({ kind, name: c.metadata.name });
      }
    }
  }
  for (const c of u.clusterClasses as ClassRefs[]) {
    const mi = c.spec?.controlPlane?.machineInfrastructure;
    const refs = [
      mi?.templateRef,
      mi?.ref,
      ...(c.spec?.workers?.machineDeployments ?? []).flatMap((md) => [
        md.infrastructure?.templateRef,
        md.template?.infrastructure?.ref,
      ]),
    ];
    if (here(c) && refs.some((r) => namesTemplate(r, name))) {
      users.push({ kind: 'ClusterClass', name: c.metadata.name });
    }
  }
  return users.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

/** Set by Cluster API on objects the cluster topology controller manages. */
export const TOPOLOGY_OWNED = 'topology.cluster.x-k8s.io/owned';

export function topologyOwned(o: KubeObject): boolean {
  return o.metadata.labels?.[TOPOLOGY_OWNED] !== undefined;
}

/**
 * Clusters that own the template. Cluster API adds this owner when a
 * MachineDeployment, MachineSet or control plane starts using it, and does
 * not remove it when they stop.
 */
export function clusterOwners(t: Beskar7MachineTemplate): string[] {
  return (t.metadata.ownerReferences ?? [])
    .filter((r) => r.kind === 'Cluster' && refGroup(r) === 'cluster.x-k8s.io')
    .map((r) => r.name);
}

/** Beskar7 allows this many entries in hardwareRequirements.pciDevices. */
export const MAX_PCI_ROWS = 16;

/** One required kind of PCI device, as typed. */
export interface PciRow {
  vendorID: string;
  deviceID: string;
  classCode: string;
  minCount: string;
  /** Fields of a cloned entry this form does not know. Without them the entry could match more. */
  carried?: Record<string, unknown>;
}

export function emptyPciRow(): PciRow {
  return { vendorID: '', deviceID: '', classCode: '', minCount: '1' };
}

const PCI_IDS = ['vendorID', 'deviceID', 'classCode'] as const;

/** The form in which Beskar7 stores IDs: 0x10DE becomes 10de. */
function pciId(v: string): string {
  return v.trim().toLowerCase().replace(/^0x/, '');
}

function pciRow(r: PciDeviceRequirement): PciRow {
  const { vendorID, deviceID, classCode, minCount, ...others } = r;
  return {
    vendorID: vendorID ?? '',
    deviceID: deviceID ?? '',
    classCode: classCode ?? '',
    minCount: minCount?.toString() ?? '',
    ...(Object.keys(others).length ? { carried: structuredClone(others) } : {}),
  };
}

function pciRequirementOf(r: PciRow): PciDeviceRequirement {
  const out: PciDeviceRequirement = { ...r.carried };
  for (const k of PCI_IDS) {
    if (pciId(r[k])) {
      out[k] = pciId(r[k]);
    }
  }
  out.minCount = Number(r.minCount);
  return out;
}

export type PciRowErrors = Partial<Record<keyof Omit<PciRow, 'carried'>, string>>;

function validatePciRow(r: PciRow): PciRowErrors {
  const e: PciRowErrors = {};
  for (const k of ['vendorID', 'deviceID'] as const) {
    if (r[k].trim() && !/^[0-9a-f]{4}$/.test(pciId(r[k]))) {
      e[k] = 'Enter 4 hex digits, for example 10de.';
    }
  }
  if (r.classCode.trim() && !/^([0-9a-f]{2}){1,3}$/.test(pciId(r.classCode))) {
    e.classCode = 'Enter 2, 4 or 6 hex digits, for example 0302.';
  }
  if (!PCI_IDS.some((k) => r[k].trim())) {
    e.vendorID = 'Enter a vendor, device or class, or remove this entry.';
  }
  const count = r.minCount.trim() ? positiveInt(r.minCount) : 'Enter how many are needed.';
  if (count) {
    e.minCount = count;
  }
  return e;
}

/** The create form. Text fields hold what the operator typed. */
export interface TemplateForm {
  name: string;
  namespace: string;
  targetImageURL: string;
  /** How per-host data gets into the image; '' is Kairos, which older releases only know unset. */
  targetImageLayout: '' | 'Kairos' | 'Generic';
  digestMode: 'digest' | 'url';
  targetImageDigest: string;
  targetImageDigestURL: string;
  inspectionImageURL: string;
  targetDisk: string;
  staticIP: string;
  poolRef: string;
  /** One key=value per line. */
  hostLabels: string;
  minCPUCores: string;
  minMemoryGB: string;
  minDiskGB: string;
  matchAt: '' | 'Inspection' | 'Claim';
  pciDevices: PciRow[];
  /**
   * Parts of a cloned template the form does not edit (template metadata,
   * set-based selector rules, spec fields this form does not know), carried
   * over unchanged.
   */
  carried: {
    metadata?: NonNullable<Beskar7MachineTemplate['spec']>['template']['metadata'];
    matchExpressions?: NonNullable<Beskar7MachineSpec['hostSelector']>['matchExpressions'];
    /** Top-level fields. Dropping one could change what is written to the hosts. */
    spec?: Record<string, unknown>;
    /** Fields of hardwareRequirements. Dropping one could let a machine take the wrong host. */
    hardware?: Record<string, unknown>;
  };
}

export function emptyTemplateForm(namespace = ''): TemplateForm {
  return {
    name: '',
    namespace,
    targetImageURL: '',
    targetImageLayout: '',
    digestMode: 'digest',
    targetImageDigest: '',
    targetImageDigestURL: '',
    inspectionImageURL: '',
    targetDisk: '',
    staticIP: '',
    poolRef: '',
    hostLabels: '',
    minCPUCores: '',
    minMemoryGB: '',
    minDiskGB: '',
    matchAt: '',
    pciDevices: [],
    carried: {},
  };
}

/** The spec fields the form edits, and providerID, which belongs to one machine and is not copied. */
const FORM_FIELDS: ReadonlySet<string> = new Set<keyof Beskar7MachineSpec>([
  'providerID',
  'targetImageURL',
  'targetImageDigest',
  'targetImageDigestURL',
  'inspectionImageURL',
  'targetDisk',
  'staticIP',
  'poolRef',
  'hostSelector',
  'hardwareRequirements',
]);

const HARDWARE_FIELDS: ReadonlySet<string> = new Set([
  'minCPUCores',
  'minMemoryGB',
  'minDiskGB',
  'pciDevices',
]);

/** A form prefilled from an existing template, for "clone to edit". */
export function formFromTemplate(t: Beskar7MachineTemplate): TemplateForm {
  const s = t.spec?.template?.spec ?? ({} as Beskar7MachineSpec);
  const hw = s.hardwareRequirements;
  const meta = t.spec?.template?.metadata;
  const exprs = s.hostSelector?.matchExpressions;
  const layout = s.targetImageLayout;
  const knownLayout = layout === 'Kairos' || layout === 'Generic';
  const others = Object.entries(s).filter(
    ([k]) => !FORM_FIELDS.has(k) && !(k === 'targetImageLayout' && knownLayout),
  );
  const knownMatch = hw?.matchAt === 'Inspection' || hw?.matchAt === 'Claim';
  const otherHardware = Object.entries(hw ?? {}).filter(
    ([k]) => !HARDWARE_FIELDS.has(k) && !(k === 'matchAt' && knownMatch),
  );
  return {
    name: nextName(t.metadata.name),
    namespace: t.metadata.namespace ?? '',
    targetImageURL: s.targetImageURL ?? '',
    targetImageLayout: knownLayout ? layout : '',
    digestMode: s.targetImageDigestURL && !s.targetImageDigest ? 'url' : 'digest',
    targetImageDigest: s.targetImageDigest ?? '',
    targetImageDigestURL: s.targetImageDigestURL ?? '',
    inspectionImageURL: s.inspectionImageURL ?? '',
    targetDisk: s.targetDisk ?? '',
    staticIP: s.staticIP ?? '',
    poolRef: s.poolRef ?? '',
    hostLabels: Object.entries(s.hostSelector?.matchLabels ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
    minCPUCores: hw?.minCPUCores?.toString() ?? '',
    minMemoryGB: hw?.minMemoryGB?.toString() ?? '',
    minDiskGB: hw?.minDiskGB?.toString() ?? '',
    matchAt: knownMatch ? (hw.matchAt as TemplateForm['matchAt']) : '',
    pciDevices: (hw?.pciDevices ?? []).map(pciRow),
    carried: {
      ...(meta && (meta.labels || meta.annotations) ? { metadata: structuredClone(meta) } : {}),
      ...(exprs?.length ? { matchExpressions: structuredClone(exprs) } : {}),
      ...(others.length ? { spec: structuredClone(Object.fromEntries(others)) } : {}),
      ...(otherHardware.length
        ? { hardware: structuredClone(Object.fromEntries(otherHardware)) }
        : {}),
    },
  };
}

/** worker-v1 → worker-v2; anything else gets "-v2". The base is trimmed to stay a valid name. */
export function nextName(name: string): string {
  const m = name.match(/^(.*)-v(\d+)$/);
  const base = m ? m[1] : name;
  const suffix = `-v${m ? Number(m[2]) + 1 : 2}`;
  const trimmed = base.slice(0, 253 - suffix.length).replace(/[-.]+$/, '');
  return trimmed + suffix;
}

export type TemplateFormErrors = Partial<
  Record<
    | 'name'
    | 'namespace'
    | 'targetImageURL'
    | 'targetImageDigest'
    | 'targetImageDigestURL'
    | 'inspectionImageURL'
    | 'targetDisk'
    | 'staticIP'
    | 'poolRef'
    | 'hostLabels'
    | 'minCPUCores'
    | 'minMemoryGB'
    | 'minDiskGB',
    string
  >
> & {
  /** One per row, and only when a row has an error. */
  pciDevices?: PciRowErrors[];
};

function positiveInt(v: string): string | null {
  if (!v.trim()) {
    return null;
  }
  const n = Number(v);
  return /^\s*\d+\s*$/.test(v) && n >= 1 && n <= 2147483647
    ? null
    : 'Enter a whole number of at least 1.';
}

export function validateTemplate(f: TemplateForm): TemplateFormErrors {
  const e: TemplateFormErrors = {};
  if (!f.name) {
    e.name = 'Enter a name.';
  } else if (f.name.length > 253 || !DNS_SUBDOMAIN.test(f.name)) {
    e.name =
      'Use lowercase letters, digits, "-" and ".", starting and ending with a letter or digit.';
  }
  if (!f.namespace) {
    e.namespace = 'Choose a namespace.';
  } else if (f.namespace.length > 63 || !DNS_LABEL.test(f.namespace)) {
    e.namespace = 'Not a valid namespace name.';
  }
  if (!f.targetImageURL.trim()) {
    e.targetImageURL = 'Enter the image URL machines are provisioned with.';
  } else if (!HTTP_URL.test(f.targetImageURL.trim())) {
    e.targetImageURL = 'Enter an http:// or https:// URL without spaces.';
  }
  if (f.digestMode === 'digest') {
    if (!DIGEST.test(f.targetImageDigest.trim())) {
      e.targetImageDigest = 'Enter sha256: followed by 64 lowercase hex characters.';
    }
  } else {
    const u = f.targetImageDigestURL.trim();
    if (!HTTPS_URL.test(u) || u.length > 2048) {
      e.targetImageDigestURL = 'Enter an https:// URL without spaces (at most 2048 characters).';
    }
  }
  if (!f.inspectionImageURL.trim()) {
    e.inspectionImageURL = 'Enter the inspection image URL.';
  } else if (!HTTP_URL.test(f.inspectionImageURL.trim())) {
    e.inspectionImageURL = 'Enter an http:// or https:// URL without spaces.';
  }
  const disk = f.targetDisk.trim();
  const diskError =
    disk && !DISK.test(disk) ? 'Use letters, digits and . _ : / + - only.' : diskLinkError(disk);
  if (diskError) {
    e.targetDisk = diskError;
  }
  if (f.staticIP.trim() && !STATIC_IP.test(f.staticIP.trim())) {
    e.staticIP =
      'Use the kernel ip= form, for example 192.0.2.10::192.0.2.1:24 or 192.0.2.10::192.0.2.1:255.255.255.0:192.0.2.53.';
  }
  if (f.poolRef.trim()) {
    const p = poolNameProblem(f.poolRef.trim());
    if (p) {
      e.poolRef = p;
    }
  }
  const labels = parseMatchLabels(f.hostLabels);
  if (labels.problem) {
    e.hostLabels = labels.problem;
  }
  for (const k of ['minCPUCores', 'minMemoryGB', 'minDiskGB'] as const) {
    const p = positiveInt(f[k]);
    if (p) {
      e[k] = p;
    }
  }
  const rows = f.pciDevices.map(validatePciRow);
  if (rows.some((r) => Object.keys(r).length)) {
    e.pciDevices = rows;
  }
  return e;
}

export function templateObject(f: TemplateForm): Beskar7MachineTemplate {
  const spec: Beskar7MachineSpec = {
    ...f.carried.spec,
    targetImageURL: f.targetImageURL.trim(),
    inspectionImageURL: f.inspectionImageURL.trim(),
  };
  if (f.targetImageLayout) {
    spec.targetImageLayout = f.targetImageLayout;
  }
  if (f.digestMode === 'digest') {
    spec.targetImageDigest = f.targetImageDigest.trim();
  } else {
    spec.targetImageDigestURL = f.targetImageDigestURL.trim();
  }
  if (f.targetDisk.trim()) {
    spec.targetDisk = f.targetDisk.trim();
  }
  if (f.staticIP.trim()) {
    spec.staticIP = f.staticIP.trim();
  }
  if (f.poolRef.trim()) {
    spec.poolRef = f.poolRef.trim();
  }
  const matchLabels = parseMatchLabels(f.hostLabels).labels;
  const exprs = f.carried.matchExpressions;
  if (Object.keys(matchLabels).length || exprs?.length) {
    spec.hostSelector = {
      ...(Object.keys(matchLabels).length ? { matchLabels } : {}),
      ...(exprs?.length ? { matchExpressions: exprs } : {}),
    };
  }
  const hw: NonNullable<Beskar7MachineSpec['hardwareRequirements']> = { ...f.carried.hardware };
  for (const k of ['minCPUCores', 'minMemoryGB', 'minDiskGB'] as const) {
    if (f[k].trim()) {
      hw[k] = Number(f[k]);
    }
  }
  if (f.matchAt) {
    hw.matchAt = f.matchAt;
  }
  if (f.pciDevices.length) {
    hw.pciDevices = f.pciDevices.map(pciRequirementOf);
  }
  if (Object.keys(hw).length) {
    spec.hardwareRequirements = hw;
  }
  return {
    apiVersion: `${INFRA_GROUP}/v1beta2`,
    kind: KIND,
    metadata: { name: f.name, namespace: f.namespace } as Beskar7MachineTemplate['metadata'],
    spec: {
      template: {
        ...(f.carried.metadata ? { metadata: f.carried.metadata } : {}),
        spec,
      },
    },
  };
}
