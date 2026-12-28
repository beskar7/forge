import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import { NamespaceService } from '../../core/namespace.service';
import { ControllerNoticeComponent } from '../../shared/controller-notice.component';
import { ComponentsPanelComponent } from './components-panel.component';
import { EventsPanelComponent } from './events-panel.component';
import { ExportComponent } from './export/export.component';
import { MetricsPanelComponent } from './metrics-panel.component';
import { ProblemsPanelComponent } from './problems-panel.component';

type Tab = 'problems' | 'events' | 'components' | 'metrics';

/** What needs attention, recent events, and what the controllers do. */
@Component({
  selector: 'app-diagnostics',
  imports: [
    ComponentsPanelComponent,
    ControllerNoticeComponent,
    EventsPanelComponent,
    ExportComponent,
    MetricsPanelComponent,
    ProblemsPanelComponent,
  ],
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
        <button type="button" class="b7-btn b7-btn--secondary" (click)="export.open()">
          Export…
        </button>
      </header>
      <app-diagnostic-export #export />
      <app-controller-notice />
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
        } @else if (tab() === 'events') {
          <app-events-panel />
        } @else if (tab() === 'components') {
          <app-components-panel />
        } @else {
          <app-metrics-panel />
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
    { id: 'components', label: 'Components' },
    { id: 'metrics', label: 'Metrics' },
  ];

  protected onTabKey(e: KeyboardEvent): void {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
      return;
    }
    e.preventDefault();
    const ids = this.tabs.map((t) => t.id);
    const at = ids.indexOf(this.tab());
    const next =
      e.key === 'Home'
        ? ids[0]
        : e.key === 'End'
          ? ids[ids.length - 1]
          : ids[(at + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
    this.tab.set(next);
    (e.currentTarget as HTMLElement).querySelector<HTMLElement>(`#tab-${next}`)?.focus();
  }
}
