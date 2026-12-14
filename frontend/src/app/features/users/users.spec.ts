import {
  invalidGroup,
  parseGroups,
  passwordProblem,
  plausibleEmail,
  validName,
  withoutPrefix,
} from './users';

describe('user management rules', () => {
  it('accepts the names the gateway accepts', () => {
    expect(validName('ops')).toBe(true);
    expect(validName('jane.doe@example.com')).toBe(true);
    expect(validName('a'.repeat(64))).toBe(true);
    expect(validName('a'.repeat(65))).toBe(false);
    expect(validName('Ops')).toBe(false);
    expect(validName('-ops')).toBe(false);
    expect(validName('')).toBe(false);
  });

  it('parses groups', () => {
    expect(parseGroups(' a, b  c,,a ')).toEqual(['a', 'b', 'c']);
    expect(parseGroups('')).toEqual([]);
    expect(invalidGroup(['ok', 'Not OK'])).toBe('Not OK');
    expect(invalidGroup(['ok'])).toBeUndefined();
  });

  it('checks passwords', () => {
    expect(passwordProblem('short', 'short')).toContain('at least 12');
    expect(passwordProblem('long enough one', 'long enough two')).toContain('do not match');
    expect(passwordProblem('long enough one', 'long enough one')).toBeNull();
    expect(passwordProblem('x'.repeat(1025), 'x'.repeat(1025))).toContain('at most');
  });

  it('strips the username prefix', () => {
    expect(withoutPrefix('forge:ops', 'forge:')).toBe('ops');
    expect(withoutPrefix('oidc:ops', 'forge:')).toBeNull();
    expect(withoutPrefix('ops', '')).toBe('ops');
    expect(withoutPrefix('', 'forge:')).toBeNull();
  });

  it('checks email loosely', () => {
    expect(plausibleEmail('')).toBe(true);
    expect(plausibleEmail('a@b')).toBe(true);
    expect(plausibleEmail('a b@c')).toBe(false);
  });
});
