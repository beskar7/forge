import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { InventoryStore } from '../../../core/inventory.store';
import { NamespaceService } from '../../../core/namespace.service';
import { AgePipe } from '../../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { type CapiCluster, clusterRow, clusterSearch } from '../cluster-view';
import { MoreRowsComponent, RowWindow } from '../../../shared/row-window';

/**
 * Cluster API Clusters in the selected namespace. Clusters on Beskar7
 * infrastructure link to their topology; clusters of other providers are
 * listed so the inventory is complete, and marked as such.
 */
@Component({
  selector: 'app-cluster-list',
  imports: [
    MoreRowsComponent,
    RouterLink,
    AgePipe,
    DatePipe,
    LiveIndicatorComponent,
    StatusPlateComponent,
  ],
  templateUrl: './cluster-list.component.html',
  styleUrl: './cluster-list.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ClusterListComponent {
  protected readonly clusters = inject(InventoryStore).clusters;
  protected readonly ns = inject(NamespaceService);

  protected readonly text = signal('');
  protected readonly onlyBeskar7 = signal(false);

  protected readonly rows = computed(() =>
    (this.clusters.items() as CapiCluster[])
      .map(clusterRow)
      .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)),
  );
  protected readonly visible = computed(() =>
    this.rows().filter((r) => clusterSearch(r, this.text()) && (!this.onlyBeskar7() || r.beskar7)),
  );
  protected readonly shown = new RowWindow(this.visible);
  protected readonly allNamespaces = computed(() => this.ns.selected() === '');

  protected onText(e: Event): void {
    this.text.set((e.target as HTMLInputElement).value);
  }

  protected onBeskar7(e: Event): void {
    this.onlyBeskar7.set((e.target as HTMLInputElement).checked);
  }

  protected clearFilters(): void {
    this.text.set('');
    this.onlyBeskar7.set(false);
  }
}
