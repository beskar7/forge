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
  input,
  output,
  signal,
  untracked,
} from '@angular/core';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { decodeObject, encodeUpdate } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import type { CapiMachineGroup } from '../cluster-view';
import {
  noScaleReason,
  parseReplicas,
  scaleEffects,
  scaleWaits,
  withReplicas,
} from '../cluster-ops';

/**
 * Changes the replica count of one MachineDeployment (ADR-0020). The page
 * reads deployments once, so opening the form reads this one again, and the
 * change is pinned to the version it shows.
 */
@Component({
  selector: 'app-scale-deployment',
  templateUrl: './scale-deployment.component.html',
  styleUrl: './cluster-ops.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScaleDeploymentComponent {
  readonly deployment = input.required<CapiMachineGroup>();
  readonly clusterPaused = input(false);
  /** The count was changed; what the page shows is old. */
  readonly scaled = output();

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  /** The deployment as read when the form opened. */
  protected readonly current = signal<CapiMachineGroup | null>(null);
  protected readonly blocked = computed(() => noScaleReason(this.current() ?? this.deployment()));
  protected readonly name = computed(() => this.deployment().metadata.name);
  /** Unique element ids: a cluster can have several deployments. */
  protected readonly id = computed(() => `scale-${this.name()}`);
  protected readonly countText = signal('');
  protected readonly confirmText = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  /** The count just set and what it waits for, until the form opens again. */
  protected readonly done = signal<{ count: number; annotated: CapiMachineGroup } | null>(null);
  protected readonly doneWaits = computed(() => {
    const d = this.done();
    return d ? scaleWaits(d.annotated, this.clusterPaused()) : '';
  });
  /** The form was closed because the cluster was paused or resumed; after a failed request, too. */
  protected readonly withdrawn = signal<'' | 'unsent' | 'failed'>('');

  constructor() {
    let before: boolean | undefined;
    effect(() => {
      const paused = this.clusterPaused();
      untracked(() => {
        // The form said when the change happens; that is no longer so. A
        // request already sent reports its own result.
        if (before !== undefined && before !== paused && this.current() && !this.busy()) {
          this.current.set(null);
          this.withdrawn.set(this.error() ? 'failed' : 'unsent');
          this.error.set(null);
          this.focus('withdrawn');
        }
        before = paused;
      });
    });
  }

  protected readonly have = computed(() => this.current()?.spec?.replicas ?? 0);
  protected readonly want = computed(() => parseReplicas(this.countText()));
  protected readonly problem = computed(() => {
    const w = this.want();
    return typeof w === 'string' ? w : null;
  });
  protected readonly effects = computed(() => {
    const d = this.current();
    const w = this.want();
    return d && typeof w === 'number' ? scaleEffects(d, w, this.clusterPaused()) : [];
  });
  protected readonly down = computed(() => {
    const w = this.want();
    return typeof w === 'number' && w < this.have();
  });
  protected readonly ready = computed(
    () =>
      !this.busy() &&
      !this.blocked() &&
      this.effects().length > 0 &&
      (!this.down() || this.confirmText() === this.name()),
  );

  protected async open(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    this.done.set(null);
    this.withdrawn.set('');
    const d = await this.read();
    this.busy.set(false);
    if (d) {
      this.countText.set(String(d.spec?.replicas ?? 0));
      this.confirmText.set('');
      this.current.set(d);
      this.focus('count');
    }
  }

  private async read(): Promise<CapiMachineGroup | null> {
    const { namespace, name } = this.deployment().metadata;
    try {
      const res = await this.client.get({
        ref: { kind: Kinds.MachineDeployment, namespace, name },
      });
      return decodeObject<CapiMachineGroup>(res.object!.json);
    } catch (err) {
      this.error.set(describeError(err));
      this.focus('error');
      return null;
    }
  }

  protected cancel(): void {
    this.current.set(null);
    this.error.set(null);
    this.focus('start');
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancel();
    }
  }

  protected onCount(e: Event): void {
    this.countText.set((e.target as HTMLInputElement).value);
    // The name was typed for another number.
    this.confirmText.set('');
  }

  protected onConfirm(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected async run(): Promise<void> {
    const d = this.current();
    const want = this.want();
    if (!d || typeof want !== 'number' || !this.ready()) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.client.update({ object: { json: encodeUpdate(withReplicas(d, want)) } });
      this.current.set(null);
      this.done.set({ count: want, annotated: d });
      this.focus('done');
      if (!this.destroyRef.destroyed) {
        this.scaled.emit();
      }
    } catch (err) {
      const why = describeError(err);
      // Show the deployment as it is now; the operator confirms again.
      const now = await this.read();
      this.confirmText.set('');
      if (now) {
        this.current.set(now);
      }
      this.error.set(why);
      this.focus('error');
    } finally {
      this.busy.set(false);
    }
  }

  private focus(part: string): void {
    if (this.destroyRef.destroyed) {
      return;
    }
    afterNextRender(
      () => this.el.nativeElement.querySelector<HTMLElement>(`[data-part="${part}"]`)?.focus(),
      { injector: this.injector },
    );
  }
}
