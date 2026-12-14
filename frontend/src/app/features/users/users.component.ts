import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import { UserManagementService, usable } from '../../core/user-management.service';
import { AccessComponent } from './access.component';
import { AccountsComponent } from './accounts.component';

type Tab = 'accounts' | 'access';

/**
 * User management (ADR-0024): local accounts and who has which Forge profile.
 * Everything runs as the signed-in user, so a tab the user's RBAC does not
 * allow says so instead of failing on use.
 */
@Component({
  selector: 'app-users',
  imports: [AccountsComponent, AccessComponent],
  templateUrl: './users.component.html',
  styleUrl: './users.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class UsersComponent {
  protected readonly status = inject(UserManagementService);

  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'accounts', label: 'Local accounts' },
    { id: 'access', label: 'Access' },
  ];
  private readonly chosen = signal<Tab | null>(null);
  /** The chosen tab, else the first one the user can use. */
  protected readonly tab = computed<Tab>(() => {
    const c = this.chosen();
    if (c) {
      return c;
    }
    return !usable(this.status.accounts()) && usable(this.status.access()) ? 'access' : 'accounts';
  });
  protected readonly part = computed(() =>
    this.tab() === 'accounts' ? this.status.accounts() : this.status.access(),
  );
  protected readonly usable = usable;

  protected selectTab(t: Tab): void {
    this.chosen.set(t);
  }

  /** Arrow-key navigation between tabs (WAI-ARIA tabs pattern). */
  protected onTabKey(e: KeyboardEvent): void {
    const i = this.tabs.findIndex((t) => t.id === this.tab());
    let next: number;
    if (e.key === 'ArrowRight') {
      next = (i + 1) % this.tabs.length;
    } else if (e.key === 'ArrowLeft') {
      next = (i - 1 + this.tabs.length) % this.tabs.length;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = this.tabs.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    this.chosen.set(this.tabs[next].id);
    (e.currentTarget as HTMLElement)
      .querySelector<HTMLElement>(`#tab-${this.tabs[next].id}`)
      ?.focus();
  }

  protected reload(): void {
    void this.status.load();
  }
}
