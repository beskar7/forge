import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import type { LiveStatus } from '../core/live-list';
import type { Tone } from './tone';
import { StatusPlateComponent } from './status-plate.component';

/** Shows whether a list is live, reconnecting (stale) or failed. */
@Component({
  selector: 'app-live-indicator',
  imports: [StatusPlateComponent],
  templateUrl: './live-indicator.component.html',
  styleUrl: './live-indicator.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LiveIndicatorComponent {
  readonly status = input.required<LiveStatus>();
  readonly error = input<string | null>(null);

  protected readonly label = computed(() => {
    switch (this.status()) {
      case 'live':
        return 'Live';
      case 'loading':
        return 'Loading';
      case 'reconnecting':
        return 'Reconnecting (data may be stale)';
      default:
        return 'Disconnected';
    }
  });

  protected readonly tone = computed<Tone>(() => {
    switch (this.status()) {
      case 'live':
        return 'ready';
      case 'loading':
        return 'progress';
      case 'reconnecting':
        return 'warning';
      default:
        return 'error';
    }
  });
}
