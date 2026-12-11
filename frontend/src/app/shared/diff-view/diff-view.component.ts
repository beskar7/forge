import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { DiffItem } from '../line-diff';

/** A line diff as a focusable, screen-reader-labelled code region. */
@Component({
  selector: 'app-diff-view',
  templateUrl: './diff-view.component.html',
  styleUrl: './diff-view.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DiffViewComponent {
  readonly diff = input.required<DiffItem[]>();
  readonly label = input('Changes, as a diff');
}
