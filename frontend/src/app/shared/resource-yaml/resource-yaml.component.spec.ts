import { TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import { type KubeObject, decodeObject, encodeObject } from '../../core/k8s';
import { Kinds } from '../../core/kinds';
import { ResourceYamlComponent, editable, parseDraft, toYaml } from './resource-yaml.component';

const host = (rv = '7'): KubeObject & { spec: unknown; status: unknown } => ({
  apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
  kind: 'PhysicalHost',
  metadata: {
    name: 'cp0',
    namespace: 'lab',
    uid: 'u1',
    resourceVersion: rv,
    labels: { rack: 'a' },
    managedFields: [{ manager: 'x' }],
  } as KubeObject['metadata'],
  spec: { redfishConnection: { address: 'https://10.0.0.1', credentialsSecretRef: 'cp0-bmc' } },
  status: { state: 'Available' },
});

class StubClient {
  allowed = true;
  accessCalls = 0;
  updates: { obj: KubeObject; dryRun: boolean }[] = [];
  failWith: Code | null = null;
  /** Fails only the real (non-dry-run) update. */
  failApplyWith: Code | null = null;
  /** Holds dry runs until released, to test abandoned requests. */
  gate: Promise<void> | null = null;

  async checkAccess() {
    this.accessCalls++;
    return { results: [{ allowed: this.allowed }] };
  }

  async update(req: { object: { json: Uint8Array }; dryRun?: boolean }) {
    const obj = decodeObject<KubeObject>(req.object.json);
    this.updates.push({ obj, dryRun: !!req.dryRun });
    if (this.gate) {
      await this.gate;
    }
    if (this.failWith !== null || (!req.dryRun && this.failApplyWith !== null)) {
      throw new ConnectError('scripted', (this.failWith ?? this.failApplyWith)!);
    }
    // Like the API server: the result carries server-side defaults.
    const result = structuredClone(obj) as KubeObject & { spec: Record<string, unknown> };
    result.spec = { ...result.spec, defaultedByServer: true };
    return {
      result: {
        object: { json: encodeObject(result) },
        operations: [{ op: 'replace', path: '/metadata/labels/rack' }],
        warnings: [],
        dryRun: !!req.dryRun,
      },
    };
  }
}

async function setup(client: StubClient, obj: KubeObject = host()) {
  TestBed.configureTestingModule({
    imports: [ResourceYamlComponent],
    providers: [{ provide: RESOURCE_CLIENT, useValue: client }],
  });
  const f = TestBed.createComponent(ResourceYamlComponent);
  f.componentRef.setInput('kind', Kinds.PhysicalHost);
  f.componentRef.setInput('object', obj);
  f.detectChanges();
  await f.whenStable();
  f.detectChanges();
  const el = f.nativeElement as HTMLElement;
  const button = (label: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  const settle = async () => {
    await f.whenStable();
    f.detectChanges();
  };
  return { f, el, button, settle };
}

describe('ResourceYamlComponent', () => {
  it('shows YAML without status and managedFields', async () => {
    const { el } = await setup(new StubClient());
    const text = el.querySelector('pre')!.textContent!;
    expect(text).toContain('credentialsSecretRef: cp0-bmc');
    expect(text).not.toContain('status:');
    expect(text).not.toContain('managedFields');
  });

  it('offers no editing without update permission', async () => {
    const client = new StubClient();
    client.allowed = false;
    const { el, button } = await setup(client);
    expect(button('Edit')).toBeUndefined();
    expect(el.textContent).toContain('Read only');
  });

  it('offers no editing when a read-only reason is given, even with permission', async () => {
    const client = new StubClient();
    const { f, el, button, settle } = await setup(client);
    expect(button('Edit')).toBeDefined();
    f.componentRef.setInput('readOnlyReason', 'changes go through the template.');
    await settle();
    expect(button('Edit')).toBeUndefined();
    expect(el.textContent).toContain('Read only: changes go through the template.');
  });

  it('warns in the review when the edit makes Beskar7 wipe the host', async () => {
    const { el, button, settle } = await setup(new StubClient());
    button('Edit')!.click();
    await settle();
    const ta = el.querySelector('textarea')!;
    ta.value = ta.value
      .replace('rack: a', 'pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a: ""')
      .replace('spec:', 'spec:\n  cleaning:\n    mode: Metadata');
    ta.dispatchEvent(new Event('input'));
    button('Review changes')!.click();
    await settle();
    expect(el.querySelector('.b7-tone-warning')?.textContent).toContain(
      'What is on its disks is lost',
    );
  });

  it('warns in the review when the edit makes Beskar7 boot the host to inspect it', async () => {
    const { el, button, settle } = await setup(new StubClient());
    button('Edit')!.click();
    await settle();
    const ta = el.querySelector('textarea')!;
    ta.value = ta.value.replace(
      'spec:',
      'spec:\n  inspection:\n    imageURL: http://images/i\n    request: r1',
    );
    ta.dispatchEvent(new Event('input'));
    button('Review changes')!.click();
    await settle();
    expect(el.querySelector('.b7-tone-warning')?.textContent).toContain('into the inspector');
  });

  it('edits through a dry-run review, then applies', async () => {
    const client = new StubClient();
    const { el, button, settle } = await setup(client);
    button('Edit')!.click();
    await settle();
    const ta = el.querySelector('textarea')!;
    ta.value = ta.value.replace('rack: a', 'rack: b');
    ta.dispatchEvent(new Event('input'));
    button('Review changes')!.click();
    await settle();
    expect(client.updates).toHaveLength(1);
    expect(client.updates[0].dryRun).toBe(true);
    expect(client.updates[0].obj.metadata.resourceVersion).toBe('7');
    expect(el.querySelector('.diff')!.textContent).toContain('rack: b');
    expect(el.querySelector('.line.del')!.textContent).toContain('rack: a');

    button('Apply')!.click();
    await settle();
    expect(client.updates).toHaveLength(2);
    expect(client.updates[1].dryRun).toBe(false);
    expect(el.querySelector('[role=status]')!.textContent).toContain('Saved');
    expect(el.querySelector('textarea')).toBeNull();
  });

  it('explains a stale edit and offers to start again', async () => {
    const client = new StubClient();
    const { el, button, settle } = await setup(client);
    button('Edit')!.click();
    await settle();
    client.failWith = Code.Aborted;
    button('Review changes')!.click();
    await settle();
    expect(el.querySelector('[role=alert]')!.textContent).toContain('changed since you started');
    expect(button('Start again')).toBeDefined();
  });

  it('reports YAML errors without calling the gateway', async () => {
    const client = new StubClient();
    const { el, button, settle } = await setup(client);
    button('Edit')!.click();
    await settle();
    const ta = el.querySelector('textarea')!;
    ta.value = 'kind: [unclosed';
    ta.dispatchEvent(new Event('input'));
    button('Review changes')!.click();
    await settle();
    expect(client.updates).toHaveLength(0);
    expect(el.querySelector('[role=alert]')!.textContent).toContain('YAML error');
    expect(ta.getAttribute('aria-invalid')).toBe('true');
  });
});

describe('ResourceYamlComponent edge cases', () => {
  async function editing(client = new StubClient(), obj: KubeObject = host()) {
    const t = await setup(client, obj);
    t.button('Edit')!.click();
    await t.settle();
    const ta = t.el.querySelector('textarea')!;
    const type = (v: string) => {
      ta.value = v;
      ta.dispatchEvent(new Event('input'));
    };
    return { ...t, ta, type, client };
  }

  it('diffs against the server result, not the draft', async () => {
    const { el, button, settle } = await editing();
    button('Review changes')!.click();
    await settle();
    expect(el.querySelector('.line.add')!.textContent).toContain('defaultedByServer: true');
  });

  it('says when there is nothing to apply', async () => {
    const client = new StubClient();
    client.update = async (req) => ({
      result: { object: req.object, operations: [], warnings: [], dryRun: true },
    });
    const { el, button, settle } = await editing(client);
    button('Review changes')!.click();
    await settle();
    expect(el.textContent).toContain('No changes to apply');
    expect(button('Apply')!.disabled).toBe(true);
  });

  it('warns when the live object changes mid-edit', async () => {
    const { f, el, settle } = await editing();
    f.componentRef.setInput('object', host('8'));
    await settle();
    expect(el.textContent).toContain('changed since you started editing');
  });

  it('checks access once per object, not per update', async () => {
    const client = new StubClient();
    const { f, settle } = await setup(client);
    f.componentRef.setInput('object', host('8'));
    f.componentRef.setInput('object', host('9'));
    await settle();
    expect(client.accessCalls).toBe(1);
  });

  it('keeps the review open and explains a failed apply', async () => {
    const client = new StubClient();
    client.failApplyWith = Code.InvalidArgument;
    const { el, button, settle } = await editing(client);
    button('Review changes')!.click();
    await settle();
    button('Apply')!.click();
    await settle();
    expect(el.querySelector('[role=alert]')).not.toBeNull();
    expect(button('Apply')).toBeDefined();
  });

  it('ignores a dry run the user abandoned', async () => {
    const client = new StubClient();
    let release!: () => void;
    client.gate = new Promise((r) => (release = r));
    const { el, button, settle } = await editing(client);
    button('Review changes')!.click();
    await Promise.resolve();
    button('Cancel')!.click();
    release();
    await settle();
    expect(el.querySelector('.diff')).toBeNull();
    expect(button('Edit')).toBeDefined();
  });

  it('refuses to edit objects with a literal "<<" key', async () => {
    const odd = host() as KubeObject & { spec: Record<string, unknown> };
    odd.spec = { ...odd.spec, extra: { '<<': { a: 1 } } };
    const { el, button, settle } = await setup(new StubClient(), odd);
    button('Edit')!.click();
    await settle();
    expect(el.querySelector('textarea')).toBeNull();
    expect(el.querySelector('[role=alert]')!.textContent).toContain('/spec/extra/<<');
  });

  it('refuses to edit numbers the browser cannot represent exactly', async () => {
    const big = host() as KubeObject & { spec: Record<string, unknown> };
    big.spec = { ...big.spec, counter: 2 ** 60 };
    const { el, button, settle } = await setup(new StubClient(), big);
    button('Edit')!.click();
    await settle();
    expect(el.querySelector('textarea')).toBeNull();
    expect(el.querySelector('[role=alert]')!.textContent).toContain('/spec/counter');
  });

  it('marks the editor invalid for YAML errors only', async () => {
    const client = new StubClient();
    client.failWith = Code.PermissionDenied;
    const { ta, button, settle } = await editing(client);
    button('Review changes')!.click();
    await settle();
    expect(ta.getAttribute('aria-invalid')).toBeNull();
  });

  it('focuses the editor when editing starts', async () => {
    const { ta } = await editing();
    expect(document.activeElement).toBe(ta);
  });
});

describe('parseDraft', () => {
  const base = host('9');
  it('pins the resourceVersion of the opened version', () => {
    const text = toYaml(editable(base)).replace('resourceVersion: "9"', 'resourceVersion: "1"');
    expect(parseDraft(text, base).metadata.resourceVersion).toBe('9');
  });
  it('refuses identity changes and non-objects', () => {
    expect(() =>
      parseDraft(toYaml(editable(base)).replace('name: cp0', 'name: cp1'), base),
    ).toThrow(/cannot change/);
    expect(() =>
      parseDraft(toYaml(editable(base)).replace('kind: PhysicalHost', 'kind: Secret'), base),
    ).toThrow(/must stay/);
    expect(() => parseDraft('- a\n- b\n', base)).toThrow(/single object/);
    expect(() =>
      parseDraft(toYaml(editable(base)).replace('namespace: lab', 'namespace: other'), base),
    ).toThrow(/cannot change/);
    expect(() => parseDraft('a: 1\na: 2\n', base)).toThrow(/YAML error/);
  });
});

describe('YAML text', () => {
  it('quotes values YAML 1.1 parsers would misread', () => {
    const text = toYaml({ a: 'on', b: 'yes', c: '2024-01-01' });
    expect(text).toContain('a: "on"');
    expect(text).toContain('b: "yes"');
    expect(text).toContain('c: "2024-01-01"');
  });
  it('refuses values JSON cannot carry', () => {
    const base = host('1');
    const text = toYaml(editable(base));
    expect(() => parseDraft(text + 'extra: !!binary aGVsbG8=\n', base)).toThrow(/plain JSON/);
    expect(() => parseDraft(text + 'extra: .inf\n', base)).toThrow(/plain JSON/);
    expect(() => parseDraft(text + 'extra: !custom x\n', base)).toThrow(/YAML error/);
    expect(() => parseDraft(text + 'extra:\n  <<: x\n', base)).toThrow(/YAML error/);
  });
  it('reads back every string it writes unchanged', () => {
    const base = host('1');
    const tricky = [
      'on',
      'off',
      'yes',
      'no',
      'y',
      'n',
      'true',
      'null',
      '~',
      '0o755',
      '0755',
      '0x1F',
      '1_000',
      '1e3',
      '.inf',
      '-.inf',
      '.nan',
      '2024-01-01',
      '2024-01-01T10:00:00Z',
      '12:30:00',
      '<<',
      '=',
      '!x',
      '&a',
      '*a',
      '#c',
      '- x',
      ': x',
      '"',
      "'",
      ' lead',
      'trail ',
      '',
      '+1',
      '-0',
    ];
    const labels = Object.fromEntries(tricky.map((v, i) => [`k${i}`, v]));
    const obj = { ...base, metadata: { ...base.metadata, labels } };
    const back = parseDraft(toYaml(editable(obj)), obj);
    expect(back.metadata.labels).toEqual(labels);
  });
});
