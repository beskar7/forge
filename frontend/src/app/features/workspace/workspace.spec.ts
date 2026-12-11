import type { KubeObject } from '../../core/k8s';
import { WORKSPACE_KINDS, hostDoc } from '../../../testing/workspace-fixtures';
import { desiredUpdate, entryName, groupOf, resolveDocuments } from './workspace';

const infra = 'infrastructure.cluster.x-k8s.io';
const KINDS = WORKSPACE_KINDS;
const host = hostDoc;

describe('resolveDocuments', () => {
  it('fills the namespace, drops status and keeps document positions', () => {
    const [a, b] = resolveDocuments(
      `${host('a', 'status:\n  state: Available\n')}---\n${host('b', '  namespace: other\n')}`,
      KINDS,
      'lab',
    );
    expect(a.error).toBeUndefined();
    expect(a.object?.metadata.namespace).toBe('lab');
    expect((a.object as { status?: unknown }).status).toBeUndefined();
    expect(b.object?.metadata.namespace).toBe('other');
    expect([a.index, a.line, b.index, b.line]).toEqual([1, 1, 2, 8]);
  });

  it('refuses what the gateway would not take, each with a reason', () => {
    const text = [
      'apiVersion: v1\nkind: Secret\nmetadata:\n  name: bmc\n',
      'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n',
      `apiVersion: ${infra}/v1alpha1\nkind: PhysicalHost\nmetadata:\n  name: old\n`,
      'apiVersion: cluster.x-k8s.io/v1beta2\nkind: Machine\nmetadata:\n  name: m\n',
      `apiVersion: ${infra}/v1beta2\nkind: PhysicalHostPool\nmetadata:\n  name: p\n  namespace: lab\n`,
      `apiVersion: ${infra}/v1beta2\nkind: PhysicalHost\nmetadata:\n  generateName: h-\n`,
      '- a\n- b\n',
      host('a'),
      host('a'),
    ].join('---\n');
    const errors = resolveDocuments(text, KINDS, 'lab').map((e) => e.error ?? '');
    expect(errors[0]).toContain('Secrets are never written through the workspace');
    expect(entryName(resolveDocuments(text, KINDS, 'lab')[0])).toBe('Secret bmc');
    expect(errors[1]).toContain('not a kind Forge manages');
    expect(errors[2]).toContain('not served');
    expect(errors[3]).toContain('read-only');
    expect(errors[4]).toContain('cluster-scoped');
    expect(errors[5]).toContain('metadata.name is required');
    expect(errors[6]).toContain('single object');
    expect(errors[7]).toBe('');
    expect(errors[8]).toContain('PhysicalHost lab/a is already document 8');
  });

  it('needs a namespace for namespaced kinds', () => {
    const [e] = resolveDocuments(host('a'), KINDS, '');
    expect(e.error).toContain('needs a namespace');
  });
});

describe('desiredUpdate', () => {
  const live = {
    apiVersion: `${infra}/v1beta2`,
    kind: 'PhysicalHost',
    metadata: { name: 'a', namespace: 'lab', uid: 'u1', resourceVersion: '42' },
  } as KubeObject;

  it('bases the update on the live resourceVersion', () => {
    const doc = {
      ...live,
      metadata: { name: 'a', namespace: 'lab', resourceVersion: '7' },
    } as KubeObject;
    expect(desiredUpdate(doc, live).metadata.resourceVersion).toBe('42');
  });

  it('refuses a document from another object with the same name', () => {
    const doc = { ...live, metadata: { ...live.metadata, uid: 'u0' } } as KubeObject;
    expect(() => desiredUpdate(doc, live)).toThrow(/another PhysicalHost with the same name/);
  });
});

describe('groupOf', () => {
  it('splits apiVersion', () => {
    expect(groupOf('v1')).toEqual({ group: '', version: 'v1' });
    expect(groupOf(`${infra}/v1beta2`)).toEqual({ group: infra, version: 'v1beta2' });
  });
});
