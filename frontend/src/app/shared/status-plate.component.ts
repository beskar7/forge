import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { toneOf, type Tone } from './tone';

/**
 * The Beskar7 status plate: a diamond in the state colour followed by the
 * exact API state name. Only the progress tone pulses (and not under reduced
 * motion, which the design system handles).
 */
@Component({
  selector: 'app-status-plate',
  templateUrl: './status-plate.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StatusPlateComponent {
  readonly label = input<string | undefined>('');
  /** Explicit tone; derived from the label when omitted. */
  readonly tone = input<Tone | undefined>(undefined);

  protected readonly resolvedTone = computed(() => this.tone() ?? toneOf(this.label()));
  protected readonly pulse = computed(() => this.resolvedTone() === 'progress');
}
