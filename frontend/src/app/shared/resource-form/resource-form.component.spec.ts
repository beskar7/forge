import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import { formPolicy } from '../../core/form-policy';
import { type KubeObject, decodeObject, encodeObject } from '../../core/k8s';
import { type KindId, Kinds } from '../../core/kinds';
import { PHYSICALHOSTPOOL_SCHEMA, PHYSICALHOST_SCHEMA } from '../../../testing/schema-fixtures';
import type { JsonSchema } from '../schema-form/schema';
import { ResourceFormComponent } from './resource-form.component';

const infra = 'infrastructure.cluster.x-k8s.io';

function host(spec: Record<string, unknown>, state = 'Available', rv = '5'): KubeObject {
  return {
    apiVersion: `${infra}/v1beta2`,
    kind: 'PhysicalHost',
    metadata: { name: 'wk1', namespace: 'lab', uid: 'u1', resourceVersion: rv },
    spec,
    status: { state },
  } as KubeObject;
}

const hostSpec = () => ({
  redfishConnection: { address: 'https://10.0.0.5', credentialsSecretRef: 'bmc' },
  consumerRef: { kind: 'Beskar7Machine', name: 'm1', namespace: 'lab' },
  inspection: { imageURL: 'http://x/inspector' },
});

class FakeResources {
  allowed = true;
  sent: { dryRun: boolean; object: KubeObject }[] = [];
  refuse: ConnectError | null = null;
  schema: JsonSchema | null = null;

  getSchema = async () => ({
    openapiV3Json: encodeObject((this.schema ?? PHYSICALHOST_SCHEMA) as unknown as KubeObject),
  });
  checkAccess = async () => ({ results: [{ allowed: this.allowed }] });
  update = async (req: { object: { json: Uint8Array }; dryRun?: boolean }) => {
    const object = decodeObject<KubeObject>(req.object.json);
    this.sent.push({ dryRun: !!req.dryRun, object });
    if (this.refuse && !req.dryRun) {
      throw this.refuse;
    }
    const saved = {
      ...object,
      metadata: { ...object.metadata, resourceVersion: req.dryRun ? '5' : '6' },
    };
    return {
      result: {
        object: { json: encodeObject(saved) },
        operations: [{ op: 'replace', path: '/spec' }],
        warnings: [],
      },
    };
  };
}

@Component({
  imports: [ResourceFormComponent],
  template: `<app-resource-form [kind]="kind()" [object]="object()" [policy]="policy()" />`,
})
class HostComponent {
  readonly kind = signal<KindId>(Kinds.PhysicalHost);
  readonly object = signal<KubeObject | undefined>(undefined);
  readonly policy = signal(formPolicy(Kinds.PhysicalHost));
}

async function setup(o: KubeObject, fake = new FakeResources(), kind: KindId = Kinds.PhysicalHost) {
  TestBed.configureTestingModule({
    imports: [HostComponent],
    providers: [{ provide: RESOURCE_CLIENT, useValue: fake }],
  });
  const f = TestBed.createComponent(HostComponent);
  f.componentInstance.kind.set(kind);
  f.componentInstance.policy.set(formPolicy(kind));
  f.componentInstance.object.set(o);
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      f.detectChanges();
      await f.whenStable();
    }
  };
  await settle();
  const field = <T extends HTMLElement = HTMLInputElement>(path: string) =>
    el.querySelector<T>(`[id$="-${path.replace(/[^A-Za-z0-9_-]+/g, '-')}"]`)!;
  const type = async (path: string, value: string, ev = 'input') => {
    const i = field(path);
    (i as HTMLInputElement).value = value;
    i.dispatchEvent(new Event(ev));
    await settle();
  };
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(name))!;
  const click = async (name: string) => {
    button(name).click();
    await settle();
  };
  return { f, el, fake, settle, field, type, button, click, text: () => el.textContent ?? '' };
}

describe('ResourceFormComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('edits spec from the schema, reviews a dry run and applies it', async () => {
    const t = await setup(host(hostSpec()));
    expect(t.field('spec.redfishConnection.address').value).toBe('https://10.0.0.5');
    expect(t.text()).toContain('BMC address');
    expect(t.button('Review changes').disabled).toBe(true);

    await t.type('spec.redfishConnection.address', 'https://10.0.0.6');
    await t.type('spec.cleaning.mode', 'Metadata', 'change');
    await t.click('Review changes');
    const dry = t.fake.sent[0];
    expect(dry.dryRun).toBe(true);
    expect(dry.object.metadata.resourceVersion).toBe('5');
    expect(dry.object['spec']).toEqual({
      ...hostSpec(),
      redfishConnection: { address: 'https://10.0.0.6', credentialsSecretRef: 'bmc' },
      cleaning: { mode: 'Metadata' },
    });
    expect(t.text()).toContain('Result of a server-side dry run');

    await t.click('Apply');
    expect(t.fake.sent.map((s) => s.dryRun)).toEqual([true, false]);
    expect(t.text()).toContain('Saved.');
  });

  it('shows controller-owned fields read-only and keeps hidden ones', async () => {
    const t = await setup(host(hostSpec()));
    expect(t.text()).toContain('Claimed by');
    expect(t.text()).toContain('Set by the Beskar7Machine controller');
    expect(t.el.querySelector('[id$="-spec-consumerRef-name"]')).toBeNull();
    expect(t.el.querySelector('[id*="-spec-inspection"]')).toBeNull();
  });

  it('blocks review while a field is invalid, with the message by the field', async () => {
    const t = await setup(host(hostSpec()));
    await t.type('spec.redfishConnection.address', 'ftp://bmc');
    expect(t.field('spec.redfishConnection.address').getAttribute('aria-invalid')).toBe('true');
    expect(t.text()).toContain('Does not match the required format');
    await t.click('Review changes');
    expect(t.text()).toContain('One field needs attention.');
    expect(t.fake.sent).toHaveLength(0);
  });

  it('sets the inspector consoles in order and checks each one', async () => {
    const t = await setup(host(hostSpec()));
    expect(t.text()).toContain('Kernel consoles');
    await t.click('Add console');
    await t.type('spec.inspector.console[0]', 'tty0');
    await t.click('Add console');
    await t.type('spec.inspector.console[1]', 'ttyS0 115200');
    expect(t.text()).toContain('Does not match the required format');
    await t.type('spec.inspector.console[1]', 'ttyS0,115200n8');
    await t.click('Review changes');
    expect(t.fake.sent[0].object['spec']).toEqual({
      ...hostSpec(),
      inspector: { console: ['tty0', 'ttyS0,115200n8'] },
    });
  });

  it('removes a cleared optional field and the group it leaves empty', async () => {
    const t = await setup(host({ ...hostSpec(), cleaning: { mode: 'Metadata' } }));
    await t.type('spec.cleaning.mode', '', 'change');
    await t.click('Review changes');
    expect(t.fake.sent[0].object['spec']).toEqual(hostSpec());
  });

  it('warns before disabling cleaning on a host held in Error', async () => {
    const t = await setup(host({ ...hostSpec(), cleaning: { mode: 'Metadata' } }, 'Error'));
    await t.type('spec.cleaning.mode', 'Disabled', 'change');
    expect(t.text()).toContain('disabling cleaning now makes it Available without wiping');
  });

  it('is read only without update permission', async () => {
    const fake = new FakeResources();
    fake.allowed = false;
    const t = await setup(host(hostSpec()), fake);
    expect(t.field('spec.redfishConnection.address').disabled).toBe(true);
    expect(t.text()).toContain('not permitted to update');
  });

  it('follows the live object until edited, then reports it stale', async () => {
    const t = await setup(host(hostSpec()));
    const moved = host({ ...hostSpec(), networkDataSecretRef: 'net' }, 'Available', '7');
    t.f.componentInstance.object.set(moved);
    await t.settle();
    expect(t.field('spec.networkDataSecretRef').value).toBe('net');

    await t.type('spec.networkDataSecretRef', 'net2');
    t.f.componentInstance.object.set(host(hostSpec(), 'Available', '8'));
    await t.settle();
    expect(t.field('spec.networkDataSecretRef').value).toBe('net2');
    expect(t.text()).toContain('The object changed since you started editing');
  });

  it('explains a stale apply', async () => {
    const fake = new FakeResources();
    fake.refuse = new ConnectError('conflict', Code.Aborted);
    const t = await setup(host(hostSpec()), fake);
    await t.type('spec.networkDataSecretRef', 'net');
    await t.click('Review changes');
    await t.click('Apply');
    expect(t.text()).toContain('Start again from the current version');
  });

  it('edits lists, maps and lists of objects (pool)', async () => {
    const fake = new FakeResources();
    fake.schema = PHYSICALHOSTPOOL_SCHEMA;
    const pool = {
      apiVersion: `${infra}/v1beta2`,
      kind: 'PhysicalHostPool',
      metadata: { name: 'p', uid: 'u', resourceVersion: '3' },
      spec: { hostNamespaces: ['lab'], namespaceSelector: { matchLabels: { team: 'a' } } },
    } as KubeObject;
    const t = await setup(pool, fake, Kinds.PhysicalHostPool);
    expect(t.text()).toContain('Host namespaces');
    // Entries do not repeat their list's help.
    expect(t.text().match(/belong to this pool/g)).toHaveLength(1);

    await t.click('Add namespace');
    await t.type('spec.hostNamespaces[1]', 'lab2');
    await t.click('Add entry');
    const keys = t.el.querySelectorAll<HTMLInputElement>('[id*="matchLabels"][id$="-key"]');
    keys[1].value = 'env';
    keys[1].dispatchEvent(new Event('change'));
    await t.settle();
    const values = t.el.querySelectorAll<HTMLInputElement>('[id*="matchLabels"][id$="-value"]');
    values[1].value = 'prod';
    values[1].dispatchEvent(new Event('input'));
    await t.settle();
    await t.click('Add rule');
    await t.type('spec.namespaceSelector.matchExpressions[0].key', 'tier');
    await t.type('spec.namespaceSelector.matchExpressions[0].operator', 'Exists');

    await t.click('Review changes');
    expect(fake.sent[0].object['spec']).toEqual({
      hostNamespaces: ['lab', 'lab2'],
      namespaceSelector: {
        matchLabels: { team: 'a', env: 'prod' },
        matchExpressions: [{ key: 'tier', operator: 'Exists' }],
      },
    });
  });

  it('refuses a map key that is already used', async () => {
    const fake = new FakeResources();
    fake.schema = PHYSICALHOSTPOOL_SCHEMA;
    const pool = {
      apiVersion: `${infra}/v1beta2`,
      kind: 'PhysicalHostPool',
      metadata: { name: 'p', uid: 'u', resourceVersion: '3' },
      spec: { hostNamespaces: ['lab'], namespaceSelector: { matchLabels: { a: '1', b: '2' } } },
    } as KubeObject;
    const t = await setup(pool, fake, Kinds.PhysicalHostPool);
    const keys = t.el.querySelectorAll<HTMLInputElement>('[id*="matchLabels"][id$="-key"]');
    keys[1].value = 'a';
    keys[1].dispatchEvent(new Event('change'));
    await t.settle();
    expect(t.text()).toContain('The key a is already used.');
    await t.click('Review changes');
    expect(t.text()).toContain('One field needs attention.');
    expect(fake.sent).toHaveLength(0);

    // Removing the row also removes its error.
    const removes = [...t.el.querySelectorAll('button')].filter((b) =>
      b.textContent?.includes('entry 2'),
    );
    removes[0].click();
    await t.settle();
    expect(t.text()).not.toContain('already used');
    await t.click('Review changes');
    expect(fake.sent[0].object['spec']).toEqual({
      hostNamespaces: ['lab'],
      namespaceSelector: { matchLabels: { a: '1' } },
    });
  });

  it('warns when the pool selector would match every namespace', async () => {
    const fake = new FakeResources();
    fake.schema = PHYSICALHOSTPOOL_SCHEMA;
    const pool = {
      apiVersion: `${infra}/v1beta2`,
      kind: 'PhysicalHostPool',
      metadata: { name: 'p', uid: 'u', resourceVersion: '3' },
      spec: { hostNamespaces: ['lab'], namespaceSelector: { matchLabels: { a: '1' } } },
    } as KubeObject;
    const t = await setup(pool, fake, Kinds.PhysicalHostPool);
    expect(t.text()).not.toContain('Any namespace, including ones created later');
    [...t.el.querySelectorAll('button')].find((b) => b.textContent?.includes('entry 1'))!.click();
    await t.settle();
    expect(t.text()).toContain('Any namespace, including ones created later');
    await t.click('Review changes');
    expect(fake.sent[0].object['spec']).toEqual({ hostNamespaces: ['lab'], namespaceSelector: {} });
  });

  it('locks the form while the dry run is checked, and sends no status', async () => {
    const fake = new FakeResources();
    let release!: () => void;
    const inner = fake.update;
    fake.update = (req) =>
      new Promise((r) => (release = () => r(inner(req)))) as ReturnType<typeof inner>;
    const t = await setup(host(hostSpec()), fake);
    await t.type('spec.networkDataSecretRef', 'net');
    t.button('Review changes').click();
    t.f.detectChanges();
    expect(t.field('spec.networkDataSecretRef').disabled).toBe(true);
    release();
    await t.settle();
    expect(t.text()).toContain('Result of a server-side dry run');
    expect(fake.sent[0].object['status']).toBeUndefined();
  });
});
