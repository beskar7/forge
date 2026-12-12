import { DOCUMENT, Injectable, inject } from '@angular/core';

/** A tab hidden for less than this keeps its streams: switching back is common. */
export const AWAY_AFTER_MS = 30_000;

/**
 * Tells whether this tab has been out of sight for a while. Live lists then
 * close their streams: nobody is looking, and over HTTP/1.1 the streams of
 * two or three tabs take all connections a browser opens to one host.
 */
@Injectable({ providedIn: 'root' })
export class TabVisibility {
  private readonly doc = inject(DOCUMENT);
  private readonly listeners = new Set<(away: boolean) => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private isAway = false;

  constructor() {
    this.doc.addEventListener('visibilitychange', () => this.check());
    this.check();
  }

  get away(): boolean {
    return this.isAway;
  }

  /** Calls listener on every change; returns a function that stops that. */
  onChange(listener: (away: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves once somebody can see the tab, or when signal aborts. */
  back(signal: AbortSignal): Promise<void> {
    if (!this.isAway || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        stop();
        signal.removeEventListener('abort', done);
        resolve();
      };
      const stop = this.onChange((away) => {
        if (!away) {
          done();
        }
      });
      signal.addEventListener('abort', done);
    });
  }

  private check(): void {
    clearTimeout(this.timer);
    if (this.doc.visibilityState === 'hidden') {
      this.timer = setTimeout(() => this.set(true), AWAY_AFTER_MS);
    } else {
      this.set(false);
    }
  }

  private set(away: boolean): void {
    if (this.isAway !== away) {
      this.isAway = away;
      for (const l of [...this.listeners]) {
        l(away);
      }
    }
  }
}
