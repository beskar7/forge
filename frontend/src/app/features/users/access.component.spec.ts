import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { USER_MANAGEMENT_CLIENT } from '../../core/api';
import { SessionService } from '../../core/session.service';
import { AccessSubject_Kind } from '../../gen/forge/v1alpha1/users_pb';
import {
  FakeUserManagementClient,
  grant,
  profile,
  standardProfiles,
} from '../../../testing/user-management-client';
import { AccessComponent, managedByLabel } from './access.component';

describe('AccessComponent', () => {
  let fixture: ComponentFixture<AccessComponent>;
  let el: HTMLElement;
  let fake: FakeUserManagementClient;

  async function open(setup: (f: FakeUserManagementClient) => void = () => undefined) {
    fake = new FakeUserManagementClient();
    setup(fake);
    TestBed.configureTestingModule({
      imports: [AccessComponent],
      providers: [{ provide: USER_MANAGEMENT_CLIENT, useValue: fake.asClient() }],
    });
    fixture = TestBed.createComponent(AccessComponent);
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
    const c = el.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)!;
    c.value = value;
    c.dispatchEvent(new Event(c.tagName === 'SELECT' ? 'change' : 'input'));
    await settle();
  }

  async function chooseUser(): Promise<void> {
    const r = el.querySelector<HTMLInputElement>(
      `input[type=radio][value="${AccessSubject_Kind.USER}"]`,
    )!;
    r.checked = true;
    r.dispatchEvent(new Event('change'));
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

  const cells = () =>
    [...el.querySelectorAll('tbody tr')].map((r) =>
      [...r.querySelectorAll('td')].map((c) => c.textContent?.replace(/\s+/g, ' ').trim()),
    );

  const helmViewers = () =>
    grant({
      profile: 'viewer',
      subject: { kind: AccessSubject_Kind.GROUP, name: 'viewers', kubernetesName: 'forge:viewers' },
      managedBy: 'helm',
      bindings: [{ name: 'forge-viewer' }],
    });

  it('lists grants; only Forge-made ones can be revoked', async () => {
    await open((f) => {
      f.grants = [
        helmViewers(),
        grant({
          id: 'g1',
          profile: 'configuration',
          subject: { kind: AccessSubject_Kind.USER, name: 'ops', kubernetesName: 'forge:ops' },
          managedBy: 'forge',
        }),
      ];
    });
    expect(cells()).toEqual([
      [
        'viewer',
        'Group forge:viewers',
        'All namespaces',
        'Helm chart',
        'Change with a Helm upgrade',
      ],
      ['configuration', 'User forge:ops', 'beskar7-system', 'Forge', 'Revoke'],
    ]);
  });

  it('shows bindings in scopes Forge does not grant', async () => {
    await open((f) => {
      f.grants = [
        grant({
          profile: 'components',
          subject: {
            kind: AccessSubject_Kind.SERVICE_ACCOUNT,
            name: 'system:serviceaccount:x:y',
            kubernetesName: 'system:serviceaccount:x:y',
          },
          managedBy: 'other',
          outsideProfile: true,
          bindings: [{ name: 'by-hand' }],
        }),
      ];
    });
    const row = cells()[0].join(' | ');
    expect(row).toContain('All namespaces');
    expect(row).toContain('ServiceAccount');
    expect(row).toContain('remove with kubectl');
  });

  it('shows where a grant is bound, also outside the namespaces of today', async () => {
    await open((f) => {
      f.grants = [
        grant({
          id: 'g1',
          profile: 'configuration',
          managedBy: 'forge',
          bindings: [
            { name: 'x', namespace: 'old-system' },
            { name: 'x', namespace: 'beskar7-system' },
          ],
        }),
      ];
    });
    expect(cells()[0]).toContain('beskar7-system, old-system');
  });

  it('does not offer a profile only the chart gives, and says so', async () => {
    await open((f) => {
      f.profiles = [...standardProfiles(), profile({ name: 'logs', chartOnly: true })];
      f.grants = [
        grant({ profile: 'logs', managedBy: 'helm', bindings: [{ name: 'forge-logs' }] }),
      ];
    });
    expect(el.textContent).toContain('The profile logs is not granted here');
    expect(cells()[0][0]).toBe('logs');
    await press('Grant access');
    const options = [...el.querySelectorAll('#grant-profile option')].map((o) => o.textContent);
    expect(options).toContain('viewer');
    expect(options).not.toContain('logs');
  });

  it('previews a grant with a dry run, then makes it', async () => {
    await open();
    await press('Grant access');
    await enter('grant-profile', 'viewer');
    expect(el.textContent).toContain('Read Beskar7 objects.');
    await chooseUser();
    await enter('grant-name', 'ops');
    expect(el.textContent).toContain('Kubernetes sees it as forge:ops');
    await enter('grant-namespace', 'lab');
    await press('Review');
    expect(fake.of('grantAccess')).toEqual([
      {
        profile: 'viewer',
        subject: { kind: AccessSubject_Kind.USER, name: 'ops' },
        namespace: 'lab',
        dryRun: true,
      },
    ]);
    expect(el.querySelector('#grant-preview')?.textContent).toContain(
      'RoleBinding lab/forge-viewer-ops',
    );
    await press('Grant');
    expect(fake.of('grantAccess')).toHaveLength(2);
    expect((fake.of('grantAccess')[1] as { dryRun: boolean }).dryRun).toBe(false);
    expect(cells()).toEqual([['viewer', 'User forge:ops', 'lab', 'Forge', 'Revoke']]);
    expect(el.textContent).toContain('Granted viewer to forge:ops.');
  });

  it('drops the preview when the form changes', async () => {
    await open();
    await press('Grant access');
    await enter('grant-profile', 'metrics');
    await enter('grant-name', 'ops');
    await press('Review');
    expect(el.querySelector('#grant-preview')).not.toBeNull();
    await enter('grant-name', 'ops2');
    expect(el.querySelector('#grant-preview')).toBeNull();
    expect(el.querySelector('button[type=submit]')?.textContent?.trim()).toBe('Review');
  });

  it('offers no namespace for profiles that cannot have one', async () => {
    await open();
    await press('Grant access');
    await enter('grant-profile', 'configuration');
    expect(el.querySelector('#grant-namespace')).toBeNull();
    expect(el.textContent).toContain('Applies in beskar7-system.');
    await enter('grant-profile', 'metrics');
    expect(el.textContent).toContain('Applies in all namespaces.');
  });

  it('checks the form before asking the gateway', async () => {
    await open();
    await press('Grant access');
    await press('Review');
    expect(fake.of('grantAccess')).toEqual([]);
    expect(el.textContent).toContain('Choose a profile.');
    expect(el.textContent).toContain('Enter a group.');
    await enter('grant-name', 'forge:admins');
    expect(el.textContent).toContain('without the prefix forge:');
    await enter('grant-profile', 'viewer');
    await enter('grant-name', 'admins');
    await enter('grant-namespace', 'Bad_NS');
    expect(el.textContent).toContain('Not a namespace name.');
  });

  it('revokes a grant after confirmation', async () => {
    await open((f) => {
      f.grants = [
        grant({
          id: 'g1',
          profile: 'viewer',
          subject: { kind: AccessSubject_Kind.GROUP, name: 'ops', kubernetesName: 'forge:ops' },
          namespace: 'lab',
          managedBy: 'forge',
          bindings: [{ namespace: 'lab', name: 'b' }],
        }),
      ];
    });
    await press('Revoke viewer from forge:ops');
    expect(el.textContent).toContain('forge:ops loses viewer in lab');
    await press('Revoke');
    expect(fake.of('revokeAccess')).toEqual([{ id: 'g1', dryRun: false }]);
    expect(el.textContent).toContain('No one has a Forge profile yet.');
  });

  it('warns when a revoke applies to the signed-in user', async () => {
    const mine = (id: string, kind: AccessSubject_Kind, k8s: string) =>
      grant({
        id,
        profile: 'access',
        subject: { kind, name: k8s.replace('forge:', ''), kubernetesName: k8s },
        managedBy: 'forge',
        bindings: [{ name: id }],
      });
    await open((f) => {
      f.grants = [
        mine('g1', AccessSubject_Kind.GROUP, 'forge:admins'),
        mine('g2', AccessSubject_Kind.USER, 'forge:admin'),
        mine('g3', AccessSubject_Kind.GROUP, 'forge:others'),
      ];
    });
    TestBed.inject(SessionService).user.set({
      username: 'forge:admin',
      groups: ['forge:admins'],
      displayName: 'Admin',
      email: '',
      expiresAt: 0,
    });
    await settle();
    for (const [subject, warned] of [
      ['forge:admins', true],
      ['forge:admin', true],
      ['forge:others', false],
    ] as const) {
      await press(`Revoke access from ${subject}`);
      expect(!!el.querySelector('#revoke-self')).toBe(warned);
      await press('Cancel');
    }
  });

  it('shows a refused grant', async () => {
    await open();
    fake.fail['grantAccess'] = new ConnectError('cannot bind', Code.PermissionDenied);
    await press('Grant access');
    await enter('grant-profile', 'metrics');
    await enter('grant-name', 'ops');
    await press('Review');
    expect(el.querySelector('#grant-error')?.textContent).toContain('Not permitted: cannot bind');
  });

  it('names who manages a grant', () => {
    expect(managedByLabel('forge')).toBe('Forge');
    expect(managedByLabel('helm')).toBe('Helm chart');
    expect(managedByLabel('other')).toBe('Other');
  });

  it('shows no preview of what the form held before', async () => {
    await open();
    await press('Grant access');
    await enter('grant-profile', 'viewer');
    await enter('grant-name', 'interns');
    await enter('grant-namespace', 'lab');
    const real = fake.grantAccess.bind(fake);
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    fake.grantAccess = async (r) => {
      await gate;
      return real(r);
    };
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    const ns = el.querySelector<HTMLInputElement>('#grant-namespace')!;
    ns.value = '';
    ns.dispatchEvent(new Event('input'));
    answer();
    await settle();
    expect(el.querySelector('#grant-preview')).toBeNull();
    expect(el.textContent).toContain('Review it again');
    // The next press checks again instead of granting in every namespace.
    await press('Review');
    expect(fake.of('grantAccess').every((r) => (r as { dryRun: boolean }).dryRun)).toBe(true);
    expect(el.querySelector('#grant-preview')?.textContent).toContain('All namespaces');
  });
});
