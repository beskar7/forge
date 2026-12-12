import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { type PhysicalHost, type PhysicalHostPool, encodeObject } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { PoolsAvailabilityComponent } from '../../../shared/pools-availability/pools-availability.component';
import { isPaused, wipeAhead } from './host-ops';
import {
  type MembershipState,
  claimDependsOnPool,
  hostPoolNames,
  membershipState,
  poolNameProblem,
  withPoolLabel,
} from '../../pools/pool-view';

interface Membership {
  pool: string;
  /** 'labelled' when the pool list cannot be read, so nothing more is known. */
  state: MembershipState | 'labelled';
  /** The current claim comes from another namespace through this pool: removing it revokes the claim. */
  claimed: boolean;
}

/** What the removal confirmation was opened for. */
interface Confirmation {
  pool: string;
  /** The host as shown when the confirmation opened; the write is pinned to it. */
  host: PhysicalHost;
  consumer: string;
}

function consumerOf(h: PhysicalHost): string {
  const ref = h.spec?.consumerRef;
  return ref ? `${ref.namespace ?? h.metadata.namespace}/${ref.name}` : '';
}

/**
 * Adds and removes a host's pool membership labels. Each change is one
 * Update pinned to the host's resourceVersion, touching only that label.
 * Removing the label for the pool a claim from another namespace was made
 * through revokes the claim (PoolGrantRevoked), so it needs the pool name
 * typed, and is pinned to the host as it was when the confirmation opened.
 */
@Component({
  selector: 'app-pool-membership',
  imports: [RouterLink, PoolsAvailabilityComponent],
  templateUrl: './pool-membership.component.html',
  styleUrl: './pool-membership.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PoolMembershipComponent {
  readonly host = input.required<PhysicalHost>();

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  /** Pools are cluster-scoped; a user who cannot list them can still edit labels by name. */
  protected readonly pools = liveList<PhysicalHostPool>(Kinds.PhysicalHostPool, {});
  private readonly byName = computed(
    () => new Map(this.pools.items().map((p) => [p.metadata.name, p])),
  );
  /** The full pool list is in hand, so a missing name really is missing. */
  private readonly poolsKnown = computed(() => this.pools.status() === 'live');

  protected readonly memberships = computed<Membership[]>(() => {
    const h = this.host();
    const known = this.poolsKnown();
    return hostPoolNames(h).map((pool) => {
      const p = this.byName().get(pool);
      return {
        pool,
        // Without the pool list nothing is known about a pool not in hand: say only that it is labelled.
        state: p || known ? membershipState(h, p) : 'labelled',
        claimed: claimDependsOnPool(h, pool),
      };
    });
  });
  protected readonly candidates = computed(() => {
    const current = new Set(hostPoolNames(this.host()));
    return [...this.byName().keys()].filter((n) => !current.has(n)).sort();
  });

  protected readonly addName = signal('');
  protected readonly showAddError = signal(false);
  protected readonly addProblem = computed(() => {
    const name = this.addName().trim();
    const p = poolNameProblem(name);
    if (p) {
      return p;
    }
    return hostPoolNames(this.host()).includes(name) ? 'The host is already in this pool.' : null;
  });
  /** What adding the typed pool would mean, when it is not simply a member. */
  protected readonly addWarning = computed(() => {
    const name = this.addName().trim();
    if (this.addProblem() || !this.poolsKnown()) {
      return null;
    }
    const p = this.byName().get(name);
    if (!p) {
      return `No pool named ${name} exists yet. The label is kept and counts once the pool is created.`;
    }
    return membershipState(this.host(), p) === 'ignored'
      ? `${name} does not take hosts from namespace ${this.host().metadata.namespace}: the label would be ignored until the pool lists it.`
      : null;
  });

  /**
   * Adding the label boots the host and wipes it at once: with host pools on,
   * Beskar7 wipes a free host with cleaning on that no wipe is recorded for.
   * The label is enough, whether or not the pool exists or counts the host.
   */
  protected readonly addWipes = computed(() => {
    const h = this.host();
    const name = this.addName().trim();
    return (
      !!name &&
      !this.addProblem() &&
      !isPaused(h) &&
      wipeAhead(h) === 'no' &&
      wipeAhead(withPoolLabel(h, name, true)) !== 'no'
    );
  });

  /** The claimed pool whose removal is being confirmed. */
  protected readonly confirmation = signal<Confirmation | null>(null);
  protected readonly confirming = computed(() => this.confirmation()?.pool ?? null);
  protected readonly confirmText = signal('');

  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);
  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canUpdate = signal<boolean | null>(null);

  private accessKey = '';
  /** Bumped when the host is replaced or the page goes away; older requests are abandoned. */
  private generation = 0;

  constructor() {
    effect(() => {
      const h = this.host();
      const ns = h.metadata.namespace ?? '';
      const name = h.metadata.name;
      const uid = h.metadata.uid ?? '';
      untracked(() => {
        const key = `${ns}/${name}/${uid}`;
        if (key === this.accessKey) {
          return; // the same host with a new status
        }
        this.generation++;
        this.busy.set(false);
        this.reset();
        this.notice.set(null);
        void this.checkAccess(key, ns, name);
      });
    });
    // The confirmation is for one claim: if the consumer changes, or the
    // claim no longer depends on the pool, withdraw it rather than revoke
    // something the user did not see.
    effect(() => {
      const h = this.host();
      untracked(() => {
        const c = this.confirmation();
        if (!c || this.busy()) {
          return;
        }
        if (consumerOf(h) !== c.consumer || !claimDependsOnPool(h, c.pool)) {
          this.reset();
          this.notice.set(
            `The claim on this host changed while you were confirming; nothing was removed from ${c.pool}. Review it and try again.`,
          );
          this.focus('#pool-notice');
        }
      });
    });
    this.destroyRef.onDestroy(() => this.generation++);
  }

  private async checkAccess(key: string, namespace: string, name: string): Promise<void> {
    this.accessKey = key;
    this.canUpdate.set(null);
    try {
      const res = await this.client.checkAccess({
        checks: [{ kind: Kinds.PhysicalHost, namespace, name, verb: 'update' }],
      });
      if (key === this.accessKey) {
        this.canUpdate.set(res.results[0]?.allowed ?? false);
      }
    } catch {
      if (key === this.accessKey) {
        this.canUpdate.set(null);
      }
    }
  }

  protected onAddInput(e: Event): void {
    this.addName.set((e.target as HTMLInputElement).value);
  }

  protected onConfirmInput(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected async add(): Promise<void> {
    this.showAddError.set(true);
    if (this.addProblem()) {
      this.focus('#pool-add');
      return;
    }
    const typed = this.addName();
    const pool = typed.trim();
    if (await this.write(this.host(), pool, true)) {
      if (this.addName() === typed) {
        this.addName.set('');
      }
      this.showAddError.set(false);
      this.notice.set(`Added to ${pool}.`);
      this.focus('#pool-notice');
    }
  }

  protected remove(m: Membership): void {
    if (m.claimed) {
      const h = this.host();
      this.confirmation.set({ pool: m.pool, host: h, consumer: consumerOf(h) });
      this.confirmText.set('');
      this.notice.set(null);
      this.error.set(null);
      this.focus('#pool-confirm');
      return;
    }
    void this.removeNow(this.host(), m.pool);
  }

  protected cancelConfirm(): void {
    const pool = this.confirming();
    this.reset();
    this.focus(`[data-remove="${pool}"]`);
  }

  protected onConfirmKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      this.cancelConfirm();
    }
  }

  protected async confirmRemove(): Promise<void> {
    const c = this.confirmation();
    if (c && this.confirmText() === c.pool) {
      // Pinned to the host as it was when the confirmation opened: any change since is refused.
      const gen = this.generation;
      if (!(await this.removeNow(c.host, c.pool)) && gen === this.generation && this.error()) {
        // A retry would send the same stale host: close, so the next attempt
        // starts from what the page shows now. The error stays visible.
        this.confirmation.set(null);
        this.confirmText.set('');
        this.error.update((e) => `${e} Nothing was removed; review the host and confirm again.`);
      }
    }
  }

  private async removeNow(base: PhysicalHost, pool: string): Promise<boolean> {
    if (await this.write(base, pool, false)) {
      this.reset();
      this.notice.set(`Removed from ${pool}.`);
      this.focus('#pool-notice');
      return true;
    }
    return false;
  }

  /** One Update of base, pinned to its resourceVersion; true when it was applied. */
  private async write(base: PhysicalHost, pool: string, member: boolean): Promise<boolean> {
    if (this.busy()) {
      return false;
    }
    const gen = this.generation;
    this.busy.set(true);
    this.error.set(null);
    this.notice.set(null);
    try {
      const desired = withPoolLabel(base, pool, member);
      await this.client.update({ object: { json: encodeObject(desired) } });
      return gen === this.generation;
    } catch (err) {
      if (gen === this.generation) {
        this.error.set(describeError(err));
        this.focus('#pool-error');
      }
      return false;
    } finally {
      if (gen === this.generation) {
        this.busy.set(false);
      }
    }
  }

  private reset(): void {
    this.confirmation.set(null);
    this.confirmText.set('');
    this.error.set(null);
  }

  private focus(selector: string): void {
    if (this.destroyRef.destroyed) {
      return;
    }
    afterNextRender(() => this.el.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
