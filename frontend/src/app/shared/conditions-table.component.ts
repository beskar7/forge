import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { DatePipe } from '@angular/common';

import type { Condition } from '../core/k8s';
import { AgePipe } from './age.pipe';
import { StatusPlateComponent } from './status-plate.component';
import { conditionTone } from './tone';

@Component({
  selector: 'app-conditions-table',
  imports: [AgePipe, DatePipe, StatusPlateComponent],
  templateUrl: './conditions-table.component.html',
  styleUrl: './conditions-table.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConditionsTableComponent {
  readonly conditions = input<Condition[]>([]);
  /** Names the table where a page shows several. */
  readonly label = input('Conditions');

  protected tone(status: string) {
    return conditionTone(status);
  }
}
