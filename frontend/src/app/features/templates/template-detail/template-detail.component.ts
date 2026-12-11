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
import {
  type Beskar7Machine,
  type Beskar7MachineTemplate,
  type KubeObject,
  decodeObject,
} from '../../../core/k8s';
import { type KindId, Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { ResourceYamlComponent } from '../../../shared/resource-yaml/resource-yaml.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { machineRow } from '../../machines/machine-view';
import { selectorSummary } from '../../pools/pool-view';
import { machinesFrom, templateUsers } from '../template-view';

function unknownUsers(d: Fetched<KubeObject>, c: Fetched<KubeObject>): string | null {
  const failed = [
    d.error ? 'MachineDeployments' : '',
    c.error ? 'KubeadmControlPlanes' : '',
    d.truncated ? 'MachineDeployments (too many)' : '',
    c.truncated ? 'KubeadmControlPlanes (too many)' : '',
  ].filter(Boolean);
  return failed.length ? failed.join(', ') : null;
}

type Tab = 'summary' | 'yaml';

/** One list call's result: related objects are read once, not watched. */
interface Fetched<T> {
  items: T[];
  error: string | null;
  truncated: boolean;
}

interface Related {
  machines: Fetched<Beskar7Machine>;
  deployments: Fetched<KubeObject>;
  controlPlanes: Fetched<KubeObject>;
}

const LIMIT = 500;

/**
 * One Beskar7MachineTemplate: what machines made from it get, who uses it,
 * and the machines Cluster API cloned from it. Templates are not edited in
 * place; "clone to edit" creates a new one. Delete is blocked while a
 * MachineDeployment or KubeadmControlPlane still names it.
 */
@Component({
  selector: 'app-template-detail',
  imports: [
    RouterLink,
    AgePipe,
    LiveIndicatorComponent,
    ResourceYamlComponent,
    StatusPlateComponent,
  ],
  templateUrl: './template-detail.component.html',
  styleUrl: './template-detail.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TemplateDetailComponent {
  readonly namespace = input.required<string>();
  readonly name = input.required<string>();

  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly live = liveList<Beskar7MachineTemplate>(Kinds.Beskar7MachineTemplate, {
    namespace: () => this.namespace(),
    fieldSelector: () => `metadata.name=${this.name()}`,
  });
  /**
   * Machines, MachineDeployments and KubeadmControlPlanes of the namespace,
   * read once (and on Refresh) rather than watched: each watch holds a
   * browser connection open. Users are read again right before a delete.
   */
  protected readonly related = signal<Related | null>(null);

  protected readonly template = computed(() =>
    this.live.items().find((t) => t.metadata.name === this.name()),
  );
  protected readonly spec = computed(() => this.template()?.spec?.template?.spec);
  protected readonly selector = computed(() => {
    const s = this.spec()?.hostSelector;
    return s ? selectorSummary(s) : '';
  });
  protected readonly made = computed(() => {
    const t = this.template();
    return t
      ? machinesFrom(t, this.related()?.machines.items ?? [])
          .map(machineRow)
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];
  });
  protected readonly users = computed(() => {
    const t = this.template();
    const r = this.related();
    return t && r ? templateUsers(t, r.deployments.items, r.controlPlanes.items) : [];
  });
  /** Why the users cannot be fully known, if they cannot. */
  protected readonly usersUnknown = computed(() => {
    const r = this.related();
    return r ? unknownUsers(r.deployments, r.controlPlanes) : null;
  });
  protected readonly usersLoading = computed(() => this.related() === null);
  protected readonly machinesUnknown = computed(() => {
    const m = this.related()?.machines;
    return m?.error ?? (m?.truncated ? 'too many machines to search' : null);
  });
  protected readonly cloneLink = computed(() => ({
    from: `${this.namespace()}/${this.name()}`,
  }));

  protected readonly kind = Kinds.Beskar7MachineTemplate;
  protected readonly readOnly =
    'Templates are not edited in place: machines already made from it would not change, and new ones would differ from them. Clone it to a new template and point the machine deployment or control plane at the clone.';
  protected readonly tab = signal<Tab>('summary');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: 'Summary' },
    { id: 'yaml', label: 'YAML' },
  ];

  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canDelete = signal<boolean | null>(null);
  protected readonly confirming = signal(false);
  protected readonly confirmText = signal('');
  protected readonly deleting = signal(false);
  protected readonly deleteError = signal<string | null>(null);
  protected readonly withdrawn = signal<string | null>(null);
  private confirmingUid: string | undefined;
  private accessKey = '';
  private generation = 0;
  private loads = 0;

  constructor() {
    effect(() => {
      const ns = this.namespace();
      const name = this.name();
      untracked(() => {
        this.generation++;
        this.deleting.set(false);
        this.cancelDelete(false);
        this.withdrawn.set(null);
        this.tab.set('summary');
        void this.checkAccess(ns, name);
        void this.refresh();
      });
    });
    // Withdraw the confirmation if the template is replaced or starts deleting.
    effect(() => {
      const t = this.template();
      untracked(() => {
        if (!this.confirming() || this.deleting()) {
          return;
        }
        if (t?.metadata.uid !== this.confirmingUid || !!t?.metadata.deletionTimestamp) {
          this.cancelDelete(false);
          this.withdrawn.set(
            'The template changed while you were confirming (deleted, replaced or being deleted). Nothing was deleted.',
          );
        }
      });
    });
  }

  private async fetch<T extends KubeObject>(kind: KindId, namespace: string): Promise<Fetched<T>> {
    try {
      const res = await this.resources.list({ kind, namespace, limit: BigInt(LIMIT) });
      return {
        items: res.items.map((i) => decodeObject<T>(i.json)),
        error: null,
        truncated: !!res.continue,
      };
    } catch (err) {
      return { items: [], error: describeError(err), truncated: false };
    }
  }

  private async fetchUsers(
    namespace: string,
  ): Promise<Pick<Related, 'deployments' | 'controlPlanes'>> {
    const [deployments, controlPlanes] = await Promise.all([
      this.fetch<KubeObject>(Kinds.MachineDeployment, namespace),
      this.fetch<KubeObject>(Kinds.KubeadmControlPlane, namespace),
    ]);
    return { deployments, controlPlanes };
  }

  /** Reads the namespace's machines and possible users of the template again. */
  protected async refresh(): Promise<void> {
    const load = ++this.loads;
    const namespace = this.namespace();
    this.related.set(null);
    const [machines, users] = await Promise.all([
      this.fetch<Beskar7Machine>(Kinds.Beskar7Machine, namespace),
      this.fetchUsers(namespace),
    ]);
    if (load === this.loads && !this.destroyRef.destroyed) {
      this.related.set({ machines, ...users });
    }
  }

  private async checkAccess(namespace: string, name: string): Promise<void> {
    const key = `${namespace}/${name}`;
    this.accessKey = key;
    this.canDelete.set(null);
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.Beskar7MachineTemplate, namespace, name, verb: 'delete' }],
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
    if (this.users().length || this.usersLoading()) {
      return;
    }
    this.confirmingUid = this.template()?.metadata.uid;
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
    const t = this.template();
    if (
      !t ||
      this.deleting() ||
      t.metadata.uid !== this.confirmingUid ||
      this.users().length > 0 ||
      !!t.metadata.deletionTimestamp ||
      this.confirmText() !== t.metadata.name
    ) {
      return;
    }
    const gen = this.generation;
    this.deleting.set(true);
    this.deleteError.set(null);
    try {
      // Check the users again now: one may have started naming the template.
      const fresh = await this.fetchUsers(t.metadata.namespace ?? '');
      if (this.destroyRef.destroyed || gen !== this.generation) {
        return;
      }
      const machines = this.related()?.machines ?? { items: [], error: null, truncated: false };
      this.loads++;
      this.related.set({ machines, ...fresh });
      if (templateUsers(t, fresh.deployments.items, fresh.controlPlanes.items).length) {
        this.cancelDelete(false);
        this.withdrawn.set(
          'A machine deployment or control plane now uses this template, so it was not deleted.',
        );
        this.focus('#delete-withdrawn');
        return;
      }
      // uid and resourceVersion pin the delete to the template the operator confirmed.
      await this.resources.delete({
        ref: {
          kind: Kinds.Beskar7MachineTemplate,
          namespace: t.metadata.namespace,
          name: t.metadata.name,
          uid: t.metadata.uid,
        },
        resourceVersion: t.metadata.resourceVersion,
      });
      if (!this.destroyRef.destroyed && gen === this.generation) {
        await this.router.navigate(['/templates']);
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
