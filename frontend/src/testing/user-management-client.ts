import { create, type MessageInitShape } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';

import {
  type AccessGrant,
  AccessGrantSchema,
  type AccessProfile,
  AccessProfileSchema,
  AccessSubject_Kind,
  type LocalAccount,
  LocalAccountSchema,
  type UserManagementService,
} from '../app/gen/forge/v1alpha1/users_pb';

export const USERNAME_PREFIX = 'forge:';
export const GROUPS_PREFIX = 'forge:';

export function account(init: MessageInitShape<typeof LocalAccountSchema>): LocalAccount {
  return create(LocalAccountSchema, init);
}

export function profile(init: MessageInitShape<typeof AccessProfileSchema>): AccessProfile {
  return create(AccessProfileSchema, init);
}

export function grant(init: MessageInitShape<typeof AccessGrantSchema>): AccessGrant {
  return create(AccessGrantSchema, init);
}

export const standardProfiles = (): AccessProfile[] => [
  profile({ name: 'viewer', description: 'Read Beskar7 objects.', namespaced: true }),
  profile({
    name: 'configuration',
    description: 'Read the Beskar7 manager configuration.',
    fixedNamespaces: ['beskar7-system'],
  }),
  profile({ name: 'metrics', description: 'Read node and pod metrics.' }),
];

interface Call {
  method: string;
  req: unknown;
}

/**
 * UserManagementService fake: holds accounts and grants, records every call
 * and bumps the resourceVersion on each change, so a test can make the
 * gateway refuse a stale one.
 */
export class FakeUserManagementClient {
  accounts: LocalAccount[] = [
    account({ username: 'admin', displayName: 'Admin', groups: ['admins'] }),
    account({ username: 'viewer', groups: ['viewers'], disabled: true }),
  ];
  profiles: AccessProfile[] = standardProfiles();
  grants: AccessGrant[] = [];
  version = 1;
  status = {
    accounts: { available: true, allowed: true, reason: '' },
    access: { available: true, allowed: true, reason: '' },
  };
  /** The next call of this method fails with it. */
  fail: Record<string, Error> = {};
  calls: Call[] = [];

  asClient(): Client<typeof UserManagementService> {
    return this as unknown as Client<typeof UserManagementService>;
  }

  of(method: string): unknown[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.req);
  }

  private enter(method: string, req: unknown): void {
    this.calls.push({ method, req });
    const err = this.fail[method];
    if (err) {
      delete this.fail[method];
      throw err;
    }
  }

  async getUserManagementStatus(req: unknown) {
    this.enter('getUserManagementStatus', req);
    return { ...this.status };
  }

  async listLocalAccounts(req: unknown) {
    this.enter('listLocalAccounts', req);
    return {
      accounts: this.accounts.map((a) => ({ ...a, groups: [...a.groups] })),
      resourceVersion: String(this.version),
      secret: { namespace: 'forge', name: 'forge-local-accounts' },
      usernamePrefix: USERNAME_PREFIX,
      groupsPrefix: GROUPS_PREFIX,
    };
  }

  async createLocalAccount(req: { account: LocalAccount; password: string }) {
    this.enter('createLocalAccount', req);
    this.accounts.push(account(req.account));
    return { resourceVersion: String(++this.version) };
  }

  async updateLocalAccount(req: { account: LocalAccount }) {
    this.enter('updateLocalAccount', req);
    this.accounts = this.accounts.map((a) =>
      a.username === req.account.username ? account(req.account) : a,
    );
    return { resourceVersion: String(++this.version) };
  }

  async setLocalAccountPassword(req: unknown) {
    this.enter('setLocalAccountPassword', req);
    return { resourceVersion: String(++this.version) };
  }

  async deleteLocalAccount(req: { username: string }) {
    this.enter('deleteLocalAccount', req);
    this.accounts = this.accounts.filter((a) => a.username !== req.username);
    return { resourceVersion: String(++this.version) };
  }

  async listAccess(req: unknown) {
    this.enter('listAccess', req);
    return {
      profiles: this.profiles,
      grants: this.grants,
      usernamePrefix: USERNAME_PREFIX,
      groupsPrefix: GROUPS_PREFIX,
    };
  }

  async grantAccess(req: {
    profile: string;
    subject: { kind: AccessSubject_Kind; name: string };
    namespace: string;
    dryRun: boolean;
  }) {
    this.enter('grantAccess', req);
    const prefix = req.subject.kind === AccessSubject_Kind.GROUP ? GROUPS_PREFIX : USERNAME_PREFIX;
    const g = grant({
      id: req.dryRun ? '' : `g${this.grants.length + 1}`,
      profile: req.profile,
      subject: { ...req.subject, kubernetesName: prefix + req.subject.name },
      namespace: req.namespace,
      managedBy: 'forge',
      bindings: [{ namespace: req.namespace, name: `forge-${req.profile}-${req.subject.name}` }],
    });
    if (!req.dryRun) {
      this.grants = [...this.grants, g];
    }
    return { grant: g };
  }

  async revokeAccess(req: { id: string; dryRun: boolean }) {
    this.enter('revokeAccess', req);
    if (!req.dryRun) {
      this.grants = this.grants.filter((g) => g.id !== req.id);
    }
    return {};
  }
}
