import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { RESOURCE_CLIENT } from '../../../core/api';
import type { PhysicalHostPool } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { PoolsAvailabilityComponent } from '../../../shared/pools-availability/pools-availability.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { poolRow } from '../pool-view';
import { MoreRowsComponent, RowWindow } from '../../../shared/row-window';

/** PhysicalHostPools are cluster-scoped, so the namespace filter does not apply. */
@Component({
  selector: 'app-pool-list',
  imports: [
    MoreRowsComponent,
    RouterLink,
    AgePipe,
    DatePipe,
    LiveIndicatorComponent,
    PoolsAvailabilityComponent,
    StatusPlateComponent,
  ],
  templateUrl: './pool-list.component.html',
  styleUrl: './pool-list.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PoolListComponent {
  private readonly resources = inject(RESOURCE_CLIENT);

  protected readonly pools = liveList<PhysicalHostPool>(Kinds.PhysicalHostPool, {});
  protected readonly rows = computed(() =>
    this.pools
      .items()
      .map(poolRow)
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  protected readonly shown = new RowWindow(this.rows);
  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canCreate = signal<boolean | null>(null);

  constructor() {
    void this.checkAccess();
  }

  private async checkAccess(): Promise<void> {
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.PhysicalHostPool, verb: 'create' }],
      });
      this.canCreate.set(res.results[0]?.allowed ?? false);
    } catch {
      this.canCreate.set(null);
    }
  }
}
