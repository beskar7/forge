import { Injectable, NgZone, OnDestroy, inject, signal } from '@angular/core';

/**
 * A coarse shared clock so relative times ("45s", "3m") keep moving without
 * each component running its own timer. Ticks every 10 seconds.
 */
@Injectable({ providedIn: 'root' })
export class ClockService implements OnDestroy {
  private readonly tick = signal(Date.now());
  readonly now = this.tick.asReadonly();
  // Outside the zone so the app can still become stable (tests, e2e); the
  // signal write schedules change detection by itself.
  private readonly timer = inject(NgZone).runOutsideAngular(() =>
    setInterval(() => this.tick.set(Date.now()), 10_000),
  );

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }
}
