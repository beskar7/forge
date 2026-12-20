/**
 * Rules shared by the Users page. The name rule matches the gateway's
 * (gateway/internal/localaccounts ValidName), so a name the form accepts is
 * one the account file can hold.
 */
const NAME = /^[a-z0-9][a-z0-9._@-]{0,63}$/;

/** The gateway's minimum password length (localaccounts.MinPasswordLen). */
export const MIN_PASSWORD = 12;
/** The gateway refuses longer passwords. */
export const MAX_PASSWORD = 1024;

export function validName(s: string): boolean {
  return NAME.test(s);
}

/** Splits "a, b c" into ["a", "b", "c"], dropping empty entries and duplicates. */
export function parseGroups(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((g) => g !== ''))];
}

/** The first group that the gateway would refuse, if any. */
export function invalidGroup(groups: string[]): string | undefined {
  return groups.find((g) => !validName(g));
}

/** Why a password cannot be used, or null. */
export function passwordProblem(password: string, confirm: string): string | null {
  // Characters, as the gateway counts them, not UTF-16 units.
  if ([...password].length < MIN_PASSWORD) {
    return `The password needs at least ${MIN_PASSWORD} characters.`;
  }
  if (password.length > MAX_PASSWORD) {
    return `The password may have at most ${MAX_PASSWORD} characters.`;
  }
  if (password !== confirm) {
    return 'The passwords do not match.';
  }
  return null;
}

/** name without prefix, or null when name does not carry it. */
export function withoutPrefix(name: string, prefix: string): string | null {
  if (!name) {
    return null;
  }
  if (!prefix) {
    return name;
  }
  return name.startsWith(prefix) ? name.slice(prefix.length) : null;
}

/** A light email check: the gateway stores what it gets. */
export function plausibleEmail(s: string): boolean {
  return s === '' || /^[^\s@]+@[^\s@]+$/.test(s);
}
