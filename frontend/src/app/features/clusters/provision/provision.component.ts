import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink } from '@angular/router';

import { Code, ConnectError } from '@connectrpc/connect';

import { PROVISIONING_CLIENT, RESOURCE_CLIENT, describeError } from '../../../core/api';
import { type Beskar7Machine, type PhysicalHost, decodeObject } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { NamespaceService } from '../../../core/namespace.service';
import type { ProvisionStep } from '../../../gen/forge/v1alpha1/provisioning_pb';
import { StatusPlateComponent } from '../../../shared/status-plate.component';
import type { Tone } from '../../../shared/tone';
import {
  PIN_LABEL,
  type ProvisionErrors,
  type ProvisionForm,
  emptyProvisionForm,
  pinnableHosts,
  provisionRequest,
  selectedPins,
  stalePin,
  validateProvision,
} from './provision';

type Stage = 'form' | 'review' | 'failed';

/** Codes the gateway returns before its first write (input, host checks, access). */
const BEFORE_ANY_WRITE = new Set([
  Code.InvalidArgument,
  Code.FailedPrecondition,
  Code.PermissionDenied,
  Code.NotFound,
  Code.Unauthenticated,
]);

/**
 * The message for a ProvisionNode call that threw. Only a refusal before
 * any write means nothing was created; anything else (the connection
 * dropped, the gateway restarted) leaves the outcome unknown.
 */
export function provisionFailure(
  err: unknown,
  f: { namespace: string; machineName: string; host: string },
): string {
  const text = describeError(err);
  if (err instanceof ConnectError && BEFORE_ANY_WRITE.has(err.code)) {
    return `${text} Nothing was created.`;
  }
  return `${text} The run may have gone ahead: check the machine ${f.namespace}/${f.machineName} and the host ${f.host} before trying again.`;
}

const OUTCOME_TONE: Record<string, Tone> = {
  'dry-run passed': 'ready',
  done: 'ready',
  failed: 'error',
  undone: 'idle',
  'undo failed': 'error',
  planned: 'unknown',
};

/**
 * Guided provisioning of one Kairos k3s node (ADR-0013). The form collects
 * structured fields; the gateway builds Beskar7's example objects, dry-runs
 * all of them for the review, and on create writes them in order, undoing
 * the finished steps if one fails.
 */
@Component({
  selector: 'app-provision',
  imports: [NgTemplateOutlet, RouterLink, StatusPlateComponent],
  templateUrl: './provision.component.html',
  styleUrl: './provision.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProvisionComponent {
  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly provisioning = inject(PROVISIONING_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly ns = inject(NamespaceService);
  protected readonly pinLabel = PIN_LABEL;

  protected readonly form = signal<ProvisionForm>(emptyProvisionForm(this.ns.selected()));
  protected readonly stage = signal<Stage>('form');
  protected readonly showErrors = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly steps = signal<ProvisionStep[]>([]);
  protected readonly cloudConfig = signal('');
  /** The dry run passed every step; create is offered only then. */
  protected readonly reviewOk = signal(false);

  protected readonly hosts = signal<PhysicalHost[]>([]);
  /** Pin values Beskar7Machines select; null when they could not be read. */
  private readonly pins = signal<Set<string> | null>(null);
  protected readonly stale = (h: PhysicalHost) => stalePin(h, this.pins());
  /** Why pinned hosts are hidden: the Beskar7Machines could not be read. */
  protected readonly pinsError = signal<string | null>(null);
  protected readonly hostsLoading = signal(false);
  protected readonly hostsError = signal<string | null>(null);

  protected readonly errors = computed<ProvisionErrors>(() => validateProvision(this.form()));
  protected readonly valid = computed(() => Object.keys(this.errors()).length === 0);
  protected readonly providerId = computed(() => {
    const f = this.form();
    return `b7://${f.namespace || '<namespace>'}/${f.host || '<host>'}`;
  });

  constructor() {
    if (!this.ns.known().length) {
      void this.ns.refresh();
    }
    effect(() => {
      const namespace = this.form().namespace;
      untracked(() => void this.loadHosts(namespace));
    });
  }

  private hostsKey = '';

  private async loadHosts(namespace: string): Promise<void> {
    if (namespace === this.hostsKey) {
      return;
    }
    this.hostsKey = namespace;
    this.hosts.set([]);
    this.pins.set(null);
    this.pinsError.set(null);
    this.hostsError.set(null);
    if (!namespace) {
      return;
    }
    this.hostsLoading.set(true);
    try {
      // Machines tell a pin left by an earlier run from a live one. If they
      // cannot be read, pinned hosts are simply not offered.
      const [res, machines] = await Promise.all([
        this.resources.list({ kind: Kinds.PhysicalHost, namespace }),
        this.resources.list({ kind: Kinds.Beskar7Machine, namespace }).catch((err: unknown) => {
          if (this.hostsKey === namespace) {
            this.pinsError.set(describeError(err));
          }
          return null;
        }),
      ]);
      if (this.hostsKey !== namespace) {
        return;
      }
      const pins = machines
        ? selectedPins(machines.items.map((i) => decodeObject<Beskar7Machine>(i.json)))
        : null;
      this.pins.set(pins);
      const hosts = pinnableHosts(
        res.items.map((i) => decodeObject<PhysicalHost>(i.json)),
        pins,
      );
      this.hosts.set(hosts);
      if (!hosts.some((h) => h.metadata.name === this.form().host)) {
        this.form.update((f) => ({ ...f, host: '' }));
      }
    } catch (err) {
      if (this.hostsKey === namespace) {
        this.hostsError.set(describeError(err));
      }
    } finally {
      if (this.hostsKey === namespace) {
        this.hostsLoading.set(false);
      }
    }
  }

  protected set<K extends keyof ProvisionForm>(key: K, value: ProvisionForm[K]): void {
    this.form.update((f) => {
      const next = { ...f, [key]: value };
      // Name the machine after the cluster until it is edited.
      if (key === 'clusterName' && (!f.machineName || f.machineName === `${f.clusterName}-cp-0`)) {
        next.machineName = value ? `${String(value)}-cp-0` : '';
      }
      return next;
    });
  }

  protected onInput<K extends keyof ProvisionForm>(key: K, event: Event): void {
    this.set(key, (event.target as HTMLInputElement).value as ProvisionForm[K]);
  }

  protected tone(outcome: string): Tone {
    return OUTCOME_TONE[outcome] ?? 'unknown';
  }

  protected kindLabel(s: ProvisionStep): string {
    return s.action === 'label' ? `Pin ${s.kind?.kind ?? ''}` : `Create ${s.kind?.kind ?? ''}`;
  }

  /** Validate with the gateway: a dry run of every step. */
  protected async review(): Promise<void> {
    this.showErrors.set(true);
    this.error.set(null);
    if (!this.valid()) {
      this.focus('[aria-invalid=true]');
      return;
    }
    this.busy.set(true);
    try {
      const res = await this.provisioning.provisionNode(provisionRequest(this.form(), true));
      this.steps.set(res.steps);
      this.cloudConfig.set(res.cloudConfig);
      this.reviewOk.set(res.ok);
      this.stage.set('review');
      this.focus('#review-title');
    } catch (err) {
      // A dry run writes nothing, whatever went wrong.
      this.error.set(`${describeError(err)} Nothing was created.`);
      this.focus('[role=alert]');
    } finally {
      this.busy.set(false);
    }
  }

  protected back(): void {
    this.stage.set('form');
    this.error.set(null);
    this.reviewOk.set(false);
    this.focus('#cluster-name');
  }

  protected async create(): Promise<void> {
    if (!this.reviewOk() || this.busy()) {
      return;
    }
    const f = this.form();
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await this.provisioning.provisionNode(provisionRequest(f, false));
      if (res.ok) {
        await this.router.navigate(['/machines', f.namespace, f.machineName]);
        return;
      }
      this.steps.set(res.steps);
      this.reviewOk.set(false);
      this.stage.set('failed');
      this.focus('#review-title');
    } catch (err) {
      this.error.set(provisionFailure(err, f));
      this.focus('[role=alert]');
    } finally {
      this.busy.set(false);
    }
  }

  private focus(selector: string): void {
    if (this.destroyRef.destroyed) {
      return;
    }
    afterNextRender(() => this.el.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
