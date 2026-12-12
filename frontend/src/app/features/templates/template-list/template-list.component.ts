import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { RESOURCE_CLIENT } from '../../../core/api';
import { InventoryStore } from '../../../core/inventory.store';
import type { Beskar7MachineTemplate } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { NamespaceService } from '../../../core/namespace.service';
import { AgePipe } from '../../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { machinesFrom, templateRow, templateSearch } from '../template-view';
import { MoreRowsComponent, RowWindow } from '../../../shared/row-window';

/** Beskar7MachineTemplates in the selected namespace, with the machines made from each. */
@Component({
  selector: 'app-template-list',
  imports: [MoreRowsComponent, RouterLink, AgePipe, DatePipe, LiveIndicatorComponent],
  templateUrl: './template-list.component.html',
  styleUrl: './template-list.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TemplateListComponent {
  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly inventory = inject(InventoryStore);
  protected readonly ns = inject(NamespaceService);
  protected readonly templates = liveList<Beskar7MachineTemplate>(Kinds.Beskar7MachineTemplate, {
    namespace: () => this.ns.selected(),
  });

  protected readonly text = signal('');
  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canCreate = signal<boolean | null>(null);
  private accessKey = '';

  protected readonly rows = computed(() => {
    const machines = this.inventory.machines.items();
    return this.templates
      .items()
      .map((t) => ({ ...templateRow(t), machines: machinesFrom(t, machines).length }))
      .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
  });
  protected readonly visible = computed(() =>
    this.rows().filter((r) => templateSearch(r, this.text())),
  );
  protected readonly shown = new RowWindow(this.visible);
  protected readonly allNamespaces = computed(() => this.ns.selected() === '');
  /** Counts are shown only from a complete, current machine list (else 0 would read as unused). */
  protected readonly countsKnown = computed(() => {
    const m = this.inventory.machines;
    return (m.status() === 'live' || m.status() === 'reconnecting') && !m.truncated();
  });

  constructor() {
    effect(() => {
      const namespace = this.ns.selected();
      untracked(() => void this.checkAccess(namespace));
    });
  }

  private async checkAccess(namespace: string): Promise<void> {
    this.accessKey = namespace;
    this.canCreate.set(null);
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.Beskar7MachineTemplate, namespace, verb: 'create' }],
      });
      if (this.accessKey === namespace) {
        this.canCreate.set(res.results[0]?.allowed ?? false);
      }
    } catch {
      if (this.accessKey === namespace) {
        this.canCreate.set(null);
      }
    }
  }

  protected onText(e: Event): void {
    this.text.set((e.target as HTMLInputElement).value);
  }
}
