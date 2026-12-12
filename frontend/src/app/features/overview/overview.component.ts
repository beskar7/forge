import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { CapabilitiesService } from '../../core/capabilities.service';
import { InventoryStore } from '../../core/inventory.store';
import { NamespaceService } from '../../core/namespace.service';
import { ClockService } from '../../shared/clock.service';
import { ControllerNoticeComponent } from '../../shared/controller-notice.component';
import { LiveIndicatorComponent } from '../../shared/live-indicator.component';
import { StatusPlateComponent } from '../../shared/status-plate.component';
import { toneOf } from '../../shared/tone';
import type { CapiCluster } from '../clusters/cluster-view';
import { ProblemListComponent } from '../diagnostics/problem-list.component';
import { findProblems } from '../diagnostics/problems';
import { countByState, hostRow } from '../hosts/host-view';

/** Fleet summary: host states, attention items and workload counts. */
@Component({
  selector: 'app-overview',
  imports: [
    ControllerNoticeComponent,
    RouterLink,
    LiveIndicatorComponent,
    ProblemListComponent,
    StatusPlateComponent,
  ],
  templateUrl: './overview.component.html',
  styleUrl: './overview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OverviewComponent {
  protected readonly inv = inject(InventoryStore);
  protected readonly ns = inject(NamespaceService);
  protected readonly caps = inject(CapabilitiesService);
  private readonly clock = inject(ClockService);

  protected readonly hostRows = computed(() => this.inv.hosts.items().map(hostRow));
  protected readonly hostStates = computed(() => countByState(this.hostRows()));

  protected readonly claimed = computed(() => this.hostRows().filter((r) => !!r.consumer).length);
  protected readonly available = computed(
    () => this.hostRows().filter((r) => !r.consumer && toneOf(r.state) === 'idle').length,
  );

  /** Errors and warnings; the Diagnostics page has the full list. */
  private readonly problems = computed(() =>
    findProblems(
      {
        hosts: this.inv.hosts.items(),
        machines: this.inv.machines.items(),
        clusters: this.inv.clusters.items() as CapiCluster[],
        capiMachines: [],
      },
      this.clock.now(),
    ).filter((p) => p.severity !== 'info'),
  );
  protected readonly attention = computed(() => this.problems().slice(0, 5));
  protected readonly more = computed(() => this.problems().length - this.attention().length);

  protected readonly checked = computed(() =>
    [this.inv.hosts, this.inv.machines, this.inv.clusters].every(
      (l) => l.status() === 'live' && !l.truncated(),
    ),
  );

  protected readonly machinePhases = computed(() => {
    const m = new Map<string, number>();
    for (const x of this.inv.machines.items()) {
      const p = x.status?.phase || 'Unknown';
      m.set(p, (m.get(p) ?? 0) + 1);
    }
    return [...m.entries()]
      .map(([phase, count]) => ({ phase, count }))
      .sort((a, b) => b.count - a.count);
  });
}
