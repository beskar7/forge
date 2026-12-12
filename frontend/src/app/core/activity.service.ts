import { DOCUMENT, Injectable, NgZone, inject } from '@angular/core';

import { SYSTEM_CLIENT } from './api';
import { SessionService } from './session.service';

/**
 * Screen readers, voice control and dictation may cause only click or input.
 * Not focusin: a script that moves the focus causes it too.
 */
const INPUT = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'click', 'input'] as const;

/** At most one report in this time. */
const INTERVAL_MS = 60_000;
const TIMEOUT_MS = 20_000;

/**
 * Reports user input to the gateway. Only these reports restart the idle
 * timer, so an open tab does not keep an unattended session alive (ADR-0005).
 */
@Injectable({ providedIn: 'root' })
export class ActivityService {
  private readonly client = inject(SYSTEM_CLIENT);
  private readonly session = inject(SessionService);
  private readonly zone = inject(NgZone);
  private readonly doc = inject(DOCUMENT);

  private lastReport = -Infinity;
  private lastInput = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Watches for input until the returned function is called. */
  start(): () => void {
    const listener = (e: Event) => {
      if (e.isTrusted) {
        this.record();
      }
    };
    const opts = { passive: true, capture: true };
    // Without change detection for each event.
    this.zone.runOutsideAngular(() => {
      INPUT.forEach((t) => this.doc.addEventListener(t, listener, opts));
    });
    return () => {
      INPUT.forEach((t) => this.doc.removeEventListener(t, listener, opts));
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
  }

  /** Reports now, or once the interval since the last report has passed. */
  record(): void {
    this.lastInput = Date.now();
    if (this.timer) {
      return;
    }
    // At most the interval: the clock may have been set back.
    const wait = Math.min(INTERVAL_MS, this.lastReport + INTERVAL_MS - Date.now());
    if (wait <= 0) {
      this.report();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      // Older input means that the computer slept since.
      if (Date.now() - this.lastInput < 2 * INTERVAL_MS) {
        this.report();
      }
    }, wait);
  }

  private report(): void {
    if (!this.session.authenticated()) {
      return;
    }
    this.lastReport = Date.now();
    // A failed report is not repeated: the next input sends a new one.
    this.client
      .getSession({}, { headers: { 'X-Forge-Activity': '1' }, timeoutMs: TIMEOUT_MS })
      .catch(() => undefined);
  }
}
