import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';

import { CREDENTIALS_CLIENT, RESOURCE_CLIENT } from '../../../core/api';
import { CapabilitiesService } from '../../../core/capabilities.service';
import { decodeObject } from '../../../core/k8s';
import { NamespaceService } from '../../../core/namespace.service';
import {
  Capability_State,
  type GetCapabilitiesResponse,
} from '../../../gen/forge/v1alpha1/system_pb';
import { HostRegisterComponent } from './host-register.component';

interface Call {
  op: string;
  dryRun: boolean;
  body: string;
}

class Clients {
  calls: Call[] = [];
  failHostCreate: Code | null = null;
  failSecretCreate: Code | null = null;
  allowed = [true, true];

  resources = {
    checkAccess: async () => ({ results: this.allowed.map((allowed) => ({ allowed })) }),
    create: async (req: { object: { json: Uint8Array }; dryRun?: boolean }) => {
      const body = JSON.stringify(decodeObject(req.object.json));
      this.calls.push({ op: 'createHost', dryRun: !!req.dryRun, body });
      if (!req.dryRun && this.failHostCreate !== null) {
        throw new ConnectError('host refused', this.failHostCreate);
      }
      return { result: { object: req.object, operations: [], warnings: [], dryRun: !!req.dryRun } };
    },
    list: async () => ({ items: [], continue: '', resourceVersion: '1' }),
  };

  credentials = {
    createBMCCredentials: async (req: Record<string, unknown>) => {
      this.calls.push({ op: 'createSecret', dryRun: !!req['dryRun'], body: JSON.stringify(req) });
      if (!req['dryRun'] && this.failSecretCreate !== null) {
        throw new ConnectError('secret refused', this.failSecretCreate);
      }
      return { ref: { name: req['name'], namespace: req['namespace'] }, dryRun: !!req['dryRun'] };
    },
  };
}

async function setup(clients = new Clients()) {
  TestBed.configureTestingModule({
    imports: [HostRegisterComponent],
    providers: [
      provideRouter([{ path: '**', children: [] }]),
      { provide: RESOURCE_CLIENT, useValue: clients.resources },
      { provide: CREDENTIALS_CLIENT, useValue: clients.credentials },
    ],
  });
  const ns = TestBed.inject(NamespaceService);
  ns.known.set(['lab', 'other']);
  ns.selected.set('lab');
  const f = TestBed.createComponent(HostRegisterComponent);
  f.detectChanges();
  await f.whenStable();
  f.detectChanges();
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    await f.whenStable();
    f.detectChanges();
  };
  const field = (label: string) =>
    [...el.querySelectorAll('label.b7-field')]
      .find((l) => {
        const text = l.querySelector('.b7-label')?.textContent?.trim() ?? '';
        return text === label || text.startsWith(label + ' ');
      })!
      .querySelector('input, select') as HTMLInputElement;
  const type = (label: string, value: string) => {
    const i = field(label);
    i.value = value;
    i.dispatchEvent(new Event('input'));
    f.detectChanges();
  };
  const button = (label: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
  return { f, el, settle, type, field, button, clients };
}

async function fillAndReview(t: Awaited<ReturnType<typeof setup>>) {
  t.type('Name', 'cp0');
  t.type('Redfish address', 'https://10.0.0.5');
  t.type('Username', 'root');
  t.type('Password', 'calvin-example');
  t.button('Review').click();
  await t.settle();
}

describe('HostRegisterComponent', () => {
  it('fills the allowed address from the Redfish URL', async () => {
    const t = await setup();
    t.type('Redfish address', 'https://bmc-01.lab.example:8443');
    expect(t.field('Addresses').value).toBe('bmc-01.lab.example');
  });

  it('shows errors only after trying to continue', async () => {
    const t = await setup();
    expect(t.el.querySelector('.err')).toBeNull();
    t.button('Review').click();
    await t.settle();
    expect(t.el.querySelectorAll('.err').length).toBeGreaterThan(0);
    expect(t.el.querySelector('#review-title')).toBeNull();
  });

  it('dry-runs both objects, then writes the Secret and the host', async () => {
    const t = await setup();
    await fillAndReview(t);
    expect(t.el.querySelector('#review-title')).not.toBeNull();
    expect(t.el.textContent).not.toContain('calvin-example');
    t.button('Register host').click();
    await t.settle();
    expect(t.clients.calls.map((c) => `${c.op}:${c.dryRun}`)).toEqual([
      'createHost:true',
      'createSecret:true',
      'createSecret:false',
      'createHost:false',
    ]);
    const secret = JSON.parse(t.clients.calls[2].body);
    expect(secret).toMatchObject({
      namespace: 'lab',
      name: 'cp0-bmc',
      bmcAddresses: ['10.0.0.5'],
      insecureTransport: false,
    });
    const host = t.clients.calls[3].body;
    expect(host).not.toContain('inspection');
    expect(host).toContain('"credentialsSecretRef":"cp0-bmc"');
    expect(host).not.toContain('calvin-example');
    expect(TestBed.inject(Router).url).toBe('/hosts/lab/cp0');
  });

  it('registers a host that Beskar7 inspects by itself', async () => {
    const t = await setup();
    const box = () => t.el.querySelector<HTMLInputElement>('#inspect');
    expect(box()).toBeNull();
    TestBed.inject(CapabilitiesService).capabilities.set({
      capabilities: [
        { id: 'beskar7.inspection-policy', state: Capability_State.AVAILABLE, reason: '' },
      ],
    } as unknown as GetCapabilitiesResponse);
    t.f.detectChanges();
    box()!.click();
    t.f.detectChanges();
    await fillAndReview(t);
    // It needs an inspector.
    expect(t.el.querySelector('#err-inspectorUrl')).not.toBeNull();
    t.type('Inspector image URL', 'http://images.example.com/inspector');
    t.button('Review').click();
    await t.settle();
    expect(t.el.querySelector('.b7-tone-warning')?.textContent).toContain('OnRegistration');
    t.button('Register host').click();
    await t.settle();
    expect(JSON.parse(t.clients.calls[3].body).spec.inspection).toEqual({
      imageURL: 'http://images.example.com/inspector',
      policy: 'OnRegistration',
    });
  });

  it('offers no inspection to a Beskar7 last known as too old, and says when it cannot tell', async () => {
    const t = await setup();
    const caps = TestBed.inject(CapabilitiesService);
    const is = (state: Capability_State) => {
      caps.capabilities.set({
        capabilities: [{ id: 'beskar7.inspection-policy', state, reason: '' }],
      } as unknown as GetCapabilitiesResponse);
      t.f.detectChanges();
    };
    caps.error.set('the gateway is away');
    is(Capability_State.UNAVAILABLE);
    expect(t.el.querySelector('#inspect')).toBeNull();
    is(Capability_State.UNSPECIFIED);
    t.el.querySelector<HTMLInputElement>('#inspect')!.click();
    t.f.detectChanges();
    t.type('Inspector image URL', 'http://images.example.com/inspector');
    await fillAndReview(t);
    expect(t.el.textContent).toContain('Forge cannot tell');
  });

  it('reuses the Secret after the host is refused', async () => {
    const clients = new Clients();
    clients.failHostCreate = Code.InvalidArgument;
    const t = await setup(clients);
    await fillAndReview(t);
    t.button('Register host').click();
    await t.settle();
    expect(t.el.querySelector('[role=alert]')!.textContent).toContain('cp0-bmc');
    clients.failHostCreate = null;
    clients.calls = [];
    t.button('Register host').click();
    await t.settle();
    expect(clients.calls.map((c) => c.op)).toEqual(['createHost', 'createHost']);
  });

  it('warns when the user may not create hosts', async () => {
    const clients = new Clients();
    clients.allowed = [false, true];
    const t = await setup(clients);
    expect(t.el.textContent).toContain('not permitted to create PhysicalHosts');
  });

  it('keeps the password and shows no leftover when the Secret itself is refused', async () => {
    const clients = new Clients();
    clients.failSecretCreate = Code.PermissionDenied;
    const t = await setup(clients);
    await fillAndReview(t);
    t.button('Register host').click();
    await t.settle();
    const alert = t.el.querySelector('[role=alert]')!.textContent!;
    expect(alert).toContain('secret refused');
    expect(alert).not.toContain('was created');
    expect(clients.calls.map((c) => c.op)).toEqual(['createHost', 'createSecret', 'createSecret']);
    t.button('Back').click();
    await t.settle();
    expect(t.field('Password').value).toBe('calvin-example');
  });

  it('ignores a second click while registering', async () => {
    const t = await setup();
    await fillAndReview(t);
    t.button('Register host').click();
    t.button('Register host').click();
    await t.settle();
    expect(t.clients.calls.filter((c) => !c.dryRun).length).toBe(2);
  });

  it('does not require a CA Secret once the address is http://', async () => {
    const t = await setup();
    t.type('Name', 'cp0');
    t.type('Redfish address', 'https://10.0.0.5');
    const ca = [...t.el.querySelectorAll<HTMLInputElement>('input[name=tls]')][1];
    ca.click();
    t.f.detectChanges();
    t.type('Redfish address', 'http://10.0.0.5');
    t.type('Username', 'root');
    t.type('Password', 'calvin-example');
    t.button('Review').click();
    await t.settle();
    expect(t.el.querySelector('#review-title')).not.toBeNull();
    expect(t.el.querySelector('pre')!.textContent).not.toContain('caBundleSecretRef');
  });

  it('links each error message to its field', async () => {
    const t = await setup();
    t.button('Review').click();
    await t.settle();
    const name = t.field('Name');
    expect(name.getAttribute('aria-describedby')).toBe('err-name');
    expect(t.el.querySelector('#err-name')!.textContent).toContain('Lower-case');
  });

  it('warns when the user may not create Secrets', async () => {
    const clients = new Clients();
    clients.allowed = [true, false];
    const t = await setup(clients);
    expect(t.el.textContent).toContain('not permitted to create Secrets');
  });

  it('drops the leftover notice once the Secret choice changes', async () => {
    const clients = new Clients();
    clients.failHostCreate = Code.InvalidArgument;
    const t = await setup(clients);
    await fillAndReview(t);
    t.button('Register host').click();
    await t.settle();
    expect(t.el.textContent).toContain('was created');
    t.button('Back').click();
    await t.settle();
    t.type('Secret name', 'other-bmc');
    t.button('Review').click();
    await t.settle();
    t.button('Register host').click();
    await t.settle();
    expect(t.el.querySelector('[role=alert]')!.textContent).toContain('host refused');
    expect(t.el.textContent).not.toContain('was created');
  });
});
