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
import { type Beskar7Machine, type PhysicalHost, condition } from '../../../core/k8s';
import { noUpdateReason } from '../../../core/edit-policy';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { ConditionsTableComponent } from '../../../shared/conditions-table.component';
import { LifecycleComponent } from '../../../shared/lifecycle/lifecycle.component';
import { machineLifecycle } from '../../../shared/lifecycle/lifecycle';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { ResourceYamlComponent } from '../../../shared/resource-yaml/resource-yaml.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { ExportComponent } from '../../diagnostics/export/export.component';
import type { Root } from '../../diagnostics/export/related';
import { selectorSummary } from '../../pools/pool-view';
import { DeleteMachineComponent } from './delete-machine.component';
import { ForceReleaseComponent } from './force-release.component';
import {
  DELETE_FOR_MOVE,
  FORCE_RELEASE,
  beingReleased,
  claimedHost,
  machineRow,
  ownerMachine,
  providerHost,
  releasePlan,
  pciRequirement,
} from '../machine-view';

type Tab = 'summary' | 'conditions' | 'yaml';

/**
 * One Beskar7Machine: lifecycle, the host it holds, image and placement.
 * The spec is read-only here (changes go through the template and a
 * rollout). Deleting is offered only for a machine no Cluster API Machine
 * owns; an owned machine is released by removing its Machine.
 */
@Component({
  selector: 'app-machine-detail',
  imports: [
    RouterLink,
    AgePipe,
    DatePipe,
    ConditionsTableComponent,
    ExportComponent,
    DeleteMachineComponent,
    ForceReleaseComponent,
    LifecycleComponent,
    LiveIndicatorComponent,
    ResourceYamlComponent,
    StatusPlateComponent,
  ],
  templateUrl: './machine-detail.component.html',
  styleUrl: './machine-detail.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MachineDetailComponent {
  /** Route parameters (component input binding). */
  readonly namespace = input.required<string>();
  readonly name = input.required<string>();
  protected readonly exportRoot = computed<Root>(() => ({
    kind: 'Beskar7Machine',
    namespace: this.namespace(),
    name: this.name(),
  }));

  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly live = liveList<Beskar7Machine>(Kinds.Beskar7Machine, {
    namespace: () => this.namespace(),
    fieldSelector: () => `metadata.name=${this.name()}`,
  });
  protected readonly machine = computed(() =>
    this.live.items().find((m) => m.metadata.name === this.name()),
  );
  private readonly named = computed(() => providerHost(this.machine()?.spec?.providerID));
  /**
   * The claimed host: once providerID is set, that one host; before, the
   * hosts in the machine's own namespace (a pool host in another namespace
   * is named only by providerID, so it is not searched for cluster-wide).
   */
  protected readonly hosts = liveList<PhysicalHost>(Kinds.PhysicalHost, {
    namespace: () => this.named()?.namespace ?? this.namespace(),
    fieldSelector: () => {
      const n = this.named();
      return n ? `metadata.name=${n.name}` : '';
    },
  });
  protected readonly row = computed(() => {
    const m = this.machine();
    return m ? machineRow(m) : undefined;
  });
  protected readonly steps = computed(() => {
    const m = this.machine();
    return m ? machineLifecycle(m, this.host()) : [];
  });
  /** The machine claimed a host, but it is not among the hosts Forge can see. */
  protected readonly hostHidden = computed(() => {
    const m = this.machine();
    return !!m && !this.host() && condition(m, 'PhysicalHostAssociated')?.status === 'True';
  });
  protected readonly host = computed(() => {
    const m = this.machine();
    return m ? claimedHost(m, this.hosts.items()) : undefined;
  });
  /** The host to link: the claimed one if visible, else the one providerID names. */
  protected readonly hostKey = computed(() => {
    const h = this.host();
    return h ? { namespace: h.metadata.namespace ?? '', name: h.metadata.name } : this.named();
  });
  /** Why the claimed host cannot be shown, when it is not simply unclaimed. */
  protected readonly hostUnknown = computed(() => {
    if (this.hostKey()) {
      return null;
    }
    if (this.hosts.status() === 'error') {
      return `Unknown: hosts in this namespace cannot be listed (${this.hosts.error()}).`;
    }
    if (this.hosts.truncated()) {
      return 'Unknown: too many hosts in this namespace to search.';
    }
    if (this.hosts.status() === 'loading') {
      return 'Looking…';
    }
    if (this.machine()?.spec?.poolRef) {
      return 'None in this namespace. A host claimed through the pool is named here once the machine is ready.';
    }
    return null;
  });
  protected readonly ownerText = computed(() => {
    const p = this.plan();
    return p?.kind === 'owned' ? `${p.owner.kind} ${p.owner.name}` : '';
  });
  protected readonly ownerIsClusterAPI = computed(() => {
    const p = this.plan();
    return p?.kind === 'owned' && p.owner.clusterAPI;
  });
  protected readonly moving = computed(
    () => this.machine()?.metadata.annotations?.[DELETE_FOR_MOVE] !== undefined,
  );
  protected readonly plan = computed(() => {
    const m = this.machine();
    return m ? releasePlan(m) : undefined;
  });
  protected readonly selector = computed(() => {
    const s = this.machine()?.spec?.hostSelector;
    return s ? selectorSummary(s) : '';
  });
  protected readonly forceRelease = computed(
    () => this.machine()?.metadata.annotations?.[FORCE_RELEASE] === 'true',
  );

  /** A Cluster API Machine owns it, so deleting that Machine releases the host. */
  protected readonly hasMachine = computed(() => {
    const m = this.machine();
    return !!m && !m.metadata.deletionTimestamp && !!ownerMachine(m);
  });
  protected readonly canForceRelease = computed(() => {
    const m = this.machine();
    return !!m && beingReleased(m);
  });

  protected readonly kind = Kinds.Beskar7Machine;
  protected readonly readOnly = noUpdateReason(Kinds.Beskar7Machine);
  protected readonly pci = pciRequirement;
  protected readonly tab = signal<Tab>('summary');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: 'Summary' },
    { id: 'conditions', label: 'Conditions' },
    { id: 'yaml', label: 'YAML' },
  ];

  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canDelete = signal<boolean | null>(null);
  protected readonly confirming = signal(false);
  protected readonly confirmText = signal('');
  protected readonly deleting = signal(false);
  protected readonly deleteError = signal<string | null>(null);
  protected readonly withdrawn = signal<string | null>(null);
  /** Set after a delete the API server accepted while the finalizer keeps the machine. */
  protected readonly requested = signal(false);
  private confirmingUid: string | undefined;
  private accessKey = '';
  /** Bumped on navigation to another machine; an older delete's outcome is dropped. */
  private generation = 0;

  constructor() {
    effect(() => {
      const ns = this.namespace();
      const name = this.name();
      untracked(() => {
        this.generation++;
        this.deleting.set(false);
        this.cancelDelete(false);
        this.withdrawn.set(null);
        this.requested.set(false);
        this.tab.set('summary');
        void this.checkAccess(ns, name);
      });
    });
    // The confirmation is for one object Cluster API does not manage: withdraw
    // it if the machine is replaced, removed, being deleted, or gains an owner.
    effect(() => {
      const m = this.machine();
      const plan = this.plan();
      untracked(() => {
        if (!this.confirming() || this.deleting()) {
          return;
        }
        if (
          m?.metadata.uid !== this.confirmingUid ||
          !!m?.metadata.deletionTimestamp ||
          plan?.kind === 'owned'
        ) {
          this.cancelDelete(false);
          this.withdrawn.set(
            'The machine changed while you were confirming (deleted, replaced, being deleted, or now managed by Cluster API). Nothing was deleted.',
          );
        }
      });
    });
  }

  private async checkAccess(namespace: string, name: string): Promise<void> {
    const key = `${namespace}/${name}`;
    this.accessKey = key;
    this.canDelete.set(null);
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.Beskar7Machine, namespace, name, verb: 'delete' }],
      });
      if (this.accessKey === key) {
        this.canDelete.set(res.results[0]?.allowed ?? false);
      }
    } catch {
      if (this.accessKey === key) {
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
    if (this.plan()?.kind === 'owned') {
      return;
    }
    this.confirmingUid = this.machine()?.metadata.uid;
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
    const m = this.machine();
    if (
      !m ||
      this.deleting() ||
      m.metadata.uid !== this.confirmingUid ||
      this.plan()?.kind === 'owned' ||
      !!m.metadata.deletionTimestamp ||
      this.confirmText() !== m.metadata.name
    ) {
      return;
    }
    // Any finalizer keeps the object after the delete is accepted.
    const stays = !!m.metadata.finalizers?.length;
    const gen = this.generation;
    this.deleting.set(true);
    this.deleteError.set(null);
    try {
      // uid and resourceVersion pin the delete to the machine the operator confirmed.
      await this.resources.delete({
        ref: {
          kind: Kinds.Beskar7Machine,
          namespace: m.metadata.namespace,
          name: m.metadata.name,
          uid: m.metadata.uid,
        },
        resourceVersion: m.metadata.resourceVersion,
      });
      if (this.destroyRef.destroyed || gen !== this.generation) {
        return;
      }
      if (stays) {
        // The finalizer holds it; stay, and say the deletion was accepted.
        this.cancelDelete(false);
        this.requested.set(true);
        this.focus('#delete-requested');
      } else {
        await this.router.navigate(['/machines']);
      }
    } catch (err) {
      if (!this.destroyRef.destroyed && gen === this.generation) {
        this.deleteError.set(describeError(err));
        this.focus('#delete-error');
      }
    } finally {
      if (gen === this.generation) {
        this.deleting.set(false);
      }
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
