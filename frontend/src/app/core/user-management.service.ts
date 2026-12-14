import { Injectable, computed, inject, signal } from '@angular/core';

import type { UserManagementPart } from '../gen/forge/v1alpha1/users_pb';
import { USER_MANAGEMENT_CLIENT, describeError } from './api';

/** What the signed-in user can do with user management (ADR-0024). */
export interface PartState {
  available: boolean;
  allowed: boolean;
  reason: string;
}

const unknown: PartState = { available: false, allowed: false, reason: '' };

function part(p: UserManagementPart | undefined): PartState {
  return p ? { available: p.available, allowed: p.allowed, reason: p.reason } : unknown;
}

/** Whether a part can be used: configured on the gateway and allowed by RBAC. */
export function usable(p: PartState): boolean {
  return p.available && p.allowed;
}

/**
 * Holds GetUserManagementStatus for the navigation and the Users page. A
 * failure leaves both parts unusable; the page shows why.
 */
@Injectable({ providedIn: 'root' })
export class UserManagementService {
  private readonly client = inject(USER_MANAGEMENT_CLIENT);

  readonly accounts = signal<PartState>(unknown);
  readonly access = signal<PartState>(unknown);
  readonly loaded = signal(false);
  readonly error = signal<string | null>(null);
  /** The Users entry is shown when at least one part is usable. */
  readonly anyUsable = computed(() => usable(this.accounts()) || usable(this.access()));

  private pending: Promise<void> | null = null;

  /** Loads the status. Never throws. */
  load(): Promise<void> {
    this.pending ??= this.fetch().finally(() => (this.pending = null));
    return this.pending;
  }

  private async fetch(): Promise<void> {
    try {
      const res = await this.client.getUserManagementStatus({});
      this.accounts.set(part(res.accounts));
      this.access.set(part(res.access));
      this.error.set(null);
    } catch (err) {
      this.accounts.set(unknown);
      this.access.set(unknown);
      this.error.set(describeError(err));
    } finally {
      this.loaded.set(true);
    }
  }
}
