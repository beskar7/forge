import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { SYSTEM_CLIENT, describeError } from '../../core/api';
import { CapabilitiesService } from '../../core/capabilities.service';
import { type ComponentNamespace } from '../../gen/forge/v1alpha1/system_pb';
import { AgePipe } from '../../shared/age.pipe';
import { StatusPlateComponent } from '../../shared/status-plate.component';
import { componentTitle, isoTime, podState, stateView } from './component-view';

const REFRESH_MS = 30_000;
/** Longer than the gateway's own limit for reading the cluster. */
const TIMEOUT_MS = 20_000;

/** Whether the controllers run, and which APIs the cluster serves (ADR-0017). */
@Component({
  selector: 'app-components-panel',
  imports: [AgePipe, DatePipe, RouterLink, StatusPlateComponent],
  templateUrl: './components-panel.component.html',
  styleUrl: './components-panel.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ComponentsPanelComponent {
  private readonly client = inject(SYSTEM_CLIENT);
  protected readonly caps = inject(CapabilitiesService);

  protected readonly namespaces = signal<ComponentNamespace[] | null>(null);
  protected readonly readAt = signal('');
  protected readonly error = signal<string | null>(null);
  protected readonly loading = signal(false);
  private gone = false;

  /** Kinds and versions the API server serves. */
  protected readonly served = computed(() =>
    (this.caps.capabilities()?.components ?? []).filter((c) => c.source === 'API discovery'),
  );

  protected readonly refused = computed(() => (this.namespaces() ?? []).some((n) => n.forbidden));
  /** Pods are shown whose logs the user may not read. */
  protected readonly noLogs = computed(() =>
    (this.namespaces() ?? []).some((n) => n.logsForbidden && n.components.length),
  );

  protected readonly title = componentTitle;
  protected readonly state = stateView;
  protected readonly pod = podState;
  protected readonly time = isoTime;

  constructor() {
    void this.load();
    const timer = setInterval(() => void this.load(), REFRESH_MS);
    inject(DestroyRef).onDestroy(() => {
      this.gone = true;
      clearInterval(timer);
    });
  }

  protected async load(): Promise<void> {
    if (this.loading()) {
      return;
    }
    this.loading.set(true);
    try {
      const res = await this.client.getComponentHealth({}, { timeoutMs: TIMEOUT_MS });
      if (!this.gone) {
        this.namespaces.set(res.namespaces);
        this.readAt.set(new Date().toISOString());
        this.error.set(null);
      }
    } catch (err) {
      // Keep the last result; its age and this error say it is old.
      if (!this.gone) {
        this.error.set(describeError(err));
      }
    } finally {
      this.loading.set(false);
    }
  }
}
