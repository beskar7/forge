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
  updates: { obj: KubeObject; dryRun: boolean }[] = [];
  failWith: Code | null = null;

  async checkAccess() {
    return { results: [{ allowed: this.allowed }] };
  }

  async update(req: { object: { json: Uint8Array }; dryRun?: boolean }) {
    const obj = decodeObject<KubeObject>(req.object.json);
    this.updates.push({ obj, dryRun: !!req.dryRun });
    if (this.failWith !== null) {
      throw new ConnectError('scripted', this.failWith);
    }
    return {
      result: {
        object: { json: encodeObject(obj) },
        operations: [{ op: 'replace', path: '/metadata/labels/rack' }],
        warnings: [],
        dryRun: !!req.dryRun,
      },
    };
  }
}

async function setup(client: StubClient, obj = host()) {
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
    expect(() => parseDraft('a: 1\na: 2\n', base)).toThrow(/YAML error/);
  });
});
