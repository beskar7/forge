import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';

import { SYSTEM_CLIENT, describeError } from '../../core/api';
import {
  type GetMetricsResponse,
  GetMetricsRequest_Window as Window,
} from '../../gen/forge/v1alpha1/system_pb';
import { AgePipe } from '../../shared/age.pipe';
import { isoTime } from './component-view';
import { metricGroups } from './metric-view';

const REFRESH_MS = 60_000;
/** Longer than the gateway's own limit. */
const TIMEOUT_MS = 20_000;

/** What the Beskar7 controllers did, from the configured Prometheus (ADR-0018). */
@Component({
  selector: 'app-metrics-panel',
  imports: [AgePipe, DatePipe],
  templateUrl: './metrics-panel.component.html',
  styleUrl: './metrics-panel.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MetricsPanelComponent {
  private readonly client = inject(SYSTEM_CLIENT);

  protected readonly windows = [
    { id: Window.HOUR, label: 'Last hour' },
    { id: Window.DAY, label: 'Last 24 hours' },
    { id: Window.WEEK, label: 'Last 7 days' },
  ];
  protected readonly window = signal(Window.DAY);
  protected readonly data = signal<GetMetricsResponse | null>(null);
  protected readonly readAt = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly refused = signal(false);
  protected readonly loading = signal(false);
  protected readonly time = isoTime;
  protected readonly groups = computed(() => {
    const d = this.data();
    return d ? metricGroups(d) : [];
  });

  /** Tells the answer to the latest request from earlier ones. */
  private latest = 0;

  constructor() {
    void this.load();
    const timer = setInterval(() => {
      if (!this.loading()) {
        void this.load();
      }
    }, REFRESH_MS);
    inject(DestroyRef).onDestroy(() => {
      this.latest = -1;
      clearInterval(timer);
    });
  }

  protected select(event: Event): void {
    this.window.set(Number((event.target as HTMLSelectElement).value));
    // Numbers of another period must not stand under the new one.
    this.data.set(null);
    void this.load();
  }

  protected async load(): Promise<void> {
    const request = ++this.latest;
    this.loading.set(true);
    try {
      const res = await this.client.getMetrics(
        { window: this.window() },
        { timeoutMs: TIMEOUT_MS },
      );
      if (request === this.latest) {
        this.data.set(res);
        this.readAt.set(new Date().toISOString());
        this.error.set(null);
        this.refused.set(false);
      }
    } catch (err) {
      if (request === this.latest) {
        this.error.set(describeError(err));
        const refused = err instanceof ConnectError && err.code === Code.PermissionDenied;
        this.refused.set(refused);
        if (refused) {
          this.data.set(null);
        }
      }
    } finally {
      if (request === this.latest) {
        this.loading.set(false);
      }
    }
  }
}
