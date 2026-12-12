import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import type { KubeEvent } from '../../core/k8s';
import { Kinds } from '../../core/kinds';
import { liveList } from '../../core/live-list';
import { NamespaceService } from '../../core/namespace.service';
import { AgePipe } from '../../shared/age.pipe';
import { LiveIndicatorComponent } from '../../shared/live-indicator.component';
import { StatusPlateComponent } from '../../shared/status-plate.component';
import { queryEvents } from './event-view';

/** Rows rendered at once; the rest is reached by narrowing the search. */
const MAX_ROWS = 500;

@Component({
  selector: 'app-events-panel',
  imports: [AgePipe, DatePipe, LiveIndicatorComponent, RouterLink, StatusPlateComponent],
  templateUrl: './events-panel.component.html',
  styleUrl: './events-panel.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class EventsPanelComponent {
  private readonly ns = inject(NamespaceService);

  protected readonly text = signal('');
  protected readonly type = signal('');
  protected readonly all = signal(false);

  protected readonly events = liveList<KubeEvent>(Kinds.Event, {
    namespace: () => this.ns.selected(),
    // Filtered by the API server: most events are Normal.
    fieldSelector: () => (this.type() ? `type=${this.type()}` : ''),
  });

  private readonly matching = computed(() =>
    queryEvents(this.events.items(), { text: this.text(), all: this.all() }),
  );
  protected readonly rows = computed(() => this.matching().slice(0, MAX_ROWS));
  protected readonly total = computed(() => this.matching().length);

  protected onText(event: Event): void {
    this.text.set((event.target as HTMLInputElement).value);
  }

  protected onType(event: Event): void {
    this.type.set((event.target as HTMLSelectElement).value);
  }

  protected onAll(event: Event): void {
    this.all.set((event.target as HTMLInputElement).checked);
  }
}
