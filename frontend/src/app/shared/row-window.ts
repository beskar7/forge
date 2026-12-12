import {
  ChangeDetectionStrategy,
  Component,
  type Signal,
  computed,
  input,
  signal,
} from '@angular/core';

/** Rows a table builds at first, and adds at a time. */
export const ROW_STEP = 200;

/**
 * The first rows of a long list. Building a thousand rows blocks the page on
 * every filter, sort and change, and nobody reads that many: search and sort
 * work on all of them.
 */
export class RowWindow<T> {
  private readonly limit = signal(ROW_STEP);
  readonly rows: Signal<T[]>;
  readonly total: Signal<number>;

  constructor(all: () => T[]) {
    this.rows = computed(() => all().slice(0, this.limit()));
    this.total = computed(() => all().length);
  }

  more(): void {
    this.limit.update((n) => n + ROW_STEP);
  }
}

/** Below a table: how many rows it leaves out, and a button for more. */
@Component({
  selector: 'app-more-rows',
  template: `
    @if (window().total() > window().rows().length) {
      <p class="dim">
        Showing the first {{ window().rows().length }} of {{ window().total() }}.
        <button type="button" class="b7-btn b7-btn--ghost b7-btn--sm" (click)="window().more()">
          Show more
        </button>
      </p>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MoreRowsComponent {
  readonly window = input.required<RowWindow<unknown>>();
}
