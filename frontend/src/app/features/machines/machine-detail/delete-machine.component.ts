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
import { type Beskar7Machine, condition, decodeObject } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { controlPlaneOwner, machineDeleteEffects } from '../../clusters/cluster-ops';
import type { CapiMachine } from '../../clusters/cluster-view';
import { ownerMachine } from '../machine-view';

/**
 * Releases a host by deleting the Cluster API Machine that owns this
 * Beskar7Machine (ADR-0020). The Machine is read when the form opens, and
 * the delete is pinned to that version.
 */
@Component({
  selector: 'app-delete-machine',
  templateUrl: './delete-machine.component.html',
  styleUrl: './force-release.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeleteMachineComponent {
  readonly machine = input.required<Beskar7Machine>();

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly name = computed(() => ownerMachine(this.machine()) ?? '');
  /** The Machine as read when the form opened. */
  protected readonly owner = signal<CapiMachine | null>(null);
  protected readonly controlPlane = computed(() => {
    const o = this.owner();
    return o ? controlPlaneOwner(o) : undefined;
  });
  protected readonly effects = computed(() => {
    const o = this.owner();
    return o ? machineDeleteEffects(o, condition(this.machine(), 'Paused')?.status === 'True') : [];
  });
  protected readonly confirmText = signal('');
  protected readonly busy = signal(false);
  protected readonly sent = signal(false);
  protected readonly error = signal<string | null>(null);

  private uid: string | undefined;

  constructor() {
    effect(() => {
      const uid = this.machine().metadata.uid;
      untracked(() => {
        if (uid !== this.uid) {
          this.uid = uid;
          this.busy.set(false);
          this.sent.set(false);
          this.close();
        }
      });
    });
  }

  protected async start(): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    const uid = this.uid;
    const o = await this.read();
    if (uid !== this.uid) {
      return;
    }
    this.busy.set(false);
    if (o) {
      this.owner.set(o);
      this.focus('#del-title');
    }
  }

  private async read(): Promise<CapiMachine | null> {
    const uid = this.uid;
    try {
      const res = await this.client.get({
        ref: {
          kind: Kinds.Machine,
          namespace: this.machine().metadata.namespace,
          name: this.name(),
        },
      });
      return decodeObject<CapiMachine>(res.object!.json);
    } catch (err) {
      if (uid === this.uid) {
        this.error.set(describeError(err));
        this.focus('#del-error');
      }
      return null;
    }
  }

  protected cancel(): void {
    this.close();
    this.focus('#del-start');
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancel();
    }
  }

  protected onConfirm(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected async run(): Promise<void> {
    const o = this.owner();
    if (!o || this.busy() || this.controlPlane() || this.confirmText() !== o.metadata.name) {
      return;
    }
    const uid = this.uid;
    const { namespace, name, resourceVersion } = o.metadata;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.client.delete({
        ref: { kind: Kinds.Machine, namespace, name, uid: o.metadata.uid },
        resourceVersion,
      });
      if (uid === this.uid) {
        this.close();
        this.sent.set(true);
        this.focus('#del-sent');
      }
    } catch (err) {
      const why = describeError(err);
      // Show the Machine as it is now; the operator confirms again.
      const now = await this.read();
      if (uid === this.uid) {
        this.confirmText.set('');
        if (now) {
          this.owner.set(now);
        }
        this.error.set(why);
        this.focus('#del-error');
      }
    } finally {
      if (uid === this.uid) {
        this.busy.set(false);
      }
    }
  }

  private close(): void {
    this.owner.set(null);
    this.confirmText.set('');
    this.error.set(null);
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
