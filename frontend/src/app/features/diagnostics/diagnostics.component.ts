import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import { NamespaceService } from '../../core/namespace.service';
import { EventsPanelComponent } from './events-panel.component';
import { ProblemsPanelComponent } from './problems-panel.component';

type Tab = 'problems' | 'events';

/** What needs attention, and the events Kubernetes still holds. */
@Component({
  selector: 'app-diagnostics',
  imports: [EventsPanelComponent, ProblemsPanelComponent],
  template: `
    <section class="page">
      <header class="page-head">
        <div>
          <h1>Diagnostics</h1>
          <p>
            What hosts, machines and clusters report as wrong or held up, in
            {{ ns.selected() || 'all namespaces' }}.
          </p>
        </div>
      </header>
      <div
        class="b7-tabs"
        role="tablist"
        tabindex="-1"
        aria-label="Diagnostics"
        (keydown)="onTabKey($event)"
      >
        @for (t of tabs; track t.id) {
          <button
            type="button"
            class="b7-tab"
            role="tab"
            [id]="'tab-' + t.id"
            [attr.aria-selected]="tab() === t.id"
            [attr.aria-controls]="tab() === t.id ? 'panel-' + t.id : null"
            [attr.tabindex]="tab() === t.id ? 0 : -1"
            (click)="tab.set(t.id)"
          >
            {{ t.label }}
          </button>
        }
      </div>
      <div
        role="tabpanel"
        tabindex="0"
        [id]="'panel-' + tab()"
        [attr.aria-labelledby]="'tab-' + tab()"
      >
        @if (tab() === 'problems') {
          <app-problems-panel />
        } @else {
          <app-events-panel />
        }
      </div>
    </section>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiagnosticsComponent {
  protected readonly ns = inject(NamespaceService);
  protected readonly tab = signal<Tab>('problems');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'problems', label: 'Problems' },
    { id: 'events', label: 'Events' },
  ];

  protected onTabKey(e: KeyboardEvent): void {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
      return;
    }
    e.preventDefault();
    // Two tabs: either arrow reaches the other one.
    const next: Tab =
      e.key === 'Home'
        ? 'problems'
        : e.key === 'End'
          ? 'events'
          : this.tab() === 'problems'
            ? 'events'
            : 'problems';
    this.tab.set(next);
    (e.currentTarget as HTMLElement).querySelector<HTMLElement>(`#tab-${next}`)?.focus();
  }
}
