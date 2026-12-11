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
import {
  type MembershipState,
  hostPoolNames,
  membershipState,
  poolNameProblem,
  withPoolLabel,
} from '../../pools/pool-view';

interface Membership {
  pool: string;
  state: MembershipState;
  /** The host's current claim was made through this pool. */
  claimed: boolean;
}

/**
 * Adds and removes a host's pool membership labels. Each change is one
 * Update pinned to the host's resourceVersion, touching only that label.
 * Removing the label for the pool a claim was made through revokes the claim
 * (PoolGrantRevoked), so it needs the pool name typed.
 */
@Component({
  selector: 'app-pool-membership',
  imports: [RouterLink],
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
        // Without the pool list, a label for an existing pool must not read as "no such pool".
        state: p || known ? membershipState(h, p) : 'member',
        claimed: h.spec?.consumerPool === pool,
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

  /** The claimed pool whose removal is being confirmed. */
  protected readonly confirming = signal<string | null>(null);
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
    const pool = this.addName().trim();
    if (await this.write(pool, true)) {
      this.addName.set('');
      this.showAddError.set(false);
      this.notice.set(`Added to ${pool}.`);
      this.focus('#pool-notice');
    }
  }

  protected remove(m: Membership): void {
    if (m.claimed) {
      this.confirming.set(m.pool);
      this.confirmText.set('');
      this.error.set(null);
      this.focus('#pool-confirm');
      return;
    }
    void this.removeNow(m.pool);
  }

  protected cancelConfirm(): void {
    const pool = this.confirming();
    this.reset();
    this.focus(`[data-remove="${pool}"]`);
  }

  protected async confirmRemove(): Promise<void> {
    const pool = this.confirming();
    if (pool && this.confirmText() === pool) {
      await this.removeNow(pool);
    }
  }

  private async removeNow(pool: string): Promise<void> {
    if (await this.write(pool, false)) {
      this.reset();
      this.notice.set(`Removed from ${pool}.`);
      this.focus('#pool-notice');
    }
  }

  /** One Update pinned to the resourceVersion the user saw; true when it was applied. */
  private async write(pool: string, member: boolean): Promise<boolean> {
    if (this.busy()) {
      return false;
    }
    const gen = this.generation;
    this.busy.set(true);
    this.error.set(null);
    this.notice.set(null);
    try {
      const desired = withPoolLabel(this.host(), pool, member);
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
    this.confirming.set(null);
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
