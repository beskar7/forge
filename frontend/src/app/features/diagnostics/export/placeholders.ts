/** What a placeholder stands for; the word is part of it, as in <host-1>. */
export type NameKind =
  | 'namespace'
  | 'host'
  | 'pool'
  | 'machine'
  | 'template'
  | 'cluster'
  | 'deployment'
  | 'machineset'
  | 'secret'
  | 'node'
  | 'zone'
  | 'class'
  | 'object'
  | 'owner'
  | 'finalizer'
  | 'component'
  | 'person'
  | 'group'
  | 'value'
  | 'address'
  | 'ip'
  | 'mac'
  | 'serial'
  | 'disk'
  | 'interface'
  | 'uuid'
  | 'email';

/** Reported by firmware that has no serial number. */
const NO_SERIAL =
  /^(0+|x+|n\/?a|none|null|unknown|default( string)?|not (specified|available|applicable|present)|to be filled by o\.?e\.?m\.?|system serial number|chassis serial number|123456789\d*|\.+|-+)$/i;
/** Shorter serial numbers would match ordinary words and numbers in a text. */
const MIN_SERIAL_IN_TEXT = 6;

/** Paths of a disk that name nothing but local hardware. */
const LOCAL_PATH = /^(pci|platform|acpi|virtio-pci)-[A-Za-z0-9:._-]+$/;
const REMOTE_PATH =
  /(^|-)(ip|iscsi|fc|sas|wwn|naa|iqn|eui|fcoe|nvme-of|ccw)(-|\.|:|$)|0x[0-9a-f]{8}/i;

const WORD = String.raw`[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?`;
const NOT_IN_WORD = String.raw`(?<![A-Za-z0-9_-])`;

const SOURCES = {
  url: String.raw`[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>\\]+`,
  disk: String.raw`\/dev\/disk\/by-[a-z]+\/[^\s"'<>\\,;)]+`,
  email: String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+`,
  mac: String.raw`(?<![0-9A-Fa-f:-])(?:[0-9A-Fa-f]{2}(?<sep>[:-]))(?:[0-9A-Fa-f]{2}\k<sep>){4}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:-])`,
  ip6: String.raw`(?<![0-9A-Za-z:.])[0-9A-Fa-f]{0,4}:[0-9A-Fa-f:]*:[0-9A-Fa-f:.]*(?![0-9A-Za-z])`,
  ip4: String.raw`(?<![0-9A-Za-z.])\d{1,3}(?:\.\d{1,3}){3}(?![0-9A-Za-z]|\.\d)`,
  uuid: String.raw`(?<![0-9A-Za-z-])[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}(?![0-9A-Za-z-])`,
  word: WORD,
};

/**
 * Replaces the names and addresses of a site by placeholders, the same value
 * always by the same one. Every name has to be known before the first text is
 * replaced: a name that several kinds share gets a placeholder of its own in
 * texts, and one found later would already have been missed.
 */
export class Placeholders {
  private readonly names = new Map<string, Map<NameKind, string>>();
  private readonly shared = new Map<string, string>();
  private readonly counts = new Map<string, number>();
  /** Known values that are not one word, such as "Jane Doe" or a finalizer. */
  private readonly phrases = new Set<string>();
  private pattern: RegExp | null = null;

  constructor(readonly active: boolean) {}

  /** Makes a name known, so that it is found in texts too. */
  know(kind: NameKind, value: string | undefined): void {
    if (!this.active || !value) {
      return;
    }
    const v = canonical(kind, value);
    this.placeholder(kind, v);
    if (!new RegExp(`^${WORD}$`).test(v) && !this.phrases.has(v)) {
      this.phrases.add(v);
      this.pattern = null;
    }
  }

  /** The placeholder for a field that holds a name of this kind. */
  name(kind: NameKind, value: string): string {
    return this.active && value ? this.placeholder(kind, canonical(kind, value)) : value;
  }

  /** What a text says instead of this name, if that differs from the field. */
  alias(kind: NameKind, value: string): string | undefined {
    const inText = this.active ? this.inText(canonical(kind, value)) : undefined;
    return inText && inText !== this.name(kind, value) ? inText : undefined;
  }

  serial(value: string): string {
    const v = value.trim();
    if (!this.active || !v || NO_SERIAL.test(v)) {
      return value;
    }
    // A short one gets a key that no text can contain.
    return this.placeholder('serial', v.length < MIN_SERIAL_IN_TEXT ? `\0${v}` : v);
  }

  knowSerial(value: string | undefined): void {
    if (value && value.trim().length >= MIN_SERIAL_IN_TEXT && !NO_SERIAL.test(value.trim())) {
      this.know('serial', value);
    }
  }

  /** A host name, an IP address, or one with a port or prefix length. */
  address(value: string): string {
    if (!this.active || !value) {
      return value;
    }
    const m =
      /^(\[[^\]]+\]|[^:/]+|[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*:[0-9A-Fa-f:.%a-z]*)((?::\d+)?(?:\/\d+)?)$/.exec(
        value,
      );
    const [host, rest] = m ? [m[1], m[2]] : [value, ''];
    const bracketed = /^\[(.+)\]$/.exec(host);
    const ip = this.ip(bracketed ? bracketed[1] : host);
    if (ip !== undefined) {
      return (bracketed && ip === bracketed[1] ? host : ip) + rest;
    }
    const name = canonical('address', host);
    return (this.inText(name) ?? this.placeholder('address', name)) + rest;
  }

  mac(value: string): string {
    return this.name('mac', value);
  }

  interface(value: string): string {
    return /^[a-z]+x[0-9a-f]{12}(?![0-9a-f])/i.test(value) ? this.name('interface', value) : value;
  }

  disk(value: string): string {
    const m = /^(\/dev\/disk\/by-([a-z]+)\/)(.+)$/.exec(value);
    if (
      !this.active ||
      !m ||
      (m[2] === 'path' && LOCAL_PATH.test(m[3]) && !REMOTE_PATH.test(m[3]))
    ) {
      return value;
    }
    return m[1] + this.placeholder('disk', m[3]);
  }

  /** Makes the names in the provider IDs of a text known. */
  knowProviderIDs(text: string): void {
    for (const [, namespace, host] of text.matchAll(
      /b7:\/\/([a-z0-9.-]+)\/([a-z0-9.-]*[a-z0-9])/g,
    )) {
      this.know('namespace', namespace);
      this.know('host', host);
    }
  }

  /** Secrets have to be removed from it before: a placeholder could hide them. */
  text(value: string): string {
    if (!this.active || !value) {
      return value;
    }
    this.pattern ??= this.compile();
    return value.replace(this.pattern, (...args) => {
      const g = args.at(-1) as Record<string, string | undefined>;
      const all = args[0] as string;
      if (g['url'] !== undefined) {
        return this.url(all);
      }
      if (g['phrase'] !== undefined) {
        return this.inText(all) ?? this.inText(all.toLowerCase()) ?? all;
      }
      if (g['disk'] !== undefined) {
        return this.disk(all);
      }
      if (g['email'] !== undefined) {
        return this.inText(all.toLowerCase()) ?? this.name('email', all);
      }
      if (g['mac'] !== undefined) {
        return this.mac(all);
      }
      if (g['ip6'] !== undefined || g['ip4'] !== undefined) {
        // The full stop of a sentence is not part of an address.
        const ip = all.replace(/\.$/, '');
        return (this.ip(ip) ?? ip) + all.slice(ip.length);
      }
      if (g['uuid'] !== undefined) {
        return this.name('uuid', all);
      }
      return this.word(all);
    });
  }

  /**
   * Scheme, host, port and the last part of the path. A name in it is found as
   * in any text. A Redfish path stays: it helps, and names no customer.
   */
  url(value: string): string {
    if (!this.active) {
      return value;
    }
    const m =
      /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(\[redacted\]@?)?(\[[^\]]*\]|[^/?#:]*)(:\d+)?([^?#]*)(.*)$/s.exec(
        value,
      );
    if (!m) {
      return '<url>';
    }
    const [, scheme, user = '', host, port = '', rawPath, query] = m;
    // Punctuation after a URL is not part of it.
    const path = query ? rawPath : rawPath.replace(/[),.;:\]]+$/, '');
    const after = rawPath.slice(path.length);
    const segments = path.split('/').filter(Boolean);
    let shown: string;
    if (scheme.toLowerCase() === 'b7://') {
      // A provider ID: the namespace and the name of a host.
      return (
        scheme +
        this.name('namespace', host) +
        (segments.length ? '/' + this.name('host', segments.join('/')) : '') +
        after
      );
    } else if (segments[0]?.toLowerCase() === 'redfish') {
      shown = '/' + segments.map((s) => this.part(s)).join('/');
    } else if (segments.length > 1) {
      shown = '/…/' + this.part(segments[segments.length - 1]);
    } else {
      shown = path ? '/' + (segments[0] ? this.part(segments[0]) : '') : '';
    }
    return scheme + user + (host ? this.address(host) : '') + port + shown + after + query;
  }

  /** One part of a path, which can be a name, or an image with tag and digest. */
  private part(s: string): string {
    return s.replace(new RegExp(SOURCES.uuid + '|' + WORD, 'g'), (w) =>
      /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(w) ? this.name('uuid', w) : this.word(w),
    );
  }

  private word(w: string): string {
    const known = this.inText(w) ?? (w.includes('.') ? this.inText(w.toLowerCase()) : undefined);
    if (known) {
      return known;
    }
    // Names can be joined, as in worker-01.metal. The keys of Kubernetes stay.
    if (w.includes('.') && !/(^|[.-])(k8s|kubernetes)\.io$/.test(w)) {
      return w
        .split('.')
        .map((x) => this.inText(x) ?? x)
        .join('.');
    }
    return /^[a-z]+x[0-9a-f]{12}$/i.test(w) ? this.name('interface', w) : w;
  }

  /** Undefined if it is no IP address. Those that say "any" or "this machine" stay. */
  private ip(value: string): string | undefined {
    const [bare, zone] = value.split('%', 2);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) {
      if (bare.split('.').some((n) => Number(n) > 255)) {
        return undefined;
      }
      return bare === '0.0.0.0' || bare.startsWith('127.') ? value : this.name('ip', bare);
    }
    const v6 = canonicalIPv6(bare);
    if (v6 === undefined) {
      return undefined;
    }
    return v6 === '::' || v6 === '::1'
      ? value
      : this.name('ip', v6) + (zone !== undefined ? '%' + this.interface(zone) : '');
  }

  private inText(v: string): string | undefined {
    const kinds = this.names.get(v);
    if (!kinds) {
      return undefined;
    }
    if (kinds.size === 1) {
      return [...kinds.values()][0];
    }
    let p = this.shared.get(v);
    if (!p) {
      p = this.next('name');
      this.shared.set(v, p);
    }
    return p;
  }

  private placeholder(kind: NameKind, v: string): string {
    let kinds = this.names.get(v);
    if (!kinds) {
      kinds = new Map();
      this.names.set(v, kinds);
    }
    let p = kinds.get(kind);
    if (!p) {
      p = this.next(kind);
      kinds.set(kind, p);
    }
    return p;
  }

  private next(kind: string): string {
    const n = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, n);
    return `<${kind}-${n}>`;
  }

  private compile(): RegExp {
    const phrases = [...this.phrases]
      .sort((a, b) => b.length - a.length)
      .map((p) => p.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
    const { url, disk, email, mac, ip6, ip4, uuid, word } = SOURCES;
    return new RegExp(
      [
        `(?<url>${url})`,
        ...(phrases.length
          ? [`(?<phrase>${NOT_IN_WORD}(?:${phrases.join('|')})(?![A-Za-z0-9_-]))`]
          : ['(?<phrase>(?!))']),
        `(?<disk>${disk})`,
        `(?<email>${email})`,
        `(?<mac>${mac})`,
        `(?<uuid>${uuid})`,
        `(?<ip6>${ip6})`,
        `(?<ip4>${ip4})`,
        `(?<word>${word})`,
      ].join('|'),
      'g',
    );
  }
}

/** One spelling for values that have several. */
function canonical(kind: NameKind, v: string): string {
  switch (kind) {
    case 'mac':
      return v.toLowerCase().replaceAll('-', ':');
    case 'ip':
      return canonicalIPv6(v) ?? v;
    case 'address':
    case 'email':
    case 'uuid':
      return v.toLowerCase().replace(/\.$/, '');
    default:
      return v.trim();
  }
}

/** The shortest form of an IPv6 address, or undefined if it is none. */
export function canonicalIPv6(v: string): string | undefined {
  if (!v.includes(':') || !/^[0-9A-Fa-f:.]+$/.test(v)) {
    return undefined;
  }
  try {
    return new URL(`http://[${v}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
}
