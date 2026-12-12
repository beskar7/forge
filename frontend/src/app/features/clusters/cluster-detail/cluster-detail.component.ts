import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { type Beskar7Machine, type KubeObject, decodeObject, refGroup } from '../../../core/k8s';
import { noUpdateReason } from '../../../core/edit-policy';
import { type KindId, Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { ConditionsTableComponent } from '../../../shared/conditions-table.component';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { ResourceYamlComponent } from '../../../shared/resource-yaml/resource-yaml.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import {
  type Beskar7Cluster,
  type CapiCluster,
  type CapiControlPlane,
  type CapiMachine,
  type CapiMachineGroup,
  type MachineNode,
  clusterRow,
  clusterTopology,
  endpoint,
  failureDomains,
  isBeskar7Ref,
  machinesPaused,
  readableControlPlane,
  replicaText,
} from '../cluster-view';

import { machineTemplateIsBeskar7 } from '../cluster-ops';
import { PauseClusterComponent } from './pause-cluster.component';
import { ScaleDeploymentComponent } from './scale-deployment.component';

type Tab = 'summary' | 'conditions' | 'yaml';

/** One list call's result: related objects are read once (and on Refresh), not watched. */
interface Fetched<T> {
  items: T[];
  error: string | null;
  truncated: boolean;
}

interface Related {
  machines: Fetched<CapiMachine>;
  machineSets: Fetched<CapiMachineGroup>;
  deployments: Fetched<CapiMachineGroup>;
  beskar7Machines: Fetched<Beskar7Machine>;
  infra: Fetched<Beskar7Cluster> | null;
  controlPlane: Fetched<CapiControlPlane> | null;
}

const LIMIT = 500;

const LISTS: { key: keyof Related; label: string }[] = [
  { key: 'machines', label: 'Machines' },
  { key: 'machineSets', label: 'MachineSets' },
  { key: 'deployments', label: 'MachineDeployments' },
  { key: 'beskar7Machines', label: 'Beskar7Machines' },
];

/**
 * One Cluster API Cluster: its infrastructure, control plane and machines,
 * down to the Beskar7 machines and physical hosts. It can be paused, and
 * Beskar7 machine deployments scaled (ADR-0020). Only the
 * Cluster is watched; the rest is read once and on Refresh, because each
 * watch holds a browser connection open.
 */
@Component({
  selector: 'app-cluster-detail',
  imports: [
    NgTemplateOutlet,
    RouterLink,
    AgePipe,
    ConditionsTableComponent,
    LiveIndicatorComponent,
    PauseClusterComponent,
    ScaleDeploymentComponent,
    ResourceYamlComponent,
    StatusPlateComponent,
  ],
  templateUrl: './cluster-detail.component.html',
  styleUrl: './cluster-detail.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClusterDetailComponent {
  readonly namespace = input.required<string>();
  readonly name = input.required<string>();

  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly live = liveList<CapiCluster>(Kinds.Cluster, {
    namespace: () => this.namespace(),
    fieldSelector: () => `metadata.name=${this.name()}`,
  });
  protected readonly related = signal<Related | null>(null);

  protected readonly cluster = computed(() =>
    this.live.items().find((c) => c.metadata.name === this.name()),
  );
  protected readonly row = computed(() => {
    const c = this.cluster();
    return c ? clusterRow(c) : undefined;
  });
  protected readonly allPaused = computed(() => {
    const c = this.cluster();
    return !!c && machinesPaused(c);
  });
  protected readonly cpKind = computed(() => readableControlPlane(this.row()?.controlPlane));

  protected readonly topology = computed(() => {
    const c = this.cluster();
    const r = this.related();
    return c && r
      ? clusterTopology(c, {
          machines: r.machines.items,
          machineSets: r.machineSets.items,
          deployments: r.deployments.items,
          beskar7Machines: r.beskar7Machines.items,
        })
      : undefined;
  });
  protected readonly machineCount = computed(() => {
    const t = this.topology();
    return t
      ? t.controlPlane.length +
          t.standalone.length +
          t.deployments.reduce((n, d) => n + d.machines.length, 0) +
          t.sets.reduce((n, s) => n + s.machines.length, 0)
      : 0;
  });
  /** Lists that failed or were cut off, so the topology may be incomplete. */
  protected readonly incomplete = computed(() => {
    const r = this.related();
    if (!r) {
      return '';
    }
    return LISTS.map(({ key, label }) => {
      const f = r[key] as Fetched<KubeObject>;
      return f.error ? `${label} (${f.error})` : f.truncated ? `${label} (too many)` : '';
    })
      .filter(Boolean)
      .join('; ');
  });

  /** Whether every list the machine tree is built from was read completely. */
  protected readonly groupsComplete = computed(() => {
    const r = this.related();
    return !!r && [r.machines, r.machineSets, r.deployments].every((f) => !f.error && !f.truncated);
  });
  /** A Beskar7Machine missing from a complete list is "Not found"; otherwise "Not read". */
  protected readonly beskar7Complete = computed(() => {
    const b = this.related()?.beskar7Machines;
    return !!b && !b.error && !b.truncated;
  });
  /** v1beta2 initialization, else the v1beta1 ready flags, else not reported. */
  protected readonly init = computed(() => {
    const s = this.cluster()?.status;
    const text = (v: boolean | undefined) => (v === undefined ? 'Not reported' : v ? 'Yes' : 'No');
    return {
      infrastructure: text(s?.initialization?.infrastructureProvisioned ?? s?.infrastructureReady),
      controlPlane: text(s?.initialization?.controlPlaneInitialized ?? s?.controlPlaneReady),
    };
  });

  protected readonly infra = computed(() => this.related()?.infra?.items[0]);
  protected readonly controlPlane = computed(() => this.related()?.controlPlane?.items[0]);
  protected readonly cpReplicas = computed(() => {
    const cp = this.controlPlane();
    return cp ? replicaText({ desiredReplicas: cp.spec?.replicas, ...cp.status }) : '';
  });
  protected readonly cpInitialized = computed(() => {
    const s = this.controlPlane()?.status;
    return !!(s?.initialization?.controlPlaneInitialized ?? s?.initialized);
  });
  protected readonly domains = computed(() => {
    const b = this.infra();
    const fromInfra = b ? failureDomains(b) : [];
    const c = this.cluster();
    return fromInfra.length || !c ? fromInfra : failureDomains(c);
  });
  protected readonly infraEndpoint = computed(() => {
    const b = this.infra();
    return endpoint(b?.status?.controlPlaneEndpoint) || endpoint(b?.spec?.controlPlaneEndpoint);
  });

  protected readonly kind = Kinds.Cluster;
  protected readonly readOnly = noUpdateReason(Kinds.Cluster);
  protected readonly tab = signal<Tab>('summary');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: 'Summary' },
    { id: 'conditions', label: 'Conditions' },
    { id: 'yaml', label: 'YAML' },
  ];

  protected readonly refreshing = signal(false);
  private loads = 0;

  constructor() {
    effect(() => {
      this.namespace();
      this.name();
      untracked(() => {
        this.tab.set('summary');
        this.related.set(null);
      });
    });
    // Read the related objects once the Cluster is known, and again if its
    // infrastructure or control plane reference changes.
    const refs = computed(() => {
      const r = this.row();
      return r
        ? `${r.key}|${r.infra?.kind}/${r.infra?.name}|${r.controlPlane?.kind}/${r.controlPlane?.name}`
        : '';
    });
    effect(() => {
      if (refs()) {
        untracked(() => void this.refresh());
      }
    });
  }

  private async fetch<T extends KubeObject>(
    kind: KindId,
    namespace: string,
    fieldSelector = '',
  ): Promise<Fetched<T>> {
    try {
      const res = await this.resources.list({
        kind,
        namespace,
        fieldSelector,
        limit: BigInt(LIMIT),
      });
      return {
        items: res.items.map((i) => decodeObject<T>(i.json)),
        error: null,
        truncated: !!res.continue,
      };
    } catch (err) {
      return { items: [], error: describeError(err), truncated: false };
    }
  }

  /**
   * Reads the cluster's machines, groups, infrastructure and control plane
   * again. With keep, the old tree stays until then, and with it focus and
   * a form that is open in it.
   */
  protected async refresh(keep = false): Promise<void> {
    const r = this.row();
    if (!r) {
      return;
    }
    const load = ++this.loads;
    const ns = r.namespace;
    this.refreshing.set(true);
    if (!keep) {
      this.related.set(null);
    }
    const cpKind = readableControlPlane(r.controlPlane);
    const [machines, machineSets, deployments, beskar7Machines, infra, controlPlane] =
      await Promise.all([
        this.fetch<CapiMachine>(Kinds.Machine, ns),
        this.fetch<CapiMachineGroup>(Kinds.MachineSet, ns),
        this.fetch<CapiMachineGroup>(Kinds.MachineDeployment, ns),
        this.fetch<Beskar7Machine>(Kinds.Beskar7Machine, ns),
        r.beskar7
          ? this.fetch<Beskar7Cluster>(Kinds.Beskar7Cluster, ns, `metadata.name=${r.infra!.name}`)
          : Promise.resolve(null),
        cpKind
          ? this.fetch<CapiControlPlane>(Kinds[cpKind], ns, `metadata.name=${r.controlPlane!.name}`)
          : Promise.resolve(null),
      ]);
    if (load === this.loads && !this.destroyRef.destroyed) {
      this.refreshing.set(false);
      this.related.set({
        machines,
        machineSets,
        deployments,
        beskar7Machines,
        infra,
        controlPlane,
      });
    }
  }

  protected isBeskar7Template(m: { template?: { kind: string; group: string } }): boolean {
    return isBeskar7Ref(
      m.template ? { ...m.template, name: '' } : undefined,
      'Beskar7MachineTemplate',
    );
  }

  protected isBeskar7TemplateRef(r: {
    apiGroup?: string;
    apiVersion?: string;
    kind?: string;
  }): boolean {
    return r.kind === 'Beskar7MachineTemplate' && refGroup(r) === 'infrastructure.cluster.x-k8s.io';
  }

  protected readonly scalable = machineTemplateIsBeskar7;

  protected machinePhase(m: MachineNode): string {
    return m.deleting ? 'Deleting' : m.phase || 'Not reported';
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
}
