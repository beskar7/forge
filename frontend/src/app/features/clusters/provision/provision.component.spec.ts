import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';

import { PROVISIONING_CLIENT, RESOURCE_CLIENT } from '../../../core/api';
import { type PhysicalHost, encodeObject } from '../../../core/k8s';
import { NamespaceService } from '../../../core/namespace.service';
import { TEST_SSH_KEY } from '../../../../testing/provision-fixtures';
import { ProvisionComponent } from './provision.component';

const KINDS = ['PhysicalHost', 'Beskar7Cluster', 'Cluster', 'Beskar7Machine', 'Machine', 'Secret'];

function host(name: string, state = 'Available'): PhysicalHost {
  return {
    apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
    kind: 'PhysicalHost',
    metadata: { name, namespace: 'lab', uid: name, resourceVersion: '1' },
    spec: {},
    status: { state },
  };
}

class Clients {
  requests: Record<string, unknown>[] = [];
  /** Outcome per step for the next answers, by dry run. */
  dry: string[] = KINDS.map(() => 'dry-run passed');
  real: string[] = KINDS.map(() => 'done');
  refuse: ConnectError | null = null;
  hosts = [host('node-2'), host('node-1'), host('busy', 'InUse')];

  resources = {
    list: async () => ({
      items: this.hosts.map((h) => ({ json: encodeObject(h) })),
      continue: '',
      resourceVersion: '1',
    }),
  };

  provisioning = {
    provisionNode: async (req: Record<string, unknown>) => {
      this.requests.push(req);
      if (this.refuse) {
        throw this.refuse;
      }
      const outcomes = req['dryRun'] ? this.dry : this.real;
      return {
        dryRun: !!req['dryRun'],
        ok: outcomes.every((o) => o === (req['dryRun'] ? 'dry-run passed' : 'done')),
        cloudConfig: '#cloud-config\nhostname: edge-cp-0\n',
        steps: KINDS.map((kind, i) => ({
          action: i === 0 ? 'label' : 'create',
          kind: { group: '', kind },
          name: i === 0 ? 'node-1' : kind.includes('Cluster') ? 'edge' : 'edge-cp-0',
          outcome: outcomes[i],
          message: outcomes[i] === 'failed' ? 'admission webhook said no' : '',
        })),
      };
    },
  };
}

async function setup(clients = new Clients()) {
  TestBed.configureTestingModule({
    imports: [ProvisionComponent],
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      { provide: RESOURCE_CLIENT, useValue: clients.resources },
      { provide: PROVISIONING_CLIENT, useValue: clients.provisioning },
    ],
  });
  const ns = TestBed.inject(NamespaceService);
  ns.known.set(['lab']);
  ns.selected.set('lab');
  const f = TestBed.createComponent(ProvisionComponent);
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await f.whenStable();
      f.detectChanges();
    }
  };
  await settle();
  const field = (label: string) =>
    [...el.querySelectorAll('label.b7-field')]
      .find((l) => l.querySelector('.b7-label')?.textContent?.trim() === label)!
      .querySelector('input, select, textarea') as HTMLInputElement;
  const type = (label: string, value: string, event = 'input') => {
    const i = field(label);
    i.value = value;
    i.dispatchEvent(new Event(event));
    f.detectChanges();
  };
  const button = (label: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
  const fill = () => {
    type('Host', 'node-1', 'change');
    type('Node IP', '192.168.10.21');
    type('Cluster name', 'edge');
    type('Kubernetes version', 'v1.31.0');
    type('Inspection image URL', 'https://boot.example.invalid/inspector');
    type('Target image URL', 'http://images.example.invalid/k.raw');
    type('Digest', 'sha256:' + 'a'.repeat(64));
    type('SSH public keys', TEST_SSH_KEY);
  };
  const steps = () =>
    [...el.querySelectorAll('ol.plan li')].map((li) =>
      li.querySelector('app-status-plate')!.textContent!.trim(),
    );
  return { f, el, settle, type, field, button, fill, steps, clients };
}

describe('ProvisionComponent', () => {
  it('offers only hosts that can be pinned', async () => {
    const t = await setup();
    const options = [...t.field('Host').querySelectorAll('option')].map((o) =>
      o.textContent!.trim(),
    );
    expect(options).toEqual(['Choose…', 'node-1', 'node-2']);
  });

  it('names each field by its label alone, with hints as descriptions', async () => {
    const t = await setup();
    const controls = [
      ...t.el.querySelectorAll('form input:not([type]), form select, form textarea'),
    ];
    expect(controls.length).toBeGreaterThan(12);
    for (const c of controls) {
      const name = c.getAttribute('aria-labelledby');
      const label = name ? t.el.querySelector('#' + name) : null;
      expect(label?.classList.contains('b7-label'), c.id).toBe(true);
    }
    const ip = t.field('Node IP');
    expect(ip.getAttribute('aria-describedby')).toContain('hint-nodeIp');
  });

  it('flags invalid fields without calling the gateway', async () => {
    const t = await setup();
    t.button('Review').click();
    await t.settle();
    expect(t.clients.requests).toHaveLength(0);
    expect(t.el.querySelectorAll('[aria-invalid=true]').length).toBeGreaterThan(3);
    expect(t.el.textContent).toContain('At least one public key. The node gets no password.');
  });

  it('reviews with a dry run, then creates and opens the machine', async () => {
    const t = await setup();
    t.fill();
    // The machine is named after the cluster until edited.
    expect(t.field('Machine name').value).toBe('edge-cp-0');
    t.button('Review').click();
    await t.settle();
    expect(t.clients.requests).toHaveLength(1);
    expect(t.clients.requests[0]).toMatchObject({
      dryRun: true,
      namespace: 'lab',
      hostName: 'node-1',
      machineName: 'edge-cp-0',
      sshAuthorizedKeys: [TEST_SSH_KEY],
    });
    expect(t.steps()).toEqual(KINDS.map(() => 'dry-run passed'));
    expect(t.el.querySelector('pre.code')?.textContent).toContain('#cloud-config');

    const nav = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    t.button('Create').click();
    await t.settle();
    expect(t.clients.requests[1]).toMatchObject({ dryRun: false });
    expect(nav).toHaveBeenCalledWith(['/machines', 'lab', 'edge-cp-0']);
  });

  it('offers no create when the dry run is refused', async () => {
    const c = new Clients();
    c.dry = ['dry-run passed', 'failed', 'planned', 'planned', 'planned', 'planned'];
    const t = await setup(c);
    t.fill();
    t.button('Review').click();
    await t.settle();
    expect(t.el.textContent).toContain('Nothing was created');
    expect(t.el.textContent).toContain('admission webhook said no');
    expect(t.button('Create')).toBeUndefined();
  });

  it('shows what was undone when a real write fails', async () => {
    const c = new Clients();
    c.real = ['undone', 'undone', 'undone', 'undone', 'undone', 'failed'];
    const t = await setup(c);
    t.fill();
    t.button('Review').click();
    await t.settle();
    t.button('Create').click();
    await t.settle();
    expect(t.el.querySelector('#review-title')?.textContent).toContain('Provisioning failed');
    expect(t.steps()).toEqual(c.real);
    expect(t.button('Create')).toBeUndefined();
  });

  it('does not claim nothing was created when a real run is cut off', async () => {
    const c = new Clients();
    const t = await setup(c);
    t.fill();
    t.button('Review').click();
    await t.settle();
    c.refuse = new ConnectError('upstream connect error', Code.Unavailable);
    t.button('Create').click();
    await t.settle();
    const alert = t.el.querySelector('[role=alert]')?.textContent ?? '';
    expect(alert).not.toContain('Nothing was created');
    expect(alert).toContain('may have gone ahead');
    expect(alert).toContain('lab/edge-cp-0');

    // A refusal before any write still says so.
    c.refuse = new ConnectError('host node-1 is already pinned', Code.FailedPrecondition);
    t.button('Create').click();
    await t.settle();
    expect(t.el.querySelector('[role=alert]')?.textContent).toContain('Nothing was created');
  });

  it('says nothing was created when the gateway refuses the request', async () => {
    const c = new Clients();
    c.refuse = new ConnectError('host node-1 is already claimed', Code.FailedPrecondition);
    const t = await setup(c);
    t.fill();
    t.button('Review').click();
    await t.settle();
    expect(t.el.querySelector('[role=alert]')?.textContent).toMatch(
      /already claimed.*Nothing was created/,
    );
  });
});
