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
import type { PhysicalHost, PhysicalHostPool } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { ConditionsTableComponent } from '../../../shared/conditions-table.component';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { PoolsAvailabilityComponent } from '../../../shared/pools-availability/pools-availability.component';
import { ResourceYamlComponent } from '../../../shared/resource-yaml/resource-yaml.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { hostRow } from '../../hosts/host-view';
import { poolLabel, poolMembers, poolRow } from '../pool-view';

type Tab = 'summary' | 'members' | 'conditions' | 'yaml';

@Component({
  selector: 'app-pool-detail',
  imports: [
    RouterLink,
    AgePipe,
    DatePipe,
    ConditionsTableComponent,
    LiveIndicatorComponent,
    PoolsAvailabilityComponent,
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

  protected readonly live = liveList<PhysicalHostPool>(Kinds.PhysicalHostPool, {
    fieldSelector: () => `metadata.name=${this.name()}`,
  });
  /** Hosts carrying the membership label, in any namespace the user may list. */
  protected readonly labelled = liveList<PhysicalHost>(Kinds.PhysicalHost, {
    labelSelector: () => poolLabel(this.name()),
  });

  protected readonly pool = computed(() =>
    this.live.items().find((p) => p.metadata.name === this.name()),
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
  protected readonly label = computed(() => poolLabel(this.name()));

  protected readonly kind = Kinds.PhysicalHostPool;
  protected readonly tab = signal<Tab>('summary');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: 'Summary' },
    { id: 'members', label: 'Members' },
    { id: 'conditions', label: 'Conditions' },
    { id: 'yaml', label: 'YAML' },
  ];

  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canDelete = signal<boolean | null>(null);
  protected readonly confirming = signal(false);
  protected readonly confirmText = signal('');
  protected readonly deleting = signal(false);
  protected readonly deleteError = signal<string | null>(null);

  constructor() {
    effect(() => {
      const name = this.name();
      untracked(() => {
        this.cancelDelete(false);
        void this.checkAccess(name);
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
    if (!p || this.deleting() || this.confirmText() !== p.metadata.name) {
      return;
    }
    this.deleting.set(true);
    this.deleteError.set(null);
    try {
      // uid and resourceVersion pin the delete to the pool the operator saw.
      await this.resources.delete({
        ref: { kind: Kinds.PhysicalHostPool, name: p.metadata.name, uid: p.metadata.uid },
        resourceVersion: p.metadata.resourceVersion,
      });
      if (this.destroyRef.destroyed) {
        return;
      }
      if ((p.status?.claimed ?? 0) > 0) {
        // The finalizer holds the pool until its claims end; stay and show it.
        this.cancelDelete(false);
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
