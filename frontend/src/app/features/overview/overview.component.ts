import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';

import { CapabilitiesService } from '../../core/capabilities.service';
import { InventoryStore } from '../../core/inventory.store';
import { NamespaceService } from '../../core/namespace.service';
import { AgePipe } from '../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../shared/live-indicator.component';
import { StatusPlateComponent } from '../../shared/status-plate.component';
import { toneOf } from '../../shared/tone';
import { countByState, hostRow } from '../hosts/host-view';

/** Fleet summary: host states, attention items and workload counts. */
@Component({
  selector: 'app-overview',
  imports: [RouterLink, AgePipe, LiveIndicatorComponent, StatusPlateComponent],
  templateUrl: './overview.component.html',
  styleUrl: './overview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class OverviewComponent {
  protected readonly inv = inject(InventoryStore);
  protected readonly ns = inject(NamespaceService);
  protected readonly caps = inject(CapabilitiesService);

  protected readonly hostRows = computed(() => this.inv.hosts.items().map(hostRow));
  protected readonly hostStates = computed(() => countByState(this.hostRows()));

  protected readonly claimed = computed(() => this.hostRows().filter((r) => !!r.consumer).length);
  protected readonly available = computed(
    () => this.hostRows().filter((r) => !r.consumer && toneOf(r.state) === 'idle').length,
  );

  /** Hosts in an error tone or reporting an error message, worst first. */
  protected readonly attention = computed(() =>
    this.hostRows()
      .filter((r) => r.error || toneOf(r.state) === 'error' || toneOf(r.state) === 'unknown')
      .slice(0, 10),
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
