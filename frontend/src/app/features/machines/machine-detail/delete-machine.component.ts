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
import { type Beskar7Machine, decodeObject, refGroup } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import {
  type MachineFacts,
  controlPlaneOwner,
  machineDeleteEffects,
  objectPaused,
} from '../../clusters/cluster-ops';
import type { CapiCluster, CapiMachine } from '../../clusters/cluster-view';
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
  /** The Machine, and what is paused around it, as read when the form opened. */
  protected readonly facts = signal<MachineFacts | null>(null);
  protected readonly owner = computed(() => this.facts()?.machine ?? null);
  protected readonly controlPlane = computed(() => {
    const o = this.owner();
    return o ? controlPlaneOwner(o) : undefined;
  });
  protected readonly effects = computed(() => {
    const f = this.facts();
    return f ? machineDeleteEffects(f) : [];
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
    const f = await this.read();
    if (uid !== this.uid) {
      return;
    }
    this.busy.set(false);
    if (f) {
      this.show(f);
    }
  }

  /** Opens the confirmation, or says that the Machine is going already. */
  private show(f: MachineFacts): void {
    if (f.machine.metadata.deletionTimestamp) {
      this.close();
      this.sent.set(true);
      this.focus('#del-sent');
    } else {
      this.facts.set(f);
      this.focus('#del-title');
    }
  }

  private async read(): Promise<MachineFacts | null> {
    const uid = this.uid;
    const m = this.machine();
    const namespace = m.metadata.namespace;
    try {
      const res = await this.client.get({
        ref: {
          kind: Kinds.Machine,
          namespace,
          name: this.name(),
        },
      });
      const machine = decodeObject<CapiMachine>(res.object!.json);
      const owner = m.metadata.ownerReferences?.find(
        (o) => o.kind === 'Machine' && refGroup(o) === 'cluster.x-k8s.io',
      );
      if (owner?.uid !== machine.metadata.uid) {
        throw new Error(
          `Machine ${this.name()} was recreated; it is not the one that owns this Beskar7Machine.`,
        );
      }
      return {
        machine,
        clusterPaused: await this.clusterPaused(namespace, machine.spec?.clusterName),
        releasePaused: objectPaused(m),
      };
    } catch (err) {
      if (uid === this.uid) {
        this.error.set(describeError(err));
        this.focus('#del-error');
      }
      return null;
    }
  }

  private async clusterPaused(namespace?: string, name?: string): Promise<boolean | undefined> {
    if (!name) {
      return undefined;
    }
    try {
      const res = await this.client.get({ ref: { kind: Kinds.Cluster, namespace, name } });
      return !!decodeObject<CapiCluster>(res.object!.json).spec?.paused;
    } catch {
      return undefined;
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
          this.show(now);
        }
        if (!this.sent()) {
          this.error.set(why);
          this.focus('#del-error');
        }
      }
    } finally {
      if (uid === this.uid) {
        this.busy.set(false);
      }
    }
  }

  private close(): void {
    this.facts.set(null);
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
