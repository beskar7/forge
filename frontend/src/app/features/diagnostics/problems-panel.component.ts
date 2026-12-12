import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { InventoryStore } from '../../core/inventory.store';
import { Kinds } from '../../core/kinds';
import { type LiveList, liveList } from '../../core/live-list';
import { NamespaceService } from '../../core/namespace.service';
import { ClockService } from '../../shared/clock.service';
import type { CapiCluster, CapiMachine } from '../clusters/cluster-view';
import { ProblemListComponent } from './problem-list.component';
import { findProblems } from './problems';

/** Entries rendered at once: an outage can affect every host. */
const MAX_SHOWN = 100;

/** Problems of the objects in the selected namespace, kept current. */
@Component({
  selector: 'app-problems-panel',
  imports: [ProblemListComponent],
  template: `
    @for (u of unread(); track u.label) {
      <div class="b7-alert b7-tone-warning" role="status">
        <div class="b7-alert__body">{{ u.label }} are not fully checked: {{ u.why }}</div>
      </div>
    }
    @if (loading()) {
      <p class="dim" role="status">Checking…</p>
    }
    @if (problems().length) {
      @if (problems().length > shown().length) {
        <p class="dim">
          Showing the first {{ shown().length }} of {{ problems().length }} problems, worst first.
          Select a namespace to see fewer.
        </p>
      }
      <app-problem-list [problems]="shown()" />
    } @else if (loading()) {
    } @else if (unread().length) {
      <p class="dim">No problems in what could be read.</p>
    } @else {
      <p class="dim">No problems found in hosts, machines and clusters.</p>
    }
  `,
  styles: `
    :host {
      display: grid;
      gap: var(--space-12);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProblemsPanelComponent {
  private readonly inv = inject(InventoryStore);
  private readonly ns = inject(NamespaceService);
  private readonly clock = inject(ClockService);
  private readonly capiMachines = liveList<CapiMachine>(Kinds.Machine, {
    namespace: () => this.ns.selected(),
  });

  private readonly lists: { label: string; list: LiveList<never> }[] = [
    { label: 'Physical hosts', list: this.inv.hosts as unknown as LiveList<never> },
    { label: 'Beskar7 machines', list: this.inv.machines as unknown as LiveList<never> },
    { label: 'Clusters', list: this.inv.clusters as unknown as LiveList<never> },
    { label: 'Cluster API machines', list: this.capiMachines as unknown as LiveList<never> },
  ];

  protected readonly problems = computed(() =>
    findProblems(
      {
        hosts: this.inv.hosts.items(),
        machines: this.inv.machines.items(),
        clusters: this.inv.clusters.items() as CapiCluster[],
        capiMachines: this.capiMachines.items(),
      },
      this.clock.now(),
    ),
  );

  protected readonly shown = computed(() => this.problems().slice(0, MAX_SHOWN));

  protected readonly loading = computed(() =>
    this.lists.some((l) => l.list.status() === 'loading'),
  );

  /** An empty result must not look healthy when something could not be read. */
  protected readonly unread = computed(() =>
    this.lists.flatMap(({ label, list }) => {
      const err = list.error();
      if (err) {
        return [{ label, why: err }];
      }
      return list.truncated()
        ? [{ label, why: 'there are too many to load. Select a namespace.' }]
        : [];
    }),
  );
}
