import { PHYSICALHOSTPOOL_SCHEMA, PHYSICALHOST_SCHEMA } from '../../../testing/schema-fixtures';
import {
  type JsonObject,
  type JsonSchema,
  deleteAt,
  fieldKind,
  isRequired,
  labelFor,
  pathString,
  policyKey,
  schemaAt,
  setAt,
  validate,
} from './schema';

const host = PHYSICALHOST_SCHEMA;
const pool = PHYSICALHOSTPOOL_SCHEMA;

describe('fieldKind', () => {
  it('maps the lab schemas onto form fields', () => {
    const k = (s: JsonSchema, ...path: string[]) => fieldKind(schemaAt(s, ['spec', ...path])!);
    expect(k(host)).toBe('group');
    expect(k(host, 'redfishConnection', 'address')).toBe('string');
    expect(k(host, 'redfishConnection', 'insecureSkipVerify')).toBe('boolean');
    expect(k(host, 'cleaning', 'mode')).toBe('enum');
    expect(k(pool, 'hostNamespaces')).toBe('list');
    expect(k(pool, 'namespaceSelector', 'matchLabels')).toBe('map');
    expect(k(pool, 'namespaceSelector', 'matchExpressions')).toBe('objects');
  });

  it('leaves shapes it cannot edit to YAML', () => {
    expect(fieldKind({ anyOf: [] })).toBe('unsupported');
    expect(fieldKind({ type: 'object', 'x-kubernetes-preserve-unknown-fields': true })).toBe(
      'unsupported',
    );
    expect(fieldKind({ type: 'array', items: { type: 'array' } })).toBe('unsupported');
    expect(fieldKind({ type: 'object', additionalProperties: { type: 'object' } })).toBe(
      'unsupported',
    );
    expect(fieldKind({ 'x-kubernetes-int-or-string': true })).toBe('int-or-string');
  });
});

describe('labels and paths', () => {
  it('turns JSON names into labels', () => {
    expect(labelFor('redfishConnection')).toBe('Redfish connection');
    expect(labelFor('imageURL')).toBe('Image URL');
    expect(labelFor('caBundleSecretRef')).toBe('Ca bundle secret ref');
  });

  it('prints paths and policy keys', () => {
    expect(pathString(['spec', 'a', 0, 'b'])).toBe('spec.a[0].b');
    expect(policyKey(['spec', 'a', 0, 'b'])).toBe('spec.a.b');
    expect(policyKey(['spec', 'a', 0])).toBe('spec.a[]');
  });
});

describe('setAt and deleteAt', () => {
  it('creates groups on the way and never changes the input', () => {
    const before: JsonObject = { spec: {} };
    const after = setAt(before, ['spec', 'cleaning', 'mode'], 'Metadata');
    expect(after).toEqual({ spec: { cleaning: { mode: 'Metadata' } } });
    expect(before).toEqual({ spec: {} });
  });

  it('prunes optional groups a removal leaves empty, but keeps required ones', () => {
    const root: JsonSchema = host;
    const req = (p: (string | number)[]) => isRequired(root, p);
    const d: JsonObject = {
      spec: { cleaning: { mode: 'Metadata' }, redfishConnection: { address: 'x' } },
    };
    expect(deleteAt(d, ['spec', 'cleaning', 'mode'], req)).toEqual({
      spec: { redfishConnection: { address: 'x' } },
    });
    expect(deleteAt(d, ['spec', 'redfishConnection', 'address'], req)).toEqual({
      spec: { cleaning: { mode: 'Metadata' }, redfishConnection: {} },
    });
  });

  it('keeps an emptied spec', () => {
    expect(deleteAt({ spec: { a: { b: 1 } } }, ['spec', 'a', 'b'])).toEqual({ spec: {} });
  });

  it('splices array items', () => {
    expect(deleteAt({ a: ['x', 'y', 'z'] }, ['a', 1])).toEqual({ a: ['x', 'z'] });
  });
});

describe('validate', () => {
  const root: JsonSchema = host;

  it('accepts a valid host', () => {
    const v = {
      spec: {
        redfishConnection: { address: 'https://10.0.0.5', credentialsSecretRef: 'bmc' },
        cleaning: { mode: 'Metadata' },
      },
    };
    expect([...validate(root, v, [])]).toEqual([]);
  });

  it('reports required, pattern, enum and length by path', () => {
    const v = {
      spec: {
        redfishConnection: { address: 'ftp://x' },
        cleaning: { mode: 'Always', request: 'x'.repeat(254) },
      },
    };
    const e = validate(root, v, []);
    expect(e.get('spec.redfishConnection.credentialsSecretRef')).toBe('Required.');
    expect(e.get('spec.redfishConnection.address')).toMatch(/required format/);
    expect(e.get('spec.cleaning.mode')).toBe('Must be one of Disabled, Metadata.');
    expect(e.get('spec.cleaning.request')).toBe('At most 253 characters.');
  });

  it('checks list counts and items', () => {
    const p: JsonSchema = pool;
    const e = validate(p, { spec: { hostNamespaces: [], namespaceSelector: {} } }, []);
    expect(e.get('spec.hostNamespaces')).toBe('At least 1 entry is required.');
    const e2 = validate(p, { spec: { hostNamespaces: ['Bad_NS'], namespaceSelector: {} } }, []);
    expect(e2.get('spec.hostNamespaces[0]')).toMatch(/required format/);
  });

  it('checks numbers and their bounds', () => {
    const s: JsonSchema = {
      type: 'object',
      properties: { n: { type: 'integer', minimum: 1, maximum: 5 }, f: { type: 'number' } },
    };
    expect(validate(s, { n: 0 }, []).get('n')).toBe('Must be at least 1.');
    expect(validate(s, { n: 2.5 }, []).get('n')).toBe('Must be a whole number.');
    expect(validate(s, { n: 3, f: 2.5 }, []).size).toBe(0);
  });
});
