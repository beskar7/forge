import { Injectable, OnDestroy, signal } from '@angular/core';

/**
 * A coarse shared clock so relative times ("45s", "3m") keep moving without
 * each component running its own timer. Ticks every 10 seconds.
 */
@Injectable({ providedIn: 'root' })
export class ClockService implements OnDestroy {
  private readonly tick = signal(Date.now());
  readonly now = this.tick.asReadonly();
  private readonly timer = setInterval(() => this.tick.set(Date.now()), 10_000);

  ngOnDestroy(): void {
    clearInterval(this.timer);
  }
}
