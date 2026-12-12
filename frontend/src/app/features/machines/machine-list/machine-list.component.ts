import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { InventoryStore } from '../../../core/inventory.store';
import { NamespaceService } from '../../../core/namespace.service';
import { AgePipe } from '../../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { MoreRowsComponent, RowWindow } from '../../../shared/row-window';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { machineRow, machineSearch } from '../machine-view';

/**
 * Beskar7Machines in the selected namespace. Cluster API creates them from
 * a Beskar7MachineTemplate; Forge shows them and their hosts, and does not
 * create them.
 */
@Component({
  selector: 'app-machine-list',
  imports: [
    MoreRowsComponent,
    RouterLink,
    AgePipe,
    DatePipe,
    LiveIndicatorComponent,
    StatusPlateComponent,
  ],
  templateUrl: './machine-list.component.html',
  styleUrl: './machine-list.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MachineListComponent {
  protected readonly machines = inject(InventoryStore).machines;
  protected readonly ns = inject(NamespaceService);

  protected readonly text = signal('');
  protected readonly phase = signal('');

  protected readonly rows = computed(() =>
    this.machines
      .items()
      .map(machineRow)
      .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)),
  );
  /** Phases present, plus the selected one so the filter never hides its own value. */
  protected readonly phases = computed(() =>
    [
      ...new Set([
        ...this.rows().map((r) => r.phase || 'Not reported'),
        ...(this.phase() ? [this.phase()] : []),
      ]),
    ].sort(),
  );
  protected readonly visible = computed(() =>
    this.rows().filter(
      (r) =>
        machineSearch(r, this.text()) &&
        (!this.phase() || (r.phase || 'Not reported') === this.phase()),
    ),
  );
  protected readonly shown = new RowWindow(this.visible);
  protected readonly allNamespaces = computed(() => this.ns.selected() === '');

  protected onText(e: Event): void {
    this.text.set((e.target as HTMLInputElement).value);
  }

  protected onPhase(e: Event): void {
    this.phase.set((e.target as HTMLSelectElement).value);
  }

  protected clearFilters(): void {
    this.text.set('');
    this.phase.set('');
  }
}
