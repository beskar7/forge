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
import { Code, ConnectError } from '@connectrpc/connect';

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
import {
  type PossibleUsers,
  clusterOwners,
  machinesFrom,
  templateUsers,
  topologyOwned,
} from '../template-view';

type Tab = 'summary' | 'yaml';

/** One list call's result: related objects are read once, not watched. */
interface Fetched<T> {
  items: T[];
  error: string | null;
  truncated: boolean;
}

type UserLists = Record<keyof PossibleUsers, Fetched<KubeObject>>;

interface Related {
  machines: Fetched<Beskar7Machine>;
  users: UserLists;
}

const LIMIT = 500;

/**
 * optional: a provider kind that may not be installed. Only these count as
 * "no users" when the cluster does not serve them; the Cluster API core
 * kinds must always be readable.
 */
const USER_KINDS: Record<keyof PossibleUsers, { kind: KindId; label: string; optional?: boolean }> =
  {
    deployments: { kind: Kinds.MachineDeployment, label: 'MachineDeployments' },
    machineSets: { kind: Kinds.MachineSet, label: 'MachineSets' },
    controlPlanes: {
      kind: Kinds.KubeadmControlPlane,
      label: 'KubeadmControlPlanes',
      optional: true,
    },
    kairosControlPlanes: {
      kind: Kinds.KairosControlPlane,
      label: 'KairosControlPlanes',
      optional: true,
    },
    clusterClasses: { kind: Kinds.ClusterClass, label: 'ClusterClasses' },
  };

function possible(u: UserLists): PossibleUsers {
  return {
    deployments: u.deployments.items,
    machineSets: u.machineSets.items,
    controlPlanes: u.controlPlanes.items,
    kairosControlPlanes: u.kairosControlPlanes.items,
    clusterClasses: u.clusterClasses.items,
  };
}

/** The user kinds that could not be listed completely, or null. */
function unknownUsers(u: UserLists): string | null {
  const failed = (Object.keys(USER_KINDS) as (keyof PossibleUsers)[])
    .map((k) =>
      u[k].error ? USER_KINDS[k].label : u[k].truncated ? `${USER_KINDS[k].label} (too many)` : '',
    )
    .filter(Boolean);
  return failed.length ? failed.join(', ') : null;
}

/**
 * One Beskar7MachineTemplate: what machines made from it get, who uses it,
 * and the machines Cluster API cloned from it. Templates are not edited in
 * place; "clone to edit" creates a new one. Delete is offered only when the
 * possible users could all be listed and none names the template.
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
   * The namespace's machines and possible users of the template, read once
   * (and on Refresh) rather than watched: each watch holds a browser
   * connection open. Users are read again right before a delete.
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
    return t && r ? templateUsers(t, possible(r.users)) : [];
  });
  protected readonly usersUnknown = computed(() => {
    const r = this.related();
    return r ? unknownUsers(r.users) : null;
  });
  protected readonly usersLoading = computed(() => this.related() === null);
  protected readonly machinesUnknown = computed(() => {
    const m = this.related()?.machines;
    return m?.error ?? (m?.truncated ? 'too many machines to search' : null);
  });
  protected readonly clusters = computed(() => {
    const t = this.template();
    return t ? clusterOwners(t) : [];
  });
  /** Managed by a cluster topology: changes go through the ClusterClass or Cluster. */
  protected readonly topology = computed(() => {
    const t = this.template();
    const r = this.related();
    if (!t) {
      return false;
    }
    if (topologyOwned(t)) {
      return true;
    }
    const users = new Set(this.users().map((u) => `${u.kind}/${u.name}`));
    const objs = r
      ? [
          ...r.users.deployments.items.map((o) => ['MachineDeployment', o] as const),
          ...r.users.machineSets.items.map((o) => ['MachineSet', o] as const),
          ...r.users.controlPlanes.items.map((o) => ['KubeadmControlPlane', o] as const),
          ...r.users.kairosControlPlanes.items.map((o) => ['KairosControlPlane', o] as const),
        ]
      : [];
    return objs.some(([k, o]) => users.has(`${k}/${o.metadata.name}`) && topologyOwned(o));
  });
  protected readonly onlyClassUsers = computed(() => {
    const u = this.users();
    return u.length > 0 && u.every((x) => x.kind === 'ClusterClass');
  });
  protected readonly deleteBlocked = computed(
    () =>
      this.usersLoading() ||
      this.users().length > 0 ||
      this.usersUnknown() !== null ||
      !!this.template()?.metadata.deletionTimestamp,
  );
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
  /** Required when a Cluster owns the template: its control plane may be a kind Forge cannot check. */
  protected readonly acknowledged = signal(false);
  protected readonly deleting = signal(false);
  protected readonly deleteError = signal<string | null>(null);
  protected readonly withdrawn = signal<string | null>(null);
  private confirming_: { uid: string | undefined; resourceVersion: string } | null = null;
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
    // The confirmation is for the template as the operator saw it: withdraw
    // it on any change (replaced, deleting, or modified, for example a
    // Cluster owner added because something started using it).
    effect(() => {
      const t = this.template();
      untracked(() => {
        const c = this.confirming_;
        if (!this.confirming() || this.deleting() || !c) {
          return;
        }
        if (
          t?.metadata.uid !== c.uid ||
          t?.metadata.resourceVersion !== c.resourceVersion ||
          !!t?.metadata.deletionTimestamp
        ) {
          this.cancelDelete(false);
          this.withdrawn.set(
            'The template changed while you were confirming (deleted, replaced, being deleted or modified). Nothing was deleted; check it again.',
          );
          this.focus('#delete-withdrawn');
        }
      });
    });
  }

  /**
   * With unservedIsEmpty, a kind the management cluster does not serve
   * (Unimplemented from the gateway) counts as an empty, complete list: no
   * object of that kind can exist to use the template.
   */
  private async fetch<T extends KubeObject>(
    kind: KindId,
    namespace: string,
    unservedIsEmpty = false,
  ): Promise<Fetched<T>> {
    try {
      const res = await this.resources.list({ kind, namespace, limit: BigInt(LIMIT) });
      return {
        items: res.items.map((i) => decodeObject<T>(i.json)),
        error: null,
        truncated: !!res.continue,
      };
    } catch (err) {
      if (unservedIsEmpty && ConnectError.from(err).code === Code.Unimplemented) {
        return { items: [], error: null, truncated: false };
      }
      return { items: [], error: describeError(err), truncated: false };
    }
  }

  private async fetchUsers(namespace: string): Promise<UserLists> {
    const keys = Object.keys(USER_KINDS) as (keyof PossibleUsers)[];
    const lists = await Promise.all(
      keys.map((k) => this.fetch(USER_KINDS[k].kind, namespace, !!USER_KINDS[k].optional)),
    );
    return Object.fromEntries(keys.map((k, i) => [k, lists[i]])) as UserLists;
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
      this.related.set({ machines, users });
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
    const t = this.template();
    if (!t || this.deleteBlocked()) {
      return;
    }
    this.confirming_ = { uid: t.metadata.uid, resourceVersion: t.metadata.resourceVersion };
    this.withdrawn.set(null);
    this.confirming.set(true);
    this.confirmText.set('');
    this.acknowledged.set(false);
    this.deleteError.set(null);
    this.focus('#delete-confirm');
  }

  protected cancelDelete(refocus = true): void {
    this.confirming.set(false);
    this.confirmText.set('');
    this.acknowledged.set(false);
    this.deleteError.set(null);
    if (refocus) {
      this.focus('#delete-start');
    }
  }

  protected onConfirmText(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected onAcknowledge(e: Event): void {
    this.acknowledged.set((e.target as HTMLInputElement).checked);
  }

  protected readonly canSubmit = computed(() => {
    const t = this.template();
    return (
      !!t &&
      !this.deleting() &&
      this.confirmText() === t.metadata.name &&
      // Control planes of unchecked kinds may use it: always acknowledged.
      this.acknowledged()
    );
  });

  protected async delete(): Promise<void> {
    const t = this.template();
    const c = this.confirming_;
    if (
      !t ||
      !c ||
      !this.canSubmit() ||
      t.metadata.uid !== c.uid ||
      t.metadata.resourceVersion !== c.resourceVersion ||
      this.deleteBlocked()
    ) {
      return;
    }
    const gen = this.generation;
    this.deleting.set(true);
    this.deleteError.set(null);
    try {
      // Read the users again now: one may have started naming the template.
      // If any list cannot be read completely, refuse: absence is unknown.
      const fresh = await this.fetchUsers(t.metadata.namespace ?? '');
      if (this.destroyRef.destroyed || gen !== this.generation) {
        return;
      }
      const machines = this.related()?.machines ?? { items: [], error: null, truncated: false };
      this.loads++;
      this.related.set({ machines, users: fresh });
      const unknown = unknownUsers(fresh);
      if (unknown || templateUsers(t, possible(fresh)).length) {
        this.cancelDelete(false);
        this.withdrawn.set(
          unknown
            ? `The users could not be checked again (${unknown}), so the template was not deleted.`
            : 'Something now uses this template, so it was not deleted.',
        );
        this.focus('#delete-withdrawn');
        return;
      }
      // uid and the resourceVersion the operator confirmed pin the delete:
      // any change since then makes the API server refuse it.
      await this.resources.delete({
        ref: {
          kind: Kinds.Beskar7MachineTemplate,
          namespace: t.metadata.namespace,
          name: t.metadata.name,
          uid: c.uid,
        },
        resourceVersion: c.resourceVersion,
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
