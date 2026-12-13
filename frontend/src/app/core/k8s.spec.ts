import {
  condition,
  decodeObject,
  encodeObject,
  encodeUpdate,
  parseCapacityGiB,
  totalCores,
  totalDiskGB,
  totalMemoryGiB,
} from './k8s';
import { inspectedHost, physicalHost } from '../../testing/fixtures';

describe('parseCapacityGiB', () => {
  it.each([
    ['16GB', 16],
    ['16 GiB', 16],
    ['16384MB', 16],
    ['1TB', 1024],
    ['17179869184', 16],
  ])('parses %s', (input, want) => {
    expect(parseCapacityGiB(input)).toBeCloseTo(want);
  });

  it('rejects unparsable values', () => {
    expect(parseCapacityGiB('lots')).toBeUndefined();
    expect(parseCapacityGiB('16XB')).toBeUndefined();
    expect(parseCapacityGiB(undefined)).toBeUndefined();
  });
});

describe('hardware totals', () => {
  it('sums the inspection report', () => {
    const r = inspectedHost('a', 'Available', 12, ['32GB', '32GB'], [480, 960]).status!
      .inspectionReport;
    expect(totalCores(r)).toBe(12);
    expect(totalMemoryGiB(r)).toBe(64);
    expect(totalDiskGB(r)).toBe(1440);
  });

  it('is undefined without data rather than zero', () => {
    const r = { cpus: [{ id: 'x' }], memory: [{ capacity: 'n/a' }], disks: [] };
    expect(totalCores(r)).toBeUndefined();
    expect(totalMemoryGiB(r)).toBeUndefined();
    expect(totalDiskGB(r)).toBeUndefined();
    expect(totalCores(undefined)).toBeUndefined();
  });
});

describe('object helpers', () => {
  it('round-trips JSON bytes and preserves unknown fields', () => {
    const h = { ...physicalHost('a'), extra: { kept: true } };
    expect(decodeObject(encodeObject(h))).toEqual(h);
  });

  it('finds conditions by type', () => {
    const h = physicalHost('a', { status: { conditions: [{ type: 'Ready', status: 'True' }] } });
    expect(condition(h, 'Ready')?.status).toBe('True');
    expect(condition(h, 'Missing')).toBeUndefined();
  });
});

describe('encodeUpdate', () => {
  const obj = (extra: object) =>
    ({
      apiVersion: 'v1',
      kind: 'X',
      metadata: { name: 'a' },
      spec: { n: 1 },
      ...extra,
    }) as never;

  it('leaves out status, which an update never changes', () => {
    const sent = decodeObject(encodeUpdate(obj({ status: { big: 2 ** 60 } })));
    expect(sent).toEqual({ apiVersion: 'v1', kind: 'X', metadata: { name: 'a' }, spec: { n: 1 } });
  });

  it('refuses an integer the browser may have rounded', () => {
    expect(() => encodeUpdate(obj({ spec: { n: 2 ** 60 } }))).toThrow('/spec/n');
  });
});
