import { diskLinkError } from '../../../core/target-disk';
import { awaitsReport } from '../../../core/host-inspection';
import type { Beskar7Machine, PhysicalHost } from '../../../core/k8s';

/**
 * The guided single-node provisioning form (ADR-0013). The gateway builds
 * and validates the objects; these checks only catch mistakes before the
 * round trip, with the same rules.
 */
export interface ProvisionForm {
  namespace: string;
  host: string;
  clusterName: string;
  machineName: string;
  nodeIp: string;
  inspectionImageUrl: string;
  targetImageUrl: string;
  digestMode: 'digest' | 'url';
  digest: string;
  digestUrl: string;
  targetDisk: string;
  minCpuCores: string;
  minMemoryGb: string;
  minDiskGb: string;
  kubernetesVersion: string;
  /** One public key per line. */
  sshKeys: string;
  imageSetsProviderId: boolean;
  podCidr: string;
  serviceCidr: string;
}

export type ProvisionErrors = Partial<Record<keyof ProvisionForm, string>>;

/** Pool membership labels: a pool may lend the host to other namespaces. */
const POOL_LABEL_PREFIX = 'pool.beskar7.infrastructure.cluster.x-k8s.io/';

/** The gateway's limit on a hardware minimum. */
const MAX_MINIMUM = 1 << 20;

/** The label the gateway pins the chosen host with. */
export const PIN_LABEL = 'forge.beskar7.io/provision-target';

export const emptyProvisionForm = (namespace = ''): ProvisionForm => ({
  namespace,
  host: '',
  clusterName: '',
  machineName: '',
  nodeIp: '',
  inspectionImageUrl: '',
  targetImageUrl: '',
  digestMode: 'digest',
  digest: '',
  digestUrl: '',
  targetDisk: '',
  // The minimums of Beskar7's example.
  minCpuCores: '2',
  minMemoryGb: '4',
  minDiskGb: '20',
  kubernetesVersion: '',
  sshKeys: '',
  imageSetsProviderId: false,
  podCidr: '10.42.0.0/16',
  serviceCidr: '10.43.0.0/16',
});

const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$/;
const DISK = /^\/dev\/[A-Za-z0-9._-]+$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const KEY =
  /^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/=]+( .*)?$/;

function urlError(v: string, httpsOnly = false): string | undefined {
  if (!v) {
    return 'Required.';
  }
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'Not a URL.';
  }
  if (/\s/.test(v) || !u.host) {
    return 'Not a URL.';
  }
  if (u.protocol !== 'https:' && (httpsOnly || u.protocol !== 'http:')) {
    return httpsOnly ? 'Must be an https:// URL.' : 'Must be an http:// or https:// URL.';
  }
  if (u.username || u.password) {
    return 'Must not carry credentials: Beskar7 shows this URL on the host.';
  }
  return undefined;
}

function nameError(v: string): string | undefined {
  if (!v) {
    return 'Required.';
  }
  return LABEL.test(v) && v.length <= 63
    ? undefined
    : 'Lowercase letters, digits and dashes, at most 63 characters.';
}

function ipError(v: string): string | undefined {
  if (!v) {
    return 'Required.';
  }
  // IPv6 is checked by the gateway.
  return IPV4.test(v) || (v.includes(':') && /^[0-9a-fA-F:.]+$/.test(v))
    ? v === '0.0.0.0'
      ? 'Not a usable address.'
      : undefined
    : 'Not an IP address.';
}

function minimum(v: string): string | undefined {
  return v === '' || (/^\d{1,7}$/.test(v) && Number(v) <= MAX_MINIMUM)
    ? undefined
    : `A whole number up to ${MAX_MINIMUM}, or empty.`;
}

/** An IPv4 network prefix with no host bits set, as the gateway requires. */
function cidrError(v: string): string | undefined {
  if (!v || v.includes(':')) {
    return undefined; // empty takes the default; IPv6 is checked by the gateway
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v);
  const octets = m ? m.slice(1, 5).map(Number) : [];
  const bits = m ? Number(m[5]) : -1;
  if (!m || octets.some((o) => o > 255) || bits > 32) {
    return 'A CIDR such as 10.42.0.0/16.';
  }
  const addr = octets.reduce((a, o) => a * 256 + o, 0);
  const hostBits = 2 ** (32 - bits);
  return addr % hostBits === 0 ? undefined : `Host bits are set: use the network address.`;
}

export function sshKeys(f: ProvisionForm): string[] {
  return f.sshKeys
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export function validateProvision(f: ProvisionForm): ProvisionErrors {
  const e: ProvisionErrors = {};
  e.namespace = f.namespace ? undefined : 'Required.';
  e.host = f.host ? undefined : 'Choose an Available host.';
  e.clusterName = nameError(f.clusterName);
  e.machineName = nameError(f.machineName);
  e.nodeIp = ipError(f.nodeIp);
  e.inspectionImageUrl = urlError(f.inspectionImageUrl);
  e.targetImageUrl = urlError(f.targetImageUrl);
  if (f.digestMode === 'digest') {
    e.digest = DIGEST.test(f.digest)
      ? undefined
      : 'sha256: followed by 64 lowercase hex characters (sha256sum of the image).';
  } else {
    e.digestUrl = urlError(f.digestUrl, true);
  }
  if (f.targetDisk) {
    e.targetDisk = f.targetDisk.startsWith('/dev/disk/')
      ? diskLinkError(f.targetDisk)
      : DISK.test(f.targetDisk)
        ? undefined
        : 'A device path such as /dev/sda, or a link in /dev/disk/by-id or by-path.';
  }
  e.minCpuCores = minimum(f.minCpuCores);
  e.minMemoryGb = minimum(f.minMemoryGb);
  e.minDiskGb = minimum(f.minDiskGb);
  e.kubernetesVersion = VERSION.test(f.kubernetesVersion)
    ? undefined
    : 'A version such as v1.31.0, matching the k3s in the image.';
  const keys = sshKeys(f);
  e.sshKeys = !keys.length
    ? 'At least one public key. The node gets no password.'
    : keys.length > 16
      ? 'At most 16 keys.'
      : keys.every((k) => KEY.test(k))
        ? undefined
        : 'One OpenSSH public key per line, without options.';
  e.podCidr = cidrError(f.podCidr);
  e.serviceCidr = cidrError(f.serviceCidr);
  for (const k of Object.keys(e) as (keyof ProvisionForm)[]) {
    if (e[k] === undefined) {
      delete e[k];
    }
  }
  return e;
}

/**
 * Pin label values that Beskar7Machines may select: matchLabels values, or
 * '*' when any machine uses the pin label in matchExpressions.
 */
export function selectedPins(machines: Beskar7Machine[]): Set<string> {
  const pins = new Set<string>();
  for (const m of machines) {
    const sel = m.spec?.hostSelector;
    const v = sel?.matchLabels?.[PIN_LABEL];
    if (v !== undefined) {
      pins.add(v);
    }
    if (sel?.matchExpressions?.some((e) => e.key === PIN_LABEL)) {
      pins.add('*');
    }
  }
  return pins;
}

/** A pin left by an earlier run: no Beskar7Machine selects it any more. */
export function stalePin(h: PhysicalHost, pins: Set<string> | null): boolean {
  const v = h.metadata.labels?.[PIN_LABEL];
  return v !== undefined && pins !== null && !pins.has('*') && !pins.has(v);
}

/**
 * Hosts the flow can pin: Available, unclaimed, not waiting for the inspection
 * their policy asks for, outside pools, and either
 * unpinned or pinned only by an earlier run. `pins` comes from
 * selectedPins; null (the machines could not be read) offers no pinned host.
 */
export function pinnableHosts(
  hosts: PhysicalHost[],
  pins: Set<string> | null = null,
): PhysicalHost[] {
  return hosts
    .filter(
      (h) =>
        h.status?.state === 'Available' &&
        !h.spec?.consumerRef?.name &&
        !awaitsReport(h) &&
        !h.spec?.consumerPool &&
        !h.metadata.deletionTimestamp &&
        !Object.keys(h.metadata.labels ?? {}).some((k) => k.startsWith(POOL_LABEL_PREFIX)) &&
        (!(PIN_LABEL in (h.metadata.labels ?? {})) || stalePin(h, pins)),
    )
    .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
}

const num = (v: string) => (v === '' ? 0 : Number(v));

/** The ProvisionNode request for a valid form. */
export function provisionRequest(f: ProvisionForm, dryRun: boolean) {
  return {
    namespace: f.namespace,
    clusterName: f.clusterName,
    machineName: f.machineName,
    hostName: f.host,
    nodeIp: f.nodeIp,
    inspectionImageUrl: f.inspectionImageUrl,
    targetImageUrl: f.targetImageUrl,
    targetImageDigest: f.digestMode === 'digest' ? f.digest : '',
    targetImageDigestUrl: f.digestMode === 'url' ? f.digestUrl : '',
    targetDisk: f.targetDisk,
    hardware: {
      minCpuCores: num(f.minCpuCores),
      minMemoryGb: num(f.minMemoryGb),
      minDiskGb: num(f.minDiskGb),
    },
    kubernetesVersion: f.kubernetesVersion,
    sshAuthorizedKeys: sshKeys(f),
    imageSetsProviderId: f.imageSetsProviderId,
    podCidr: f.podCidr,
    serviceCidr: f.serviceCidr,
    dryRun,
  };
}
