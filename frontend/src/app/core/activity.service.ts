import { DOCUMENT, Injectable, NgZone, inject } from '@angular/core';

const INPUT = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

/** Knows whether the user did something since the gateway last heard of it. */
@Injectable({ providedIn: 'root' })
export class ActivityService {
  /** Counts user input; 0 before the first. */
  private input = 0;
  private known = 0;

  constructor() {
    const doc = inject(DOCUMENT);
    // For the page's lifetime, and without change detection for each event.
    inject(NgZone).runOutsideAngular(() => {
      for (const type of INPUT) {
        doc.addEventListener(type, (e) => e.isTrusted && this.record(), {
          passive: true,
          capture: true,
        });
      }
    });
  }

  record(): void {
    this.input++;
  }

  /** The latest input the gateway does not know of, or 0. */
  unreported(): number {
    return this.input > this.known ? this.input : 0;
  }

  /** The gateway answered a request that carried this input. */
  reported(input: number): void {
    this.known = Math.max(this.known, input);
  }
}
