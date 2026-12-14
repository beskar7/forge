import { TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { FakeUserManagementClient } from '../../testing/user-management-client';
import { USER_MANAGEMENT_CLIENT } from './api';
import { UserManagementService } from './user-management.service';

describe('UserManagementService', () => {
  let fake: FakeUserManagementClient;
  let svc: UserManagementService;

  beforeEach(() => {
    fake = new FakeUserManagementClient();
    TestBed.configureTestingModule({
      providers: [{ provide: USER_MANAGEMENT_CLIENT, useValue: fake.asClient() }],
    });
    svc = TestBed.inject(UserManagementService);
  });

  it('shows the entry when one part is usable', async () => {
    fake.status.accounts = { available: false, allowed: false, reason: 'off' };
    await svc.load();
    expect(svc.anyUsable()).toBe(true);
    expect(svc.accounts().reason).toBe('off');
  });

  it('hides the entry when nothing is allowed', async () => {
    fake.status.accounts = { available: true, allowed: false, reason: '' };
    fake.status.access = { available: true, allowed: false, reason: '' };
    await svc.load();
    expect(svc.anyUsable()).toBe(false);
    expect(svc.loaded()).toBe(true);
  });

  it('shares one request between concurrent loads', async () => {
    await Promise.all([svc.load(), svc.load()]);
    expect(fake.of('getUserManagementStatus')).toHaveLength(1);
  });

  it('keeps everything unusable after a failure', async () => {
    await svc.load();
    fake.fail['getUserManagementStatus'] = new ConnectError('nope', Code.Unavailable);
    await svc.load();
    expect(svc.anyUsable()).toBe(false);
    expect(svc.error()).toContain('nope');
  });
});
