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
  signal,
  untracked,
} from '@angular/core';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { encodeObject } from '../../../core/k8s';
import { pauseEffects, withPaused } from '../cluster-ops';
import { type CapiCluster, isPaused, machinesPaused } from '../cluster-view';

/** Pauses or resumes one Cluster after saying what that does (ADR-0020). */
@Component({
  selector: 'app-pause-cluster',
  templateUrl: './pause-cluster.component.html',
  styleUrl: './cluster-ops.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PauseClusterComponent {
  readonly cluster = input.required<CapiCluster>();

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly paused = computed(() => isPaused(this.cluster()));
  protected readonly deleting = computed(() => !!this.cluster().metadata.deletionTimestamp);
  protected readonly effects = computed(() => pauseEffects(this.cluster()));
  protected readonly confirming = signal(false);
  protected readonly busy = signal(false);
  /** What was just saved, until the next confirmation opens. */
  protected readonly saved = signal<'' | 'paused' | 'resumed'>('');
  protected readonly error = signal<string | null>(null);

  private facts = '';

  constructor() {
    // The form speaks about one state of one cluster: close it when that ends.
    effect(() => {
      const facts = this.state();
      untracked(() => {
        if (facts !== this.facts) {
          this.facts = facts;
          this.confirming.set(false);
          this.error.set(null);
          // Somebody else changed it back.
          if (this.saved() && (this.saved() === 'paused') !== this.paused()) {
            this.saved.set('');
          }
        }
      });
    });
  }

  private state(): string {
    return `${this.cluster().metadata.uid} ${this.paused()} ${machinesPaused(this.cluster())} ${this.deleting()}`;
  }

  protected start(): void {
    this.saved.set('');
    this.error.set(null);
    this.confirming.set(true);
    this.focus('#pause-title');
  }

  protected cancel(): void {
    this.confirming.set(false);
    this.focus('#pause-start');
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancel();
    }
  }

  protected async run(): Promise<void> {
    const facts = this.state();
    if (this.busy() || facts !== this.facts) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    const pause = !this.paused();
    try {
      const desired = withPaused(this.cluster(), pause);
      await this.client.update({ object: { json: encodeObject(desired) } });
      this.confirming.set(false);
      this.saved.set(pause ? 'paused' : 'resumed');
      this.focus('#pause-saved');
    } catch (err) {
      if (facts === this.state()) {
        this.error.set(describeError(err));
        this.focus('#pause-error');
      }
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
