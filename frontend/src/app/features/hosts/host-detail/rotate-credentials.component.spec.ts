import { TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { CREDENTIALS_CLIENT, RESOURCE_CLIENT } from '../../../core/api';
import { RotateCredentialsComponent, rotationErrors } from './rotate-credentials.component';

interface RotateCall {
  namespace: string;
  name: string;
  username: string;
  password: string;
  dryRun: boolean;
}

class Clients {
  calls: RotateCall[] = [];
  access: { name?: string; verb: string; kind: { kind: string } }[] = [];
  allowed = true;
  fail: Code | null = null;

  resources = {
    checkAccess: async (req: {
      checks: { name?: string; verb: string; kind: { kind: string } }[];
    }) => {
      this.access.push(...req.checks);
      return { results: req.checks.map(() => ({ allowed: this.allowed })) };
    },
  };

  credentials = {
    rotateBMCCredentials: async (req: {
      namespace: string;
      name: string;
      credentials: { username: string; password: string };
      dryRun?: boolean;
    }) => {
      this.calls.push({
        namespace: req.namespace,
        name: req.name,
        username: req.credentials.username,
        password: req.credentials.password,
        dryRun: !!req.dryRun,
      });
      if (this.fail !== null && !req.dryRun) {
        throw new ConnectError('secret lab/cp0-bmc is not labelled', this.fail);
      }
      return { ref: { namespace: req.namespace, name: req.name }, dryRun: !!req.dryRun };
    },
  };
}

async function setup(clients = new Clients()) {
  TestBed.configureTestingModule({
    imports: [RotateCredentialsComponent],
    providers: [
      { provide: RESOURCE_CLIENT, useValue: clients.resources },
      { provide: CREDENTIALS_CLIENT, useValue: clients.credentials },
    ],
  });
  const f = TestBed.createComponent(RotateCredentialsComponent);
  f.componentRef.setInput('namespace', 'lab');
  f.componentRef.setInput('secretName', 'cp0-bmc');
  const el = f.nativeElement as HTMLElement;
  const settle = async () => {
    f.detectChanges();
    await f.whenStable();
    f.detectChanges();
  };
  await settle();
  const type = (id: string, value: string) => {
    const i = el.querySelector<HTMLInputElement>(`#${id}`)!;
    i.value = value;
    i.dispatchEvent(new Event('input'));
  };
  const button = (text: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
  return { f, el, clients, settle, type, button };
}

describe('rotationErrors', () => {
  it('requires a trimmed username, a password and a matching confirmation', () => {
    expect(rotationErrors({ username: '', password: '', confirm: '' })).toEqual({
      username: 'Enter the BMC username.',
      password: 'Enter the new BMC password.',
    });
    expect(rotationErrors({ username: ' root', password: 'x', confirm: 'x' }).username).toContain(
      'spaces',
    );
    expect(rotationErrors({ username: 'root', password: 'x', confirm: 'y' })).toEqual({
      confirm: 'The passwords do not match.',
    });
    expect(rotationErrors({ username: 'root', password: 'x', confirm: 'x' })).toEqual({});
  });
});

describe('RotateCredentialsComponent', () => {
  it('asks only whether the user may patch the named Secret', async () => {
    const { clients } = await setup();
    expect(clients.access).toEqual([
      { kind: { group: '', kind: 'Secret' }, namespace: 'lab', name: 'cp0-bmc', verb: 'patch' },
    ]);
  });

  it('disables the action when patch is denied', async () => {
    const clients = new Clients();
    clients.allowed = false;
    const { el, button } = await setup(clients);
    expect(button('Rotate credentials').disabled).toBe(true);
    expect(el.textContent).toContain('not permitted');
  });

  it('dry-runs, then rotates, then forgets the password', async () => {
    const { el, clients, settle, type, button } = await setup();
    button('Rotate credentials').click();
    await settle();
    type('rotate-username', 'admin');
    type('rotate-password', 's3cret');
    type('rotate-confirm', 's3cret');
    button('Replace credentials').click();
    await settle();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#rotate-done')).not.toBeNull();
    });
    expect(clients.calls.map((c) => c.dryRun)).toEqual([true, false]);
    expect(clients.calls[1]).toMatchObject({
      namespace: 'lab',
      name: 'cp0-bmc',
      username: 'admin',
      password: 's3cret',
    });
    // The form closed and nothing typed remains in the page.
    expect(el.querySelector('input')).toBeNull();
    expect(el.innerHTML).not.toContain('s3cret');
    button('Rotate credentials').click();
    await settle();
    expect(el.querySelector<HTMLInputElement>('#rotate-password')!.value).toBe('');
  });

  it('does not call the service while the form is invalid', async () => {
    const { el, clients, settle, type, button } = await setup();
    button('Rotate credentials').click();
    await settle();
    type('rotate-username', 'admin');
    type('rotate-password', 'one');
    type('rotate-confirm', 'two');
    button('Replace credentials').click();
    await settle();
    expect(clients.calls).toEqual([]);
    expect(el.querySelector('#rotate-err-confirm')?.textContent).toContain('do not match');
    expect(el.querySelector('#rotate-confirm')!.getAttribute('aria-describedby')).toBe(
      'rotate-err-confirm',
    );
  });

  it('shows the refusal and keeps the form open', async () => {
    const clients = new Clients();
    clients.fail = Code.FailedPrecondition;
    const { el, settle, type, button } = await setup(clients);
    button('Rotate credentials').click();
    await settle();
    type('rotate-username', 'admin');
    type('rotate-password', 'pw');
    type('rotate-confirm', 'pw');
    button('Replace credentials').click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('[role=alert]')?.textContent).toContain('not labelled');
    });
    expect(el.querySelector('#rotate-done')).toBeNull();
    expect(el.querySelector('#rotate-username')).not.toBeNull();
  });

  it('clears the form when the Secret changes', async () => {
    const { f, el, settle, type, button } = await setup();
    button('Rotate credentials').click();
    await settle();
    type('rotate-password', 'pw');
    f.componentRef.setInput('secretName', 'other-bmc');
    await settle();
    expect(el.querySelector('input')).toBeNull();
    button('Rotate credentials').click();
    await settle();
    expect(el.querySelector<HTMLInputElement>('#rotate-password')!.value).toBe('');
  });
});
