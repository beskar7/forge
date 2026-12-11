import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { AgePipe } from '../age.pipe';
import type { Tone } from '../tone';
import { StatusPlateComponent } from '../status-plate.component';
import type { LifecycleStep, StepState } from './lifecycle';

const TONE: Record<StepState, Tone> = {
  done: 'ready',
  current: 'progress',
  failed: 'error',
  skipped: 'idle',
  pending: 'unknown',
};
const LABEL: Record<StepState, string> = {
  done: 'Done',
  current: 'In progress',
  failed: 'Failed',
  skipped: 'Skipped',
  pending: 'Not reached',
};

/** An ordered list of lifecycle steps with state, recorded time and detail. */
@Component({
  selector: 'app-lifecycle',
  imports: [AgePipe, DatePipe, StatusPlateComponent],
  templateUrl: './lifecycle.component.html',
  styleUrl: './lifecycle.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LifecycleComponent {
  readonly steps = input<LifecycleStep[]>([]);
  /** Accessible name of the list. */
  readonly label = input('Provisioning steps');

  protected tone(s: StepState): Tone {
    return TONE[s];
  }

  protected stateLabel(s: StepState): string {
    return LABEL[s];
  }
}
