import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';

import { SYSTEM_CLIENT, describeError } from '../../../core/api';
import type {
  ComponentNamespace,
  GetControllerLogResponse,
} from '../../../gen/forge/v1alpha1/system_pb';
import { controllers, localTime, logRow, matches, remarks } from './log-view';

/** Longer than the gateway's own limits for finding and reading a log. */
const TIMEOUT_MS = 60_000;
const HEALTH_TIMEOUT_MS = 20_000;
/**
 * One user reads one log at a time. The gateway needs a moment to notice that
 * a read was given up, so the next one may come too early.
 */
const BUSY_RETRIES = 4;
const BUSY_WAIT_MS = 750;

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** The newest lines a controller logged (ADR-0027). */
@Component({
  selector: 'app-logs',
  imports: [RouterLink],
  templateUrl: './logs.component.html',
  styleUrl: './logs.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LogsComponent {
  private readonly client = inject(SYSTEM_CLIENT);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly box = viewChild<ElementRef<HTMLElement>>('box');

  protected readonly lineCounts = [100, 500, 1000, 2000];

  protected readonly namespaces = signal<ComponentNamespace[] | null>(null);
  protected readonly findError = signal<string | null>(null);
  /** Said when the Pod of the address is gone. */
  protected readonly replaced = signal('');

  protected readonly selected = signal('');
  protected readonly pod = signal('');
  protected readonly previous = signal(false);
  protected readonly count = signal(500);
  protected readonly filter = signal('');

  protected readonly result = signal<GetControllerLogResponse | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly loading = signal(false);
  private running: AbortController | null = null;
  private readonly gone = new AbortController();

  protected readonly controllers = computed(() => controllers(this.namespaces() ?? []));
  protected readonly controller = computed(() =>
    this.controllers().find((c) => c.id === this.selected()),
  );
  protected readonly refused = computed(() =>
    (this.namespaces() ?? []).some((n) => n.logsForbidden || n.forbidden),
  );
  private readonly all = computed(() => (this.result()?.lines ?? []).map(logRow));
  protected readonly rows = computed(() => {
    const f = this.filter().trim().toLowerCase();
    return f ? this.all().filter((r) => matches(r, f)) : this.all();
  });
  protected readonly total = computed(() => this.all().length);
  private readonly wanted = signal(0);
  protected readonly remarks = computed(() => {
    const r = this.result();
    return r ? remarks(r, this.wanted()) : [];
  });
  protected readonly readAt = computed(() => {
    const at = this.result()?.readAt;
    return at ? localTime(new Date(Number(at) * 1000).toISOString()).slice(0, 19) : '';
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.gone.abort();
      this.running?.abort();
    });
    void this.find();
  }

  /** Looks up the controllers, then reads the log the address names. */
  protected async find(): Promise<void> {
    this.findError.set(null);
    try {
      const res = await this.client.getComponentHealth(
        {},
        { timeoutMs: HEALTH_TIMEOUT_MS, signal: this.gone.signal },
      );
      if (this.gone.signal.aborted) {
        return; // Choosing a Pod would lead back here and open its log.
      }
      this.namespaces.set(res.namespaces);
    } catch (err) {
      if (!this.gone.signal.aborted) {
        this.findError.set(describeError(err));
      }
      return;
    }
    const q = this.route.snapshot.queryParamMap;
    const id = this.selected() || `${q.get('namespace')}/${q.get('deployment')}`;
    const c = this.controllers().find((x) => x.id === id) ?? this.controllers()[0];
    if (!c) {
      return;
    }
    const pod = c.id === id ? this.pod() || q.get('pod') || '' : '';
    this.selected.set(c.id);
    this.choosePod(c.pods.includes(pod) ? pod : (c.pods[0] ?? ''));
    this.replaced.set(pod && !c.pods.includes(pod) ? pod : '');
  }

  protected onController(e: Event): void {
    this.selected.set((e.target as HTMLSelectElement).value);
    this.replaced.set('');
    this.choosePod(this.controller()?.pods[0] ?? '');
  }

  protected onPod(e: Event): void {
    this.replaced.set('');
    this.choosePod((e.target as HTMLSelectElement).value);
  }

  private choosePod(pod: string): void {
    this.pod.set(pod);
    this.previous.set(false);
    const c = this.controller();
    // The address can be reloaded and shared.
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { namespace: c?.namespace, deployment: c?.deployment, pod: pod || null },
      replaceUrl: true,
    });
    void this.read();
  }

  protected onPrevious(e: Event): void {
    this.previous.set((e.target as HTMLSelectElement).value === 'previous');
    void this.read();
  }

  protected onCount(e: Event): void {
    this.count.set(Number((e.target as HTMLSelectElement).value));
    void this.read();
  }

  protected onFilter(e: Event): void {
    this.filter.set((e.target as HTMLInputElement).value);
  }

  protected async read(): Promise<void> {
    this.running?.abort();
    this.result.set(null);
    this.error.set(null);
    const c = this.controller();
    const pod = this.pod();
    if (!c || !pod) {
      this.loading.set(false);
      return;
    }
    const run = new AbortController();
    this.running = run;
    this.loading.set(true);
    const lines = this.count();
    const req = {
      namespace: c.namespace,
      deployment: c.deployment,
      pod,
      previous: this.previous(),
      lines,
    };
    try {
      for (let i = 0; ; i++) {
        try {
          const res = await this.client.getControllerLog(req, {
            signal: run.signal,
            timeoutMs: TIMEOUT_MS,
          });
          if (!run.signal.aborted) {
            this.wanted.set(lines);
            this.result.set(res);
            this.toEnd();
          }
          return;
        } catch (err) {
          const busy = err instanceof ConnectError && err.code === Code.ResourceExhausted;
          if (run.signal.aborted) {
            return;
          }
          if (!busy) {
            this.error.set(describeError(err));
            return;
          }
          if (i >= BUSY_RETRIES) {
            this.error.set(
              'Too many logs are being read at the moment, here or by others. Try again shortly.',
            );
            return;
          }
          await wait(BUSY_WAIT_MS);
          if (run.signal.aborted) {
            return;
          }
        }
      }
    } finally {
      if (this.running === run) {
        this.running = null;
        this.loading.set(false);
      }
    }
  }

  /** The newest lines are at the end. */
  private toEnd(): void {
    afterNextRender(
      () => {
        const el = this.box()?.nativeElement;
        if (el) {
          el.scrollTop = el.scrollHeight;
        }
      },
      { injector: this.injector },
    );
  }
}
