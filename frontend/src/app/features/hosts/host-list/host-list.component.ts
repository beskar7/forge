import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { InventoryStore } from '../../../core/inventory.store';
import { NamespaceService } from '../../../core/namespace.service';
import { AgePipe } from '../../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { MoreRowsComponent, RowWindow } from '../../../shared/row-window';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { type HostSortKey, hostRow, hostStates, queryHosts } from '../host-view';

@Component({
  selector: 'app-host-list',
  imports: [
    MoreRowsComponent,
    RouterLink,
    AgePipe,
    DatePipe,
    DecimalPipe,
    LiveIndicatorComponent,
    StatusPlateComponent,
  ],
  templateUrl: './host-list.component.html',
  styleUrl: './host-list.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HostListComponent {
  protected readonly hosts = inject(InventoryStore).hosts;
  protected readonly ns = inject(NamespaceService);

  protected readonly text = signal('');
  protected readonly state = signal('');
  protected readonly sort = signal<HostSortKey>('name');
  protected readonly descending = signal(false);

  protected readonly rows = computed(() => this.hosts.items().map(hostRow));
  protected readonly states = computed(() => hostStates(this.rows()));
  protected readonly visible = computed(() =>
    queryHosts(this.rows(), {
      text: this.text(),
      state: this.state(),
      sort: this.sort(),
      descending: this.descending(),
    }),
  );
  protected readonly shown = new RowWindow(this.visible);
  protected readonly allNamespaces = computed(() => this.ns.selected() === '');

  protected readonly columns: { key: HostSortKey; label: string; num?: boolean }[] = [
    { key: 'name', label: 'Name' },
    { key: 'namespace', label: 'Namespace' },
    { key: 'state', label: 'State' },
    { key: 'cores', label: 'Cores', num: true },
    { key: 'memoryGiB', label: 'Memory (GiB)', num: true },
    { key: 'diskGB', label: 'Disk (GB)', num: true },
    { key: 'created', label: 'Age' },
  ];

  protected sortBy(key: HostSortKey): void {
    if (this.sort() === key) {
      this.descending.update((d) => !d);
    } else {
      this.sort.set(key);
      this.descending.set(false);
    }
  }

  protected ariaSort(key: HostSortKey): 'ascending' | 'descending' | 'none' {
    if (this.sort() !== key) {
      return 'none';
    }
    return this.descending() ? 'descending' : 'ascending';
  }

  protected onText(e: Event): void {
    this.text.set((e.target as HTMLInputElement).value);
  }

  protected onState(e: Event): void {
    this.state.set((e.target as HTMLSelectElement).value);
  }

  protected clearFilters(): void {
    this.text.set('');
    this.state.set('');
  }
}
