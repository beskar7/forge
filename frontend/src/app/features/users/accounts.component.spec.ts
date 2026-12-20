import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { USER_MANAGEMENT_CLIENT } from '../../core/api';
import { SessionService } from '../../core/session.service';
import { FakeUserManagementClient } from '../../../testing/user-management-client';
import { AccountsComponent } from './accounts.component';

describe('AccountsComponent', () => {
  let fixture: ComponentFixture<AccountsComponent>;
  let el: HTMLElement;
  let fake: FakeUserManagementClient;

  async function open(signedInAs = 'forge:admin'): Promise<void> {
    fake = new FakeUserManagementClient();
    TestBed.configureTestingModule({
      imports: [AccountsComponent],
      providers: [{ provide: USER_MANAGEMENT_CLIENT, useValue: fake.asClient() }],
    });
    TestBed.inject(SessionService).user.set({
      username: signedInAs,
      groups: [],
      displayName: signedInAs,
      email: '',
      expiresAt: 0,
    });
    fixture = TestBed.createComponent(AccountsComponent);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
  }

  async function enter(id: string, value: string): Promise<void> {
    const c = el.querySelector<HTMLInputElement>(`#${id}`)!;
    c.value = value;
    c.dispatchEvent(new Event('input'));
    await settle();
  }

  async function press(label: string): Promise<void> {
    const b = [...el.querySelectorAll('button')].find(
      (x) => x.getAttribute('aria-label') === label || x.textContent?.trim() === label,
    );
    if (!b) {
      throw new Error(`no button ${label}`);
    }
    b.click();
    await settle();
  }

  async function submit(): Promise<void> {
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    await settle();
  }

  const rows = () =>
    [...el.querySelectorAll('tbody tr')].map((r) => r.querySelector('td')?.textContent?.trim());

  it('lists the accounts and marks the signed-in one', async () => {
    await open();
    expect(rows()).toEqual(['admin you', 'viewer']);
    expect(el.textContent).toContain('forge/forge-local-accounts');
    expect(el.textContent).toContain('Disabled');
    expect(el.querySelector<HTMLButtonElement>('[aria-label="Delete admin"]')!.disabled).toBe(true);
    expect(el.querySelector<HTMLButtonElement>('[aria-label="Delete viewer"]')!.disabled).toBe(
      false,
    );
  });

  it('adds an account with the version it read and clears the password', async () => {
    await open();
    await press('Add account');
    await enter('acc-username', 'ops');
    await enter('acc-groups', 'operators, viewers operators');
    await enter('acc-password', 'correct horse battery');
    await enter('acc-confirm', 'correct horse battery');
    await submit();
    expect(fake.of('createLocalAccount')).toEqual([
      {
        account: {
          username: 'ops',
          displayName: '',
          email: '',
          groups: ['operators', 'viewers'],
          disabled: false,
        },
        password: 'correct horse battery',
        resourceVersion: '1',
      },
    ]);
    expect(rows()).toContain('ops');
    expect(el.textContent).toContain('Account ops added.');
    expect(el.querySelector('#acc-password')).toBeNull();
  });

  it('refuses a bad form without calling the gateway', async () => {
    await open();
    await press('Add account');
    await enter('acc-username', 'Admin!');
    await enter('acc-password', 'short');
    await enter('acc-confirm', 'short');
    await submit();
    expect(fake.of('createLocalAccount')).toEqual([]);
    expect(el.querySelector('#acc-username')?.getAttribute('aria-invalid')).toBe('true');
    expect(el.textContent).toContain('at least 12 characters');

    await enter('acc-username', 'admin');
    expect(el.textContent).toContain('An account with this name exists.');

    await enter('acc-username', 'new');
    await enter('acc-password', 'long enough password');
    await enter('acc-confirm', 'long enough passwort');
    expect(el.textContent).toContain('The passwords do not match.');
  });

  it('edits an account but cannot disable the signed-in one', async () => {
    await open();
    await press('Edit admin');
    expect(el.querySelector<HTMLInputElement>('#acc-disabled')!.disabled).toBe(true);
    await press('Cancel');
    await press('Edit viewer');
    const box = el.querySelector<HTMLInputElement>('#acc-disabled')!;
    expect(box.checked).toBe(true);
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    await enter('acc-display', 'Read only');
    await submit();
    expect(fake.of('updateLocalAccount')).toEqual([
      {
        account: {
          username: 'viewer',
          displayName: 'Read only',
          email: '',
          groups: ['viewers'],
          disabled: false,
        },
        resourceVersion: '1',
      },
    ]);
    expect(el.textContent).toContain('Enabled');
  });

  it('warns when the signed-in admin removes their own group', async () => {
    await open();
    await press('Edit admin');
    expect(el.querySelector('#acc-own-groups')).toBeNull();
    await enter('acc-groups', 'viewers');
    expect(el.querySelector('#acc-own-groups')?.textContent).toContain('removing admins');
    await enter('acc-groups', 'admins, viewers');
    expect(el.querySelector('#acc-own-groups')).toBeNull();
    await press('Cancel');
    await press('Edit viewer');
    await enter('acc-groups', '');
    expect(el.querySelector('#acc-own-groups')).toBeNull();
  });

  it('resets a password', async () => {
    await open();
    await press('Reset password of viewer');
    await enter('acc-password', 'another long secret');
    await enter('acc-confirm', 'another long secret');
    await submit();
    expect(fake.of('setLocalAccountPassword')).toEqual([
      { username: 'viewer', password: 'another long secret', resourceVersion: '1' },
    ]);
    expect(el.textContent).toContain('Password of viewer changed.');
  });

  it('deletes another account', async () => {
    await open();
    await press('Delete viewer');
    expect(el.textContent).toContain('can no longer sign in');
    await press('Delete viewer');
    expect(fake.of('deleteLocalAccount')).toEqual([{ username: 'viewer', resourceVersion: '1' }]);
    expect(rows()).toEqual(['admin you']);
  });

  it('reloads after a conflict and asks to try again', async () => {
    await open();
    fake.version = 7;
    fake.fail['deleteLocalAccount'] = new ConnectError('changed', Code.Aborted);
    await press('Delete viewer');
    await press('Delete viewer');
    expect(el.textContent).toContain('The accounts changed while you were editing');
    expect(el.querySelector('form')).toBeNull();
    // The next change carries the version read after the conflict.
    await press('Delete viewer');
    await press('Delete viewer');
    expect(fake.of('deleteLocalAccount')).toEqual([
      { username: 'viewer', resourceVersion: '1' },
      { username: 'viewer', resourceVersion: '7' },
    ]);
  });

  it('shows a refusal and keeps the form, without the password', async () => {
    await open();
    fake.fail['setLocalAccountPassword'] = new ConnectError(
      'secrets "x" is forbidden',
      Code.PermissionDenied,
    );
    await press('Reset password of viewer');
    await enter('acc-password', 'another long secret');
    await enter('acc-confirm', 'another long secret');
    await submit();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Not permitted');
    expect(el.querySelector<HTMLInputElement>('#acc-password')!.value).toBe('');
  });

  it('does not mark an account as yours when the session is not a local one', async () => {
    await open('oidc:someone@example.com');
    expect(rows()).toEqual(['admin', 'viewer']);
    expect(el.querySelector<HTMLButtonElement>('[aria-label="Delete admin"]')!.disabled).toBe(
      false,
    );
  });

  it('says why the list cannot be read', async () => {
    fake = new FakeUserManagementClient();
    fake.fail['listLocalAccounts'] = new ConnectError('down', Code.Unavailable);
    TestBed.configureTestingModule({
      imports: [AccountsComponent],
      providers: [{ provide: USER_MANAGEMENT_CLIENT, useValue: fake.asClient() }],
    });
    fixture = TestBed.createComponent(AccountsComponent);
    el = fixture.nativeElement as HTMLElement;
    await settle();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('down');
    expect(el.querySelector<HTMLButtonElement>('#account-add')!.disabled).toBe(true);
  });

  it('does not undo a change made while the form was open, though the list was read again', async () => {
    await open();
    await press('Edit viewer');
    // Another admin disables the account meanwhile.
    fake.accounts = [fake.accounts[0], { ...fake.accounts[1], disabled: true }];
    const before = String(fake.version);
    fake.version = 7;
    await press('Read again');
    await enter('acc-display', 'V');
    await submit();
    // The gateway refuses a version that is no longer current.
    expect(fake.of('updateLocalAccount')).toMatchObject([{ resourceVersion: before }]);
  });
});
