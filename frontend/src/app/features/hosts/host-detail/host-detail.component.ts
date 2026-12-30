import { DatePipe, DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { CapabilitiesService } from '../../../core/capabilities.service';
import { holdNow } from '../../../core/host-inspection';
import { type KubeEvent, type PhysicalHost, bootHookOwners, decodeObject } from '../../../core/k8s';
import { byEventTime, eventCount, eventTime } from '../../../core/events';
import { formPolicy } from '../../../core/form-policy';
import { Kinds } from '../../../core/kinds';
import { liveList } from '../../../core/live-list';
import { AgePipe } from '../../../shared/age.pipe';
import { ConditionsTableComponent } from '../../../shared/conditions-table.component';
import { LifecycleComponent } from '../../../shared/lifecycle/lifecycle.component';
import { hostLifecycle } from '../../../shared/lifecycle/lifecycle';
import { LiveIndicatorComponent } from '../../../shared/live-indicator.component';
import { ResourceFormComponent } from '../../../shared/resource-form/resource-form.component';
import { ResourceYamlComponent } from '../../../shared/resource-yaml/resource-yaml.component';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import { ExportComponent } from '../../diagnostics/export/export.component';
import type { Root } from '../../diagnostics/export/related';
import { hostRow } from '../host-view';
import { HostOperationsComponent } from './host-operations.component';
import { autoInspects } from './host-ops';
import { PciDevicesComponent } from './pci-devices.component';
import { PoolMembershipComponent } from './pool-membership.component';
import { RotateCredentialsComponent } from './rotate-credentials.component';

type Tab = 'summary' | 'hardware' | 'conditions' | 'events' | 'form' | 'yaml';

@Component({
  selector: 'app-host-detail',
  imports: [
    RouterLink,
    AgePipe,
    DatePipe,
    DecimalPipe,
    ConditionsTableComponent,
    ExportComponent,
    LifecycleComponent,
    LiveIndicatorComponent,
    ResourceFormComponent,
    ResourceYamlComponent,
    HostOperationsComponent,
    PciDevicesComponent,
    PoolMembershipComponent,
    RotateCredentialsComponent,
    StatusPlateComponent,
  ],
  templateUrl: './host-detail.component.html',
  styleUrl: './host-detail.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HostDetailComponent {
  /** Route parameters (component input binding). */
  readonly namespace = input.required<string>();
  readonly name = input.required<string>();
  protected readonly exportRoot = computed<Root>(() => ({
    kind: 'PhysicalHost',
    namespace: this.namespace(),
    name: this.name(),
  }));

  private readonly client = inject(RESOURCE_CLIENT);
  protected readonly caps = inject(CapabilitiesService);

  /** A one-item live list keeps the page current without polling. */
  protected readonly live = liveList<PhysicalHost>(Kinds.PhysicalHost, {
    namespace: () => this.namespace(),
    fieldSelector: () => `metadata.name=${this.name()}`,
  });

  protected readonly host = computed(() =>
    this.live.items().find((h) => h.metadata.name === this.name()),
  );
  protected readonly steps = computed(() => {
    const h = this.host();
    return h ? hostLifecycle(h) : [];
  });
  protected readonly claimed = computed(() => this.steps().some((s) => s.id === 'claim'));
  protected readonly stepsTitle = computed(() => {
    if (this.claimed()) {
      return 'Current run';
    }
    const has = (id: string) => this.steps().some((s) => s.id === id);
    return has('onboard') ? (has('clean') ? 'Inspection and cleaning' : 'Inspection') : 'Cleaning';
  });
  protected readonly row = computed(() => {
    const h = this.host();
    return h ? hostRow(h) : undefined;
  });
  protected readonly report = computed(() => this.host()?.status?.inspectionReport);
  /** Who holds back boots of this host, or null. */
  protected readonly hooks = computed(() => {
    const h = this.host();
    const owners = h ? bootHookOwners(h) : [];
    return owners.length ? owners : null;
  });
  protected readonly heldNow = computed(() => {
    const h = this.host();
    return h && holdNow(h);
  });
  protected readonly autoInspects = autoInspects;
  protected readonly labels = computed(() =>
    Object.entries(this.host()?.metadata.labels ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );

  protected readonly formPolicy = formPolicy(Kinds.PhysicalHost);
  protected readonly kind = Kinds.PhysicalHost;
  protected readonly tab = signal<Tab>('summary');
  protected readonly tabs: { id: Tab; label: string }[] = [
    { id: 'summary', label: 'Summary' },
    { id: 'hardware', label: 'Hardware' },
    { id: 'conditions', label: 'Conditions' },
    { id: 'events', label: 'Events' },
    { id: 'form', label: 'Form' },
    { id: 'yaml', label: 'YAML' },
  ];

  protected readonly events = signal<KubeEvent[]>([]);
  protected readonly eventsError = signal<string | null>(null);
  protected readonly eventsLoading = signal(false);

  private readonly uid = computed(() => this.host()?.metadata.uid);
  private eventsRequest = 0;

  constructor() {
    // Load events once the host's UID is known, and again if the host is
    // recreated under the same name; ordinary status updates do not refetch.
    effect(() => {
      const uid = this.uid();
      if (uid) {
        untracked(() => void this.loadEvents(uid));
      }
    });
  }

  protected selectTab(t: Tab): void {
    this.tab.set(t);
  }

  /** Arrow-key navigation between tabs (WAI-ARIA tabs pattern). */
  protected onTabKey(e: KeyboardEvent): void {
    const i = this.tabs.findIndex((t) => t.id === this.tab());
    let next = i;
    if (e.key === 'ArrowRight') {
      next = (i + 1) % this.tabs.length;
    } else if (e.key === 'ArrowLeft') {
      next = (i - 1 + this.tabs.length) % this.tabs.length;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = this.tabs.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    this.tab.set(this.tabs[next].id);
    (e.currentTarget as HTMLElement)
      .querySelector<HTMLElement>(`#tab-${this.tabs[next].id}`)
      ?.focus();
  }

  protected async loadEvents(uid = this.host()?.metadata.uid): Promise<void> {
    if (!uid) {
      return;
    }
    const request = ++this.eventsRequest;
    this.eventsLoading.set(true);
    try {
      const res = await this.client.listEvents({
        namespace: this.namespace(),
        involvedObject: {
          kind: Kinds.PhysicalHost,
          namespace: this.namespace(),
          name: this.name(),
          uid,
        },
        limit: 200n,
      });
      const items = res.items.map((o) => decodeObject<KubeEvent>(o.json));
      if (request !== this.eventsRequest) {
        return; // a newer request superseded this one
      }
      items.sort(byEventTime);
      this.events.set(items);
      this.eventsError.set(null);
    } catch (err) {
      if (request === this.eventsRequest) {
        this.eventsError.set(describeError(err));
      }
    } finally {
      if (request === this.eventsRequest) {
        this.eventsLoading.set(false);
      }
    }
  }

  protected eventTime = eventTime;
  protected eventCount = eventCount;
}
