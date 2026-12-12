import { DatePipe } from '@angular/common';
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
import { Router, RouterLink } from '@angular/router';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { CapabilitiesService } from '../../../core/capabilities.service';
import type { PhysicalHost, PhysicalHostPool } from '../../../core/k8s';
import { formPolicy } from '../../../core/form-policy';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { ConditionsTableComponent } from '../../../shared/conditions-table.component';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { PoolsAvailabilityComponent } from '../../../shared/pools-availability/pools-availability.component';
import { ResourceFormComponent } from '../../../shared/resource-form/resource-form.component';
import { ResourceYamlComponent } from '../../../shared/resource-yaml/resource-yaml.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { hostRow } from '../../hosts/host-view';
import { POOL_FINALIZER, poolLabel, poolMembers, poolNameProblem, poolRow } from '../pool-view';

type Tab = 'summary' | 'members' | 'conditions' | 'form' | 'yaml';

@Component({
  selector: 'app-pool-detail',
  imports: [
    RouterLink,
    AgePipe,
    DatePipe,
    ConditionsTableComponent,
    LiveIndicatorComponent,
    PoolsAvailabilityComponent,
    ResourceFormComponent,
    ResourceYamlComponent,
    StatusPlateComponent,
  ],
  templateUrl: './pool-detail.component.html',
  styleUrl: './pool-detail.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PoolDetailComponent {
  /** Route parameter (component input binding). */
  readonly name = input.required<string>();

  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly caps = inject(CapabilitiesService);

  /** A name that cannot be a pool is not sent to the API server as a selector. */
  protected readonly invalidName = computed(() => poolNameProblem(this.name()) !== null);
  protected readonly live = liveList<PhysicalHostPool>(Kinds.PhysicalHostPool, {
    fieldSelector: () => `metadata.name=${this.invalidName() ? '' : this.name()}`,
  });
  /** Listing hosts in all namespaces was refused. */
  private readonly refused = signal(false);
  /**
   * Where members are read instead: a pool that takes hosts from one
   * namespace only has all its members there. Empty for all namespaces.
   */
  protected readonly onlyNamespace = computed(() => {
    const from = this.pool()?.spec?.hostNamespaces ?? [];
    return this.refused() && from.length === 1 ? from[0] : '';
  });
  /** Hosts carrying the membership label, in any namespace the user may list. */
  protected readonly labelled = liveList<PhysicalHost>(Kinds.PhysicalHost, {
    namespace: () => this.onlyNamespace(),
    labelSelector: () => (this.invalidName() ? '' : poolLabel(this.name())),
    // An empty label selector matches every host: for an invalid name, match none instead.
    fieldSelector: () => (this.invalidName() ? 'metadata.name=' : ''),
  });

  protected readonly pool = computed(() =>
    this.invalidName() ? undefined : this.live.items().find((p) => p.metadata.name === this.name()),
  );
  protected readonly row = computed(() => {
    const p = this.pool();
    return p ? poolRow(p) : undefined;
  });
  protected readonly members = computed(() => {
    const p = this.pool();
    return p
      ? poolMembers(p, this.labelled.items()).map((m) => ({ ...m, view: hostRow(m.host) }))
      : [];
  });
  protected readonly ignoredCount = computed(() => this.members().filter((m) => m.ignored).length);
  /** Labelled hosts the pool counts (status.members as of now). */
  protected readonly countedCount = computed(() => this.members().length - this.ignoredCount());
  /**
   * No controller acts on pools, so a pool that carries the finalizer from an
   * earlier reconcile stays in deletion until one runs with the flag.
   */
  protected readonly deletionStuck = computed(
    () =>
      this.caps.degraded('beskar7.hostpools') &&
      !!this.pool()?.metadata.finalizers?.includes(POOL_FINALIZER),
  );
  protected readonly label = computed(() => poolLabel(this.name()));

  protected readonly formPolicy = formPolicy(Kinds.PhysicalHostPool);
  protected readonly kind = Kinds.PhysicalHostPool;
  protected readonly tab = signal<Tab>('summary');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: 'Summary' },
    { id: 'members', label: 'Members' },
    { id: 'conditions', label: 'Conditions' },
    { id: 'form', label: 'Form' },
    { id: 'yaml', label: 'YAML' },
  ];

  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canDelete = signal<boolean | null>(null);
  protected readonly confirming = signal(false);
  /** The uid of the pool the confirmation was opened for. */
  private confirmingUid: string | undefined;
  /** Why an open confirmation was withdrawn (the pool changed under it). */
  protected readonly withdrawn = signal<string | null>(null);
  /** Set after a delete the API server accepted while the pool stays (finalizer). */
  protected readonly requested = signal(false);
  protected readonly confirmText = signal('');
  protected readonly deleting = signal(false);
  protected readonly deleteError = signal<string | null>(null);

  constructor() {
    effect(() => {
      const name = this.name();
      untracked(() => {
        this.cancelDelete(false);
        this.withdrawn.set(null);
        this.requested.set(false);
        this.refused.set(false);
        this.tab.set('summary');
        void this.checkAccess(name);
      });
    });
    effect(() => {
      if (this.labelled.status() === 'error') {
        this.refused.set(true);
      }
    });
    // The confirmation belongs to one pool object: if it is deleted or
    // replaced under the same name, the typed name must not carry over.
    effect(() => {
      const uid = this.pool()?.metadata.uid;
      untracked(() => {
        if (this.confirming() && !this.deleting() && uid !== this.confirmingUid) {
          this.cancelDelete(false);
          this.withdrawn.set(
            'The pool you were deleting was deleted or replaced. Review it before deleting again.',
          );
        }
      });
    });
  }

  private accessKey = '';

  private async checkAccess(name: string): Promise<void> {
    this.accessKey = name;
    this.canDelete.set(null);
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.PhysicalHostPool, name, verb: 'delete' }],
      });
      if (this.accessKey === name) {
        this.canDelete.set(res.results[0]?.allowed ?? false);
      }
    } catch {
      if (this.accessKey === name) {
        this.canDelete.set(null);
      }
    }
  }

  protected selectTab(t: Tab): void {
    this.tab.set(t);
  }

  /** Arrow-key navigation between tabs (WAI-ARIA tabs pattern). */
  protected onTabKey(e: KeyboardEvent): void {
    const i = this.tabs.findIndex((t) => t.id === this.tab());
    let next = i;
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
    this.tab.set(this.tabs[next].id);
    (e.currentTarget as HTMLElement)
      .querySelector<HTMLElement>(`#tab-${this.tabs[next].id}`)
      ?.focus();
  }

  protected startDelete(): void {
    this.confirmingUid = this.pool()?.metadata.uid;
    this.withdrawn.set(null);
    this.confirming.set(true);
    this.confirmText.set('');
    this.deleteError.set(null);
    this.focus('#delete-confirm');
  }

  protected cancelDelete(refocus = true): void {
    this.confirming.set(false);
    this.confirmText.set('');
    this.deleteError.set(null);
    if (refocus) {
      this.focus('#delete-start');
    }
  }

  protected onConfirmText(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected async delete(): Promise<void> {
    const p = this.pool();
    if (
      !p ||
      this.deleting() ||
      p.metadata.uid !== this.confirmingUid ||
      this.confirmText() !== p.metadata.name
    ) {
      return;
    }
    this.deleting.set(true);
    this.deleteError.set(null);
    try {
      // uid and resourceVersion pin the delete to the pool the operator confirmed.
      await this.resources.delete({
        ref: { kind: Kinds.PhysicalHostPool, name: p.metadata.name, uid: p.metadata.uid },
        resourceVersion: p.metadata.resourceVersion,
      });
      if (this.destroyRef.destroyed) {
        return;
      }
      if ((p.status?.claimed ?? 0) > 0 || this.deletionStuck()) {
        // The finalizer holds the pool; stay, and say the deletion was accepted.
        this.cancelDelete(false);
        this.requested.set(true);
        this.focus('#delete-requested');
      } else {
        await this.router.navigate(['/pools']);
      }
    } catch (err) {
      if (!this.destroyRef.destroyed) {
        this.deleteError.set(describeError(err));
        this.focus('#delete-error');
      }
    } finally {
      this.deleting.set(false);
    }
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
