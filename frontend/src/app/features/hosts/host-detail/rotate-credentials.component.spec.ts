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

interface Check {
  name?: string;
  verb: string;
  kind: { kind: string };
}

/** A promise the test resolves by hand. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

class Clients {
  calls: RotateCall[] = [];
  access: Check[] = [];
  allowed = true;
  /** Refuse the dry run (as the gateway does for an unlabelled Secret). */
  fail: Code | null = null;
  /** When set, the dry run waits for this before answering. */
  hold: Promise<void> | null = null;
  /** When set, the access check waits for this before answering. */
  holdAccess: Promise<void> | null = null;

  resources = {
    checkAccess: async (req: { checks: Check[] }) => {
      this.access.push(...req.checks);
      const allowed = this.allowed;
      if (this.holdAccess) {
        await this.holdAccess;
      }
      return { results: req.checks.map(() => ({ allowed })) };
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
      if (req.dryRun && this.hold) {
        await this.hold;
      }
      if (this.fail !== null) {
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
  // Attached, so focus moves can be observed.
  document.body.appendChild(f.nativeElement);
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
  const fill = async (password = 'pw', confirm = password) => {
    button('Rotate credentials').click();
    await settle();
    type('rotate-username', 'admin');
    type('rotate-password', password);
    type('rotate-confirm', confirm);
  };
  return { f, el, clients, settle, type, button, fill };
}

describe('rotationErrors', () => {
  it('requires a username, a password and a matching confirmation', () => {
    expect(rotationErrors({ username: '', password: '', confirm: '' })).toEqual({
      username: 'Enter the BMC username.',
      password: 'Enter the new BMC password.',
    });
    expect(rotationErrors({ username: '  ', password: 'x', confirm: 'x' }).username).toBeDefined();
    expect(rotationErrors({ username: 'root', password: 'x', confirm: 'y' })).toEqual({
      confirm: 'The passwords do not match.',
    });
    // Same rules as registration: whatever Forge wrote can be written again.
    expect(rotationErrors({ username: ' root', password: 'x', confirm: 'x' })).toEqual({});
  });
});

describe('RotateCredentialsComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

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

  it('ignores an access answer for a previous Secret', async () => {
    const clients = new Clients();
    const gate = deferred();
    clients.holdAccess = gate.promise;
    clients.allowed = false; // the answer for cp0-bmc, still pending
    const { f, settle, button } = await setup(clients);
    clients.holdAccess = null;
    clients.allowed = true;
    f.componentRef.setInput('secretName', 'other-bmc');
    await settle();
    gate.resolve();
    await settle();
    expect(button('Rotate credentials').disabled).toBe(false);
  });

  it('moves focus into the form and back', async () => {
    const { el, settle, button } = await setup();
    button('Rotate credentials').click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#rotate-username'));
    button('Cancel').click();
    await settle();
    expect(document.activeElement).toBe(el.querySelector('#rotate-start'));
  });

  it('dry-runs, then rotates, then forgets the password', async () => {
    const { el, clients, settle, button, fill } = await setup();
    await fill('s3cret');
    button('Replace credentials').click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('#rotate-done')).not.toBeNull();
    });
    expect(document.activeElement).toBe(el.querySelector('#rotate-done'));
    expect(clients.calls.map((c) => c.dryRun)).toEqual([true, false]);
    expect(clients.calls[1]).toMatchObject({
      namespace: 'lab',
      name: 'cp0-bmc',
      username: 'admin',
      password: 's3cret',
    });
    // The form closed; reopening it shows nothing of what was typed.
    expect(el.querySelector('input')).toBeNull();
    button('Rotate credentials').click();
    await settle();
    expect(el.querySelector<HTMLInputElement>('#rotate-username')!.value).toBe('');
    expect(el.querySelector<HTMLInputElement>('#rotate-password')!.value).toBe('');
    expect(el.querySelector<HTMLInputElement>('#rotate-confirm')!.value).toBe('');
  });

  it('disables the buttons and ignores a second submit while busy', async () => {
    const clients = new Clients();
    const gate = deferred();
    clients.hold = gate.promise;
    const { settle, button, fill } = await setup(clients);
    await fill();
    button('Replace credentials').click();
    await settle();
    const submit = button('Replacing…');
    expect(submit.disabled).toBe(true);
    expect(button('Cancel').disabled).toBe(true);
    submit.closest('form')!.dispatchEvent(new Event('submit'));
    await settle();
    expect(clients.calls).toHaveLength(1);
    gate.resolve();
    await vi.waitFor(() => expect(clients.calls).toHaveLength(2));
  });

  it('does not call the service while the form is invalid', async () => {
    const { el, clients, settle, button, fill } = await setup();
    await fill('one', 'two');
    button('Replace credentials').click();
    await settle();
    expect(clients.calls).toEqual([]);
    expect(el.querySelector('#rotate-err-confirm')?.textContent).toContain('do not match');
    expect(el.querySelector('#rotate-confirm')!.getAttribute('aria-describedby')).toBe(
      'rotate-err-confirm',
    );
    expect(document.activeElement).toBe(el.querySelector('#rotate-confirm'));
  });

  it('shows a dry-run refusal, writes nothing and keeps the form open', async () => {
    const clients = new Clients();
    clients.fail = Code.FailedPrecondition;
    const { el, settle, button, fill } = await setup(clients);
    await fill();
    button('Replace credentials').click();
    await vi.waitFor(async () => {
      await settle();
      expect(el.querySelector('[role=alert]')?.textContent).toContain('not labelled');
    });
    expect(clients.calls.map((c) => c.dryRun)).toEqual([true]);
    expect(document.activeElement).toBe(el.querySelector('#rotate-error'));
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

  it('abandons a request when the Secret changes mid-flight', async () => {
    const clients = new Clients();
    const gate = deferred();
    clients.hold = gate.promise;
    const { f, el, settle, button, fill } = await setup(clients);
    await fill();
    button('Replace credentials').click();
    await settle();
    f.componentRef.setInput('secretName', 'other-bmc');
    await settle();
    // The new Secret's form is usable at once.
    button('Rotate credentials').click();
    await settle();
    expect(button('Replace credentials').disabled).toBe(false);
    gate.resolve();
    await settle();
    await settle();
    // No write for the old Secret, and nothing reported on the new form.
    expect(clients.calls.map((c) => c.dryRun)).toEqual([true]);
    expect(el.querySelector('#rotate-done')).toBeNull();
    expect(el.querySelector('[role=alert]')).toBeNull();
    expect(el.querySelector('#rotate-username')).not.toBeNull();
  });

  it('does not write once the page has gone', async () => {
    const clients = new Clients();
    const gate = deferred();
    clients.hold = gate.promise;
    const { f, settle, fill } = await setup(clients);
    await fill();
    await settle();
    const component = f.componentInstance as unknown as { submit(): Promise<void> };
    const submitted = component.submit();
    f.destroy();
    gate.resolve();
    // Settles without throwing (no focus on a destroyed view) and never commits.
    await expect(submitted).resolves.toBeUndefined();
    expect(clients.calls.map((c) => c.dryRun)).toEqual([true]);
  });
});
