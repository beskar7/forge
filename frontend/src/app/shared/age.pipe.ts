import { Pipe, PipeTransform, inject } from '@angular/core';

import { ClockService } from './clock.service';

/** Kubernetes-style age: 45s, 12m, 3h, 5d, 2y. Missing timestamps render as an em-free dash. */
export function formatAge(ts: string | undefined | null, now: number = Date.now()): string {
  if (!ts) {
    return '-';
  }
  const t = Date.parse(ts);
  if (Number.isNaN(t)) {
    return '-';
  }
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 120) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 120) {
    return `${m}m`;
  }
  const h = Math.floor(m / 60);
  if (h < 48) {
    return `${h}h`;
  }
  const d = Math.floor(h / 24);
  if (d < 730) {
    return `${d}d`;
  }
  return `${Math.floor(d / 365)}y`;
}

/**
 * Impure so it re-evaluates as the shared clock advances; reading the clock
 * signal also marks OnPush views for refresh on each tick.
 */
@Pipe({ name: 'age', pure: false })
export class AgePipe implements PipeTransform {
  private readonly clock = inject(ClockService);

  transform(ts: string | undefined | null): string {
    return formatAge(ts, this.clock.now());
  }
}
