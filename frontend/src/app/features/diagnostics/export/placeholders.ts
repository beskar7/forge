import { trimEnd } from './secrets';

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

/** Names of the kernel, which say nothing about the site. */
const KERNEL_DISK =
  /^(\/dev\/)?((sd|hd|vd|xvd|dasd)[a-z]{1,3}\d{0,3}|(nvme\d{1,3}((c\d{1,3})?n\d{1,3})?|mmcblk\d{1,3}(boot\d)?|(md|loop|sr|ram|bcache|pmem)\d{1,3})(p\d{1,3})?|dm-\d{1,4})$/;

const WORD = String.raw`[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?`;
const NOT_IN_WORD = String.raw`(?<![A-Za-z0-9_-])`;
const IP4 = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
const IP4_ALONE = new RegExp(String.raw`(?<![0-9A-Za-z.])${IP4}(?!\d|\.\d)`, 'g');
/** Within a longer word, as in ip-10.0.0.1 or 01-aa-bb-cc-dd-ee-ff. */
const IP4_INSIDE = new RegExp(String.raw`(?<![\d.])${IP4}(?!\d|\.\d)`, 'g');
const IP4_DASHED = /(?<!\d)(?<!\d-)\d{1,3}(?:-\d{1,3}){3}(?!-?\d)/g;
const MAC_IN_COLONS = /(?<![0-9a-f])[0-9a-f]{2}(?::[0-9a-f]{2}){5}(?![0-9a-f])/gi;
const MAC_INSIDE = /(?<![0-9a-z])[0-9a-f]{2}(?:[-_][0-9a-f]{2}){5}(?![0-9a-f])/gi;

/**
 * What to look for in a text. Every part is bounded or cannot start inside its
 * own match: a long text must not take long, whatever is in it.
 */
const SOURCES = {
  // Two URLs in a list are two.
  url: String.raw`[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/(?:(?![,;][a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/)[^\s"'<>\\])+`,
  disk: String.raw`\/dev\/(?:disk\/by-[a-z]{1,20}|mapper)\/[^\s"'<>\\,;)]+`,
  // Identifiers of a disk or a storage target.
  wwn: String.raw`(?<![0-9A-Za-z])(?:wwn-0x[0-9a-f]+|(?:naa|eui)\.[0-9a-f]+|(?:iqn|nqn)\.\d{4}-\d\d\.[^\s"'<>\\,;)]+)`,
  email: String.raw`[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+`,
  // Also the longer ones of InfiniBand.
  mac: String.raw`(?<![0-9A-Fa-f])(?<!(?<![0-9A-Za-z])[0-9A-Fa-f]{2}[:-])[0-9A-Fa-f]{2}(?<sep>[:-])[0-9A-Fa-f]{2}(?:\k<sep>[0-9A-Fa-f]{2}){4,18}(?![0-9A-Fa-f]|[:-][0-9A-Fa-f])`,
  uuid: String.raw`(?<![0-9A-Za-z-])[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}(?![0-9A-Za-z-])`,
  // Digits and colons in a row: colons() says what they are.
  colons: String.raw`(?<![0-9A-Za-z.])(?=[0-9A-Fa-f.]{0,15}:)[0-9A-Fa-f:.]{2,64}(?:%[A-Za-z0-9._-]{1,20})?`,
  ip4: String.raw`(?<![0-9A-Za-z.])${IP4}(?![0-9A-Za-z]|\.\d)`,
  // A word up to a MAC address, which would else be taken for its end.
  before: String.raw`[A-Za-z0-9][A-Za-z0-9._-]{0,63}?(?=[-_.](?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f]))`,
  word: WORD,
};
/** As Go and JSON write a line break or "<": its letters are not part of a name. */
const ESCAPE = /\\(u[0-9a-fA-F]{4}|[nrt])([A-Za-z0-9._-]*)/g;
const IS_WORD = new RegExp(`^${WORD}$`);

/**
 * Replaces the names and addresses of a site by placeholders, the same value
 * always by the same one. Every name has to be known before the first text is
 * replaced: a name that several kinds share gets a placeholder of its own in
 * texts, and one found later would already have been missed.
 */
export class Placeholders {
  private readonly names = new Map<string, Map<NameKind, string>>();
  /** For texts that write a name in another case than its field. */
  private readonly spellings = new Map<string, string>();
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
    if (!v) {
      return;
    }
    this.placeholder(kind, v);
    if (!IS_WORD.test(v) && !this.phrases.has(v)) {
      this.phrases.add(v);
      this.pattern = null;
    }
  }

  /** The placeholder for a field that holds a name of this kind. */
  name(kind: NameKind, value: string): string {
    const v = this.active ? canonical(kind, value) : '';
    return v ? this.placeholder(kind, v) : value;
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
    if (!this.active || !value || /^localhost(:\d+)?$/i.test(value)) {
      return value;
    }
    const m =
      value.length > 300
        ? null
        : /^(\[[^\]]+\]|[^:/]+|[0-9A-Fa-f:.]+(?:%[A-Za-z0-9._-]+)?)((?::\d+)?(?:\/\d+)?)$/.exec(
            value,
          );
    const [host, rest] = m ? [m[1], m[2]] : [value, ''];
    const bracketed = /^\[(.+)\]$/.exec(host);
    const ip = this.ip(bracketed ? bracketed[1] : host);
    if (ip !== undefined) {
      return (bracketed && ip === bracketed[1] ? host : ip) + rest;
    }
    const name = canonical('address', host);
    if (!name) {
      return value;
    }
    if (host !== name && !this.spellings.has(host)) {
      this.spellings.set(host, name);
    }
    return (this.inText(name) ?? this.placeholder('address', name, host)) + rest;
  }

  mac(value: string): string {
    return this.name('mac', value);
  }

  interface(value: string): string {
    return /^[a-z]+x[0-9a-f]{12}(?![0-9a-f])/i.test(value) ? this.name('interface', value) : value;
  }

  disk(value: string): string {
    if (!this.active || !value || KERNEL_DISK.test(value)) {
      return value;
    }
    const m = /^(\/dev\/(?:disk\/by-([a-z]+)|mapper)\/)(.+)$/s.exec(value);
    if (!m) {
      return this.placeholder('disk', value);
    }
    return m[2] === 'path' && LOCAL_PATH.test(m[3]) && !REMOTE_PATH.test(m[3])
      ? value
      : m[1] + this.placeholder('disk', m[3]);
  }

  /** Makes known what the URLs and provider IDs in a text name. */
  learn(text: string): void {
    if (!this.active || !text.includes('://')) {
      return;
    }
    const url =
      /([a-z][a-z0-9+.-]{0,30}):\/\/(?:\[redacted\]@?)?(\[[0-9a-f:.%]{2,60}\]|[a-z0-9._-]{1,253})(?:\/([a-z0-9.-]{1,253}))?/gi;
    for (const [, scheme, host, first] of text.matchAll(url)) {
      if (scheme.toLowerCase() === 'b7') {
        this.know('namespace', host);
        this.know('host', first && trimEnd(first, '.'));
      } else {
        this.address(trimEnd(host, '.'));
      }
    }
  }

  /** Secrets have to be removed from it before: a placeholder could hide them. */
  text(value: string): string {
    if (!this.active || !value) {
      return value;
    }
    let out = '';
    let pos = 0;
    for (const m of value.matchAll(ESCAPE)) {
      // CORP\nina is an account, not a line break before "ina".
      const w = trimEnd(m[1] + m[2], '._-');
      if (m[1].length > 1 || !(this.inText(w) ?? this.inText(w.split('.', 1)[0]))) {
        const end = m.index + 1 + m[1].length;
        out += this.plainText(value.slice(pos, m.index)) + value.slice(m.index, end);
        pos = end;
      }
    }
    return out + this.plainText(value.slice(pos));
  }

  private plainText(value: string): string {
    this.pattern ??= this.compile();
    return value.replace(this.pattern, (...args) => {
      const g = args.at(-1) as Record<string, string | undefined>;
      const all = args[0] as string;
      if (g['url'] !== undefined) {
        return this.url(all);
      }
      if (g['phrase'] !== undefined) {
        return this.inText(all) ?? all;
      }
      if (g['disk'] !== undefined) {
        return this.disk(all);
      }
      if (g['email'] !== undefined) {
        return this.inText(all) ?? this.name('email', all);
      }
      if (g['wwn'] !== undefined) {
        return this.placeholder('disk', trimEnd(all, '.:'));
      }
      if (g['mac'] !== undefined) {
        // PXE puts the type of the network card before the address.
        const pxe = /^01-(..(?:-..){5})$/.exec(all);
        return pxe ? '01-' + this.mac(pxe[1]) : this.mac(all);
      }
      if (g['colons'] !== undefined) {
        const next = (args.at(-2) as string)[(args.at(-3) as number) + all.length] ?? '';
        return this.colons(all, /[0-9A-Za-z]/.test(next));
      }
      if (g['ip4'] !== undefined) {
        return this.ip(all) ?? all;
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
    // Punctuation after a URL is not part of it.
    const bare = trimEnd(value, '),.;:');
    return this.urlParts(bare) + value.slice(bare.length);
  }

  private urlParts(value: string): string {
    const m =
      /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(\[redacted\]@?)?(\[[^\]]*\]|[^/?#:]*)(:\d+)?([^?#]*)(.*)$/s.exec(
        value,
      );
    if (!m) {
      return '<url>';
    }
    const [, scheme, user = '', host, port = '', rawPath, query] = m;
    // Punctuation after a URL is not part of it.
    const path = query ? rawPath : trimEnd(rawPath, '),.;:]');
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

  /** One part of a path, which can be a name, an address, or an image with tag and digest. */
  private part(s: string): string {
    const plain = s.replace(/%3a/gi, ':');
    const shown = this.text(plain);
    return shown === plain ? s : shown;
  }

  /** An IPv6 address, or IPv4 addresses, ports and times between colons. */
  private colons(all: string, continued: boolean): string {
    const start = /^:(?!:)/.exec(all)?.[0] ?? '';
    const run = all.slice(start.length);
    if (!continued) {
      const bare = trimEnd(run, '.');
      // Without the colon of "fd00::1: refused", then without a port.
      for (const c of [bare, bare.replace(/:$/, ''), bare.replace(/:\d{1,5}:?$/, '')]) {
        const ip = c.includes(':') ? this.ip(c) : undefined;
        if (ip !== undefined) {
          return start + ip + run.slice(c.length);
        }
      }
    }
    const macs = run.replace(MAC_IN_COLONS, (x) => this.inText(x.toLowerCase()) ?? x);
    if (macs !== run) {
      return start + macs;
    }
    return start + run.replace(IP4_ALONE, (x) => this.ip(x) ?? x);
  }

  /** A known MAC address without separators or with those of a switch, or an interface named after one. */
  private hardware(w: string): string | undefined {
    const hex = w.replaceAll('.', '');
    if (/^[0-9a-f]{12}$/i.test(hex)) {
      return this.inText(hex.toLowerCase().replace(/(..)(?!$)/g, '$1:'));
    }
    return /^[a-z]+x[0-9a-f]{12}$/i.test(w) ? this.name('interface', w) : undefined;
  }

  private word(w: string): string {
    const known = this.inText(w);
    if (known) {
      return known;
    }
    const single = this.hardware(w);
    if (single) {
      return single;
    }
    // Addresses in a longer word can be versions: only known ones are replaced.
    const inside = w
      .replace(IP4_INSIDE, (x) => this.inText(x) ?? x)
      .replace(IP4_DASHED, (x) => this.inText(x.replaceAll('-', '.')) ?? x)
      .replace(MAC_INSIDE, (x) => this.inText(x.replace(/[-_]/g, ':').toLowerCase()) ?? x);
    if (inside !== w) {
      return inside;
    }
    // Names can be joined, as in worker-01.metal. The keys of Kubernetes stay.
    return w.includes('.') && !/(^|[.-])(k8s|kubernetes)\.io$/.test(w)
      ? w
          .split('.')
          .map((x) => this.inText(x) ?? this.hardware(x) ?? x)
          .join('.')
      : w;
  }

  /** Undefined if it is no IP address. Those that say "any" or "this machine" stay. */
  private ip(value: string): string | undefined {
    const [bare, zone] = value.split('%', 2);
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) {
      // 7.00.30.00 is the version of some firmware.
      if (bare.split('.').some((n) => Number(n) > 255 || /^0\d/.test(n))) {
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
    let kinds = this.names.get(v);
    if (!kinds) {
      const spelled = this.spellings.get(v) ?? this.spellings.get(v.toLowerCase());
      kinds = spelled === undefined ? undefined : this.names.get(spelled);
      if (spelled === undefined || !kinds) {
        return undefined;
      }
      v = spelled;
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

  private placeholder(kind: NameKind, v: string, field = v): string {
    let kinds = this.names.get(v);
    if (!kinds) {
      kinds = new Map();
      this.names.set(v, kinds);
    }
    let p = kinds.get(kind);
    if (!p) {
      p = this.next(kind);
      kinds.set(kind, p);
      // "will" is not the user Will, and "the BMC" not https://bmc.
      const exact = (kind === 'person' || kind === 'address') && /^[a-z]+$/i.test(v);
      if (!exact) {
        this.spellings.set(v.toLowerCase(), v);
      } else if (field !== v) {
        this.spellings.set(field, v);
      }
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
    const { url, disk, wwn, email, mac, uuid, colons, ip4, before, word } = SOURCES;
    return new RegExp(
      [
        `(?<url>${url})`,
        ...(phrases.length
          ? [`(?<phrase>${NOT_IN_WORD}(?:${phrases.join('|')})(?![A-Za-z0-9_-]))`]
          : ['(?<phrase>(?!))']),
        `(?<disk>${disk})`,
        `(?<wwn>${wwn})`,
        `(?<email>${email})`,
        `(?<mac>${mac})`,
        `(?<uuid>${uuid})`,
        `(?<colons>${colons})`,
        `(?<ip4>${ip4})`,
        `(?<before>${before})`,
        `(?<word>${word})`,
      ].join('|'),
      'gi',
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
