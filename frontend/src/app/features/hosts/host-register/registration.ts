import type { KubeObject } from '../../../core/k8s';
import { imageUrlProblem } from '../host-detail/host-ops';

/** What the registration form collects. The password never leaves this object except in the credentials request. */
export interface RegistrationForm {
  namespace: string;
  name: string;
  /** Redfish service URL, e.g. https://10.0.0.5 */
  address: string;
  tls: 'verify' | 'insecure' | 'ca';
  caSecret: string;
  credentials: 'new' | 'existing';
  secretName: string;
  username: string;
  password: string;
  /** bmc-addresses entries, comma- or space-separated. */
  bmcAddresses: string;
  /** Let Beskar7 (v0.17) inspect the host by itself, with this inspector. */
  inspect: boolean;
  inspectorUrl: string;
}

export type FormErrors = Partial<Record<keyof RegistrationForm, string>>;

export const emptyForm = (namespace = ''): RegistrationForm => ({
  namespace,
  name: '',
  address: '',
  tls: 'verify',
  caSecret: '',
  credentials: 'new',
  secretName: '',
  username: '',
  password: '',
  bmcAddresses: '',
  inspect: false,
  inspectorUrl: '',
});

const LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
/** The PhysicalHost CRD's pattern for spec.redfishConnection.address. */
const ADDRESS = /^(https?:\/\/)[a-zA-Z0-9.-]+(:[0-9]+)?(\/.*)?$/;
const ENTRY = /^(\*\.)?[a-zA-Z0-9.:/-]+$/;

/** The host part of a Redfish URL, or null. */
export function bmcHostOf(address: string): string | null {
  if (!ADDRESS.test(address)) {
    return null;
  }
  try {
    return new URL(address).hostname || null;
  } catch {
    return null;
  }
}

export function addressList(f: RegistrationForm): string[] {
  return f.bmcAddresses.split(/[\s,]+/).filter(Boolean);
}

/** The TLS mode in effect: none applies to an http:// address. */
export function tlsMode(f: RegistrationForm): RegistrationForm['tls'] | 'none' {
  return f.address.startsWith('http://') ? 'none' : f.tls;
}

/** Whether the Secret must allow insecure transport (http, or no TLS verification). */
export function insecureTransport(f: RegistrationForm): boolean {
  const tls = tlsMode(f);
  return tls === 'none' || tls === 'insecure';
}

/** The CA bundle Secret to use, if any. */
export function caSecretFor(f: RegistrationForm): string {
  return tlsMode(f) === 'ca' ? f.caSecret : '';
}

/**
 * Why Beskar7 would refuse an entry, mirroring the checks it applies. The
 * gateway applies the full rules (including public suffixes) in its dry run.
 */
export function entryProblem(a: string): string | null {
  if (!ENTRY.test(a) || a === '*') {
    return `${a} is not an IP address, CIDR, host name or *.domain wildcard.`;
  }
  if (/^\*\.[^.]+$/.test(a)) {
    return `${a} is a wildcard over a top-level domain.`;
  }
  const cidr = /^(.+)\/(\d+)$/.exec(a);
  if (cidr) {
    const v6 = cidr[1].includes(':');
    const bits = Number(cidr[2]);
    if (bits > (v6 ? 128 : 32)) {
      return `${a} is not a valid CIDR.`;
    }
    if (bits < (v6 ? 32 : 8)) {
      return `${a} is wider than /${v6 ? 32 : 8}.`;
    }
    if (/^::ffff:/i.test(cidr[1])) {
      return `${a} is an IPv4-mapped IPv6 CIDR; list the IPv4 CIDR instead.`;
    }
  }
  return null;
}

export function secretNameFor(f: RegistrationForm): string {
  return f.secretName || (f.name ? `${f.name}-bmc` : '');
}

export function validate(f: RegistrationForm): FormErrors {
  const e: FormErrors = {};
  if (!LABEL.test(f.namespace)) {
    e.namespace = 'Choose a namespace.';
  }
  if (!LABEL.test(f.name) || f.name.length > 59) {
    e.name =
      'Lower-case letters, digits and hyphens; start and end with a letter or digit; at most 59 characters.';
  }
  if (!ADDRESS.test(f.address)) {
    e.address =
      'An http:// or https:// URL with a host name or IPv4 address, e.g. https://10.0.0.5.';
  }
  if (tlsMode(f) === 'ca' && !SUBDOMAIN.test(f.caSecret)) {
    e.caSecret = 'Name the Secret in this namespace that holds ca.crt.';
  }
  const secret = secretNameFor(f);
  if (!SUBDOMAIN.test(secret) || secret.length > 253) {
    e.secretName = 'A valid Secret name (lower-case letters, digits, hyphens and dots).';
  }
  if (f.credentials === 'new') {
    if (!f.username) {
      e.username = 'Enter the BMC username.';
    }
    if (!f.password) {
      e.password = 'Enter the BMC password.';
    }
    const entries = addressList(f);
    if (entries.length === 0) {
      e.bmcAddresses = 'List at least one address the credentials may be sent to.';
    } else if (entries.some((a) => entryProblem(a))) {
      e.bmcAddresses = entries.map(entryProblem).find(Boolean)!;
    } else {
      const host = bmcHostOf(f.address);
      if (host && !entries.some((a) => covers(a, host))) {
        e.bmcAddresses = `None of these entries covers ${host}; Beskar7 would not send the credentials.`;
      }
    }
  }
  if (f.inspect) {
    const problem = imageUrlProblem(f.inspectorUrl);
    if (problem) {
      e.inspectorUrl = problem;
    }
  }
  return e;
}

/** A best-effort local check that an entry authorizes host (CIDRs are not evaluated). */
function covers(entry: string, host: string): boolean {
  const h = host.toLowerCase();
  const a = entry.toLowerCase();
  if (a.includes('/')) {
    return true;
  }
  if (a.startsWith('*.')) {
    return h.endsWith(a.slice(1)) && h !== a.slice(2);
  }
  return a === h;
}

/** The PhysicalHost to create. It names the Secret but holds no credentials. */
export function hostObject(f: RegistrationForm): KubeObject {
  const redfish: Record<string, unknown> = {
    address: f.address,
    credentialsSecretRef: secretNameFor(f),
  };
  if (tlsMode(f) === 'insecure') {
    redfish['insecureSkipVerify'] = true;
  }
  if (caSecretFor(f)) {
    redfish['caBundleSecretRef'] = caSecretFor(f);
  }
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name: f.name, namespace: f.namespace },
    spec: {
      redfishConnection: redfish,
      ...(f.inspect ? { inspection: { imageURL: f.inspectorUrl, policy: 'OnRegistration' } } : {}),
    },
  } as KubeObject;
}
