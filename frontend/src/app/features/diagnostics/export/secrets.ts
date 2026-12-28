/**
 * Removes the forms of secrets Forge knows from free text. The first part does
 * what SanitizeText in gateway/internal/resources/redact.go does, and both are
 * tested with gateway/internal/resources/testdata/sanitize.json. A URL in the
 * export also loses its query and fragment, which can hold an access key.
 */

const REDACTED = '[redacted]';
const MARKER = `${REDACTED}@`;

/** Where a URL starts. */
const SCHEME = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//g;
/** The "@" introduces an image digest rather than ending credentials. */
const IMAGE_REF =
  /^(\[[0-9a-fA-F:.%]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?\/[^@\s]*@sha(256|512):[0-9a-fA-F]+/;
/** An authority whose "port" is none: the start of a password with a "/" or " ". */
const BAD_PORT = /^[^/?#[\]:@\s"]*:[^/?#\s"]*[^0-9/?#\s"][^/?#\s"]*/;
/** The part of a URL Go's parser quotes in its errors, which can be the password. */
const URL_ERROR = /(invalid port |invalid URL escape |invalid character )"(?:[^"\\]|\\.)*"/g;
const BEARER = /(bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi;
const BASIC = /(authorization[\\"']*\s*[:=]\s*[\\"'[]*basic\s+)[A-Za-z0-9+/]+=*/gi;
const AUTHORITY = /^[^/?#\s"]+$/;
/** The rest of credentials that contain white space or a quote. */
const SPLIT = /^["\s]+[^\s"]*@/;
/** Bounds the search for the "@" after a password with white space or quotes. */
const MAX_PASSWORD = 128;

/** Every rule needs one of these. Most values are short words without any. */
const SUSPECT = /:\/\/|bearer\s|basic\s|invalid /i;

const QUERY = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>\\?#]*)([?#])[^\s"'<>\\]*/g;

/** What the gateway removes from a text. */
export function sanitizeText(s: string): string {
  return sanitizeURLs(s)
    .replace(URL_ERROR, `$1"${REDACTED}"`)
    .replace(BEARER, `$1${REDACTED}`)
    .replace(BASIC, `$1${REDACTED}`);
}

/** What the export removes from every text that it keeps. */
export function stripSecrets(s: string): string {
  if (!SUSPECT.test(s)) {
    return s;
  }
  return sanitizeText(s).replace(QUERY, `$1$2${REDACTED}`);
}

function sanitizeURLs(s: string): string {
  const ends = [...s.matchAll(SCHEME)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  if (!ends.length) {
    return s;
  }
  let out = s.slice(0, ends[0].end);
  ends.forEach((at, i) => {
    out += sanitizeURL(s.slice(at.end, ends[i + 1]?.end ?? s.length));
  });
  return out;
}

/** Gets the text after "://", up to and including the next one. */
function sanitizeURL(s: string): string {
  const stop = s.search(/[ \t\r\n"]/);
  const end = stop < 0 ? s.length : stop;
  const word = s.slice(0, end);
  const at = word.lastIndexOf('@');
  if (at >= 0) {
    return IMAGE_REF.test(word) ? s : MARKER + s.slice(at + 1);
  }
  // Punctuation after a URL is not part of it.
  const bad = BAD_PORT.exec(word.replace(/[:;,.)']+$/, ''))?.[0];
  if (bad) {
    const near = s.slice(0, end + MAX_PASSWORD).lastIndexOf('@');
    return near >= 0 ? MARKER + s.slice(near + 1) : REDACTED + s.slice(bad.length);
  }
  // https://admin:12 34@bmc: what looks like a port is half a password.
  const rest = SPLIT.exec(s.slice(end))?.[0];
  if (
    rest &&
    AUTHORITY.test(word) &&
    (word.replace(/:+$/, '').includes(':') || rest.includes(':'))
  ) {
    return MARKER + s.slice(end + rest.length);
  }
  return s;
}
