import cases from '../../../../../../gateway/internal/resources/testdata/sanitize.json';
import { sanitizeText, stripSecrets } from './secrets';

describe('sanitizeText', () => {
  it('does what the gateway does', () => {
    for (const c of cases.changed) {
      expect(sanitizeText(c.in)).toBe(c.want);
    }
    for (const s of cases.unchanged) {
      expect(sanitizeText(s)).toBe(s);
    }
  });

  it('removes passwords as people write them', () => {
    for (const password of cases.passwords) {
      const url = `https://admin:${password}@bmc.example.test/redfish`;
      expect(sanitizeText(url)).toMatch(/bmc\.example\.test\/redfish$/);
      for (const text of [
        url,
        `https://registry:5000/a,${url}`,
        `ops@example.test ${url}`,
        `Get ${JSON.stringify(url)}: timed out`,
        `parse ${JSON.stringify(url)}: invalid port ${JSON.stringify(':' + password)} after host`,
      ]) {
        expect(sanitizeText(text), text).not.toContain('hunter2');
      }
    }
  });
});

describe('stripSecrets', () => {
  it('removes queries and fragments, with a marker for each', () => {
    expect(stripSecrets('get https://u:p@s3.example.test/a.raw?X-Sig=abc#frag: 403')).toBe(
      'get https://[redacted]@s3.example.test/a.raw?[redacted] 403',
    );
    expect(stripSecrets('"https://a.test/x#key" and http://b.test?k=v')).toBe(
      '"https://a.test/x#[redacted]" and http://b.test?[redacted]',
    );
    expect(stripSecrets('is it down? #1')).toBe('is it down? #1');
  });
});
