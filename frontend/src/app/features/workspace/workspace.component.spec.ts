import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import { type KubeObject, decodeObject, encodeObject } from '../../core/k8s';
import { NamespaceService } from '../../core/namespace.service';
import { WORKSPACE_KINDS, hostDoc } from '../../../testing/workspace-fixtures';
import { WorkspaceComponent } from './workspace.component';

const infra = 'infrastructure.cluster.x-k8s.io';

function liveHost(name: string, spec: Record<string, unknown> = {}): KubeObject {
  return {
    apiVersion: `${infra}/v1beta2`,
    kind: 'PhysicalHost',
    metadata: { name, namespace: 'lab', uid: `uid-${name}`, resourceVersion: '10' },
    spec,
    status: { state: 'Available' },
  } as KubeObject;
}

interface Call {
  op: string;
  dryRun: boolean;
  object: KubeObject;
}

/** Answers like the gateway: get by name, dry runs echo the object. */
class FakeResources {
  live = new Map<string, KubeObject>();
  calls: Call[] = [];
  /** Real (non-dry-run) writes to refuse, by object name. */
  refuse = new Map<string, ConnectError>();

  listKinds = async () => ({
    kinds: WORKSPACE_KINDS.map((k) => ({
      kind: { group: k.group, kind: k.kind, version: '' },
      namespaced: k.namespaced,
      servedVersions: k.versions,
      gatewayVerbs: k.verbs,
    })),
  });

  list = async () => ({
    items: [...this.live.values()].map((o) => ({ json: encodeObject(o) })),
    continue: '',
  });

  get = async (req: { ref: { name: string } }) => {
    const o = this.live.get(req.ref.name);
    if (!o) {
      throw new ConnectError('not found', Code.NotFound);
    }
    return { object: { json: encodeObject(o) } };
  };

  create = async (req: { object: { json: Uint8Array }; dryRun?: boolean }) =>
    this.write('create', req);

  update = async (req: { object: { json: Uint8Array }; dryRun?: boolean }) =>
    this.write('update', req);

  private write(op: string, req: { object: { json: Uint8Array }; dryRun?: boolean }) {
    const object = decodeObject<KubeObject>(req.object.json);
    this.calls.push({ op, dryRun: !!req.dryRun, object });
    const refused = this.refuse.get(object.metadata.name);
    if (refused && !req.dryRun) {
      throw refused;
    }
    const live = this.live.get(object.metadata.name);
    const changed =
      op === 'create' || JSON.stringify(live?.['spec']) !== JSON.stringify(object['spec']);
    return {
      result: {
        object: { json: encodeObject({ ...object, status: live?.['status'] }) },
        operations: changed && op === 'update' ? [{ op: 'replace', path: '/spec' }] : [],
        warnings: [],
        dryRun: !!req.dryRun,
      },
    };
  }
}

async function setup(fake = new FakeResources()) {
  TestBed.configureTestingModule({
    imports: [WorkspaceComponent],
    providers: [provideRouter([]), { provide: RESOURCE_CLIENT, useValue: fake }],
  });
  const ns = TestBed.inject(NamespaceService);
  ns.known.set(['lab']);
  ns.selected.set('lab');
  const f = TestBed.createComponent(WorkspaceComponent);
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      f.detectChanges();
      await f.whenStable();
    }
  };
  await settle();
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === name)!;
  const type = async (text: string) => {
    const ta = el.querySelector<HTMLTextAreaElement>('#yaml')!;
    ta.value = text;
    ta.dispatchEvent(new Event('input'));
    await settle();
  };
  const click = async (name: string) => {
    button(name).click();
    await settle();
  };
  return { f, el, fake, settle, button, type, click, text: () => el.textContent ?? '' };
}

describe('WorkspaceComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('reviews each document as a dry run, then applies in order', async () => {
    const fake = new FakeResources();
    fake.live.set('same', liveHost('same', { a: 1 }));
    fake.live.set('edit', liveHost('edit', { a: 1 }));
    const t = await setup(fake);
    await t.type(
      [
        hostDoc('new', 'spec:\n  a: 1\n'),
        hostDoc('same', 'spec:\n  a: 1\n'),
        hostDoc('edit', 'spec:\n  a: 2\n'),
      ].join('---\n'),
    );
    await t.click('Review');
    expect(t.text()).toContain('1 to create, 1 to update, 1 unchanged, 0 refused');
    expect(fake.calls.every((c) => c.dryRun)).toBe(true);
    // The update is based on the live resourceVersion, without status.
    const upd = fake.calls.find((c) => c.op === 'update' && c.object.metadata.name === 'edit')!;
    expect(upd.object.metadata.resourceVersion).toBe('10');
    expect(upd.object['status']).toBeUndefined();
    expect(t.el.querySelectorAll('app-diff-view')).toHaveLength(2);

    fake.calls = [];
    await t.click('Apply in order');
    expect(fake.calls.map((c) => `${c.op}:${c.object.metadata.name}:${c.dryRun}`)).toEqual([
      'create:new:false',
      'update:edit:false',
    ]);
    expect(t.text()).toContain('2 applied');
  });

  it('warns when a document makes Beskar7 wipe a host', async () => {
    const fake = new FakeResources();
    fake.live.set('free', liveHost('free'));
    const t = await setup(fake);
    const cleaning = 'spec:\n  cleaning:\n    mode: Metadata\n';
    const label = '  labels:\n    pool.beskar7.infrastructure.cluster.x-k8s.io/rack-a: ""\n';
    const warnings = async (text: string) => {
      await t.type(text);
      await t.click('Review');
      const found = [...t.el.querySelectorAll('.doc .b7-tone-warning')].map((w) => w.textContent);
      await t.click('Back to the text');
      return found.join(' ');
    };
    expect(await warnings(hostDoc('free', label + cleaning))).toContain('a free host in a pool');
    expect(await warnings(hostDoc('free', cleaning))).toBe('');
    // A new host has no state yet, and is wiped before it is Available.
    expect(await warnings(hostDoc('new', cleaning))).toContain('What is on its disks is lost');
    const inspect = 'spec:\n  inspection:\n    imageURL: http://images/i\n    request: r1\n';
    expect(await warnings(hostDoc('free', inspect))).toContain('into the inspector');
    expect(await warnings(hostDoc('new', inspect))).toContain('into the inspector');
  });

  it('stops at the first failure and says what stays applied', async () => {
    const fake = new FakeResources();
    fake.live.set('b', liveHost('b', { a: 1 }));
    fake.refuse.set('b', new ConnectError('changed', Code.Aborted));
    const t = await setup(fake);
    await t.type([hostDoc('a'), hostDoc('b', 'spec:\n  a: 2\n'), hostDoc('c')].join('---\n'));
    await t.click('Review');
    await t.click('Apply in order');
    const text = t.text();
    expect(text).toContain('Applying stopped at PhysicalHost lab/b');
    expect(text).toContain('1 document was applied before it and stay applied');
    expect(text).toContain('It changed since the review. Review again.');
    expect(text).toContain('not attempted');
    expect(fake.calls.filter((c) => !c.dryRun).map((c) => c.object.metadata.name)).toEqual([
      'a',
      'b',
    ]);
  });

  it('offers no apply while a document is refused', async () => {
    const t = await setup();
    await t.type(`${hostDoc('a')}---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: bmc\n`);
    await t.click('Review');
    expect(t.text()).toContain('1 to create, 0 to update, 0 unchanged, 1 refused');
    expect(t.text()).toContain('Secrets are never written through the workspace');
    expect(t.button('Apply in order').disabled).toBe(true);
  });

  it('refuses a document whose uid names another object', async () => {
    const fake = new FakeResources();
    fake.live.set('a', liveHost('a'));
    const t = await setup(fake);
    await t.type(hostDoc('a', '  uid: uid-old\n'));
    await t.click('Review');
    expect(t.text()).toContain('from another PhysicalHost with the same name');
    expect(fake.calls).toHaveLength(0);
  });

  it('creates templates, keeps unchanged ones, refuses changing them in place', async () => {
    const fake = new FakeResources();
    const tplLive = (name: string) =>
      ({ ...liveHost(name, { disk: 'a' }), kind: 'Beskar7MachineTemplate' }) as KubeObject;
    fake.live.set('same', tplLive('same'));
    fake.live.set('edit', tplLive('edit'));
    const t = await setup(fake);
    const tpl = (name: string, disk: string) =>
      `apiVersion: ${infra}/v1beta2\nkind: Beskar7MachineTemplate\nmetadata:\n  name: ${name}\nspec:\n  disk: ${disk}\n`;
    await t.type([tpl('new', 'a'), tpl('same', 'a'), tpl('edit', 'b')].join('---\n'));
    await t.click('Review');
    expect(t.text()).toContain('1 to create, 0 to update, 1 unchanged, 1 refused');
    expect(t.text()).toContain(
      'exists and this document changes it. Templates are not edited in place',
    );
    expect(t.button('Apply in order').disabled).toBe(true);
  });

  it('loads objects from the cluster without status or server identity', async () => {
    const fake = new FakeResources();
    fake.live.set('a', liveHost('a', { x: 1 }));
    fake.live.set('b', liveHost('b'));
    const t = await setup(fake);
    const sel = t.el.querySelector<HTMLSelectElement>('#load-kind')!;
    const options = [...sel.options].map((o) => o.textContent?.trim());
    expect(options).toContain('PhysicalHost');
    expect(options).not.toContain('Event');
    sel.value = `${infra}/PhysicalHost`;
    sel.dispatchEvent(new Event('change'));
    await t.settle();
    await t.click('Load');
    const text = t.el.querySelector<HTMLTextAreaElement>('#yaml')!.value;
    expect(text.split('---\n')).toHaveLength(2);
    expect(text).toContain('name: a');
    expect(text).not.toContain('uid:');
    expect(text).not.toContain('resourceVersion');
    expect(text).not.toContain('state: Available');
    expect(t.text()).toContain('Loaded 2 PhysicalHost objects from lab');
  });
});
