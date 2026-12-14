import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { USER_MANAGEMENT_CLIENT } from '../../core/api';
import { UserManagementService } from '../../core/user-management.service';
import { FakeUserManagementClient } from '../../../testing/user-management-client';
import { UsersComponent } from './users.component';

describe('UsersComponent', () => {
  let fixture: ComponentFixture<UsersComponent>;
  let el: HTMLElement;
  let fake: FakeUserManagementClient;

  async function open(setup: (f: FakeUserManagementClient) => void = () => undefined) {
    fake = new FakeUserManagementClient();
    setup(fake);
    TestBed.configureTestingModule({
      imports: [UsersComponent],
      providers: [{ provide: USER_MANAGEMENT_CLIENT, useValue: fake.asClient() }],
    });
    await TestBed.inject(UserManagementService).load();
    fixture = TestBed.createComponent(UsersComponent);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
    }
  }

  const selected = () =>
    el.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();

  it('opens on local accounts and switches tabs with the keyboard', async () => {
    await open();
    expect(selected()).toBe('Local accounts');
    expect(el.querySelector('app-accounts')).not.toBeNull();
    el.querySelector('[role="tablist"]')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
    );
    await settle();
    expect(selected()).toBe('Access');
    expect(el.querySelector('app-access')).not.toBeNull();
  });

  it('opens on access when accounts are not usable, and says why', async () => {
    await open((f) => {
      f.status.accounts = { available: false, allowed: false, reason: 'No account Secret is set.' };
    });
    expect(selected()).toBe('Access');
    (el.querySelector('#tab-accounts') as HTMLButtonElement).click();
    await settle();
    expect(el.querySelector('app-accounts')).toBeNull();
    expect(fake.of('listLocalAccounts')).toEqual([]);
    expect(el.textContent).toContain('Not set up');
    expect(el.textContent).toContain('No account Secret is set.');
  });

  it('says what is missing when RBAC does not allow a part', async () => {
    await open((f) => {
      f.status.access = { available: true, allowed: false, reason: '' };
    });
    (el.querySelector('#tab-access') as HTMLButtonElement).click();
    await settle();
    expect(el.textContent).toContain('Not permitted');
    expect(el.textContent).toContain('access role of the Forge chart');
    expect(fake.of('listAccess')).toEqual([]);
  });

  it('shows a status failure', async () => {
    await open((f) => {
      f.fail['getUserManagementStatus'] = new ConnectError('gateway down', Code.Unavailable);
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('gateway down');
    expect(el.querySelector('app-accounts')).toBeNull();
  });
});
