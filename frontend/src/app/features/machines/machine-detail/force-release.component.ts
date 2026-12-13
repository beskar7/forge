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

import { HOST_OPERATIONS_CLIENT, RESOURCE_CLIENT, describeError } from '../../../core/api';
import type { Beskar7Machine, PhysicalHost } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';

/**
 * Releases the host of a machine that is already being deleted without
 * powering it off (ADR-0019). The page shows it only for such a machine: on
 * a live one the annotation would silently apply to a later release.
 */
@Component({
  selector: 'app-force-release',
  templateUrl: './force-release.component.html',
  styleUrl: './force-release.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ForceReleaseComponent {
  readonly machine = input.required<Beskar7Machine>();
  /** The claimed host, when Forge can see it. */
  readonly host = input<PhysicalHost>();

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly hostOps = inject(HOST_OPERATIONS_CLIENT);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly hostName = computed(() => {
    const h = this.host();
    return h ? `${h.metadata.namespace}/${h.metadata.name}` : '';
  });
  protected readonly cleans = computed(() => this.host()?.spec?.cleaning?.mode === 'Metadata');

  protected readonly confirming = signal(false);
  protected readonly off = signal(false);
  protected readonly confirmText = signal('');
  protected readonly busy = signal(false);
  /** Accepted; the page removes this card once the machine shows it. */
  protected readonly sent = signal(false);
  /** Why the confirmation was withdrawn. */
  protected readonly withdrawn = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);
  /** Permission hint; the API server decides either way. */
  protected readonly canPatch = signal<boolean | null>(null);
  protected readonly ready = computed(
    () => this.off() && !this.busy() && this.confirmText() === this.machine().metadata.name,
  );

  private uid: string | undefined;
  private confirmed = '';

  constructor() {
    effect(() => {
      const { uid, namespace, name } = this.machine().metadata;
      untracked(() => {
        if (uid !== this.uid) {
          this.uid = uid;
          this.busy.set(false);
          this.sent.set(false);
          this.withdrawn.set(null);
          this.close();
          void this.checkAccess(namespace ?? '', name, uid);
        }
      });
    });
    // The confirmation names the host and what its cleaning setting means.
    effect(() => {
      const facts = this.facts();
      untracked(() => {
        if (this.confirming() && !this.busy() && facts !== this.confirmed) {
          this.withdraw(
            this.error()
              ? 'The host changed after the request failed: review it as it is now.'
              : 'The host changed while you were confirming. Nothing was done; review it and try again.',
          );
        }
      });
    });
  }

  private withdraw(why: string): void {
    this.close();
    this.withdrawn.set(why);
    this.focus('#force-withdrawn');
  }

  private facts(): string {
    return `${this.hostName()} ${this.cleans()}`;
  }

  private async checkAccess(namespace: string, name: string, uid?: string): Promise<void> {
    this.canPatch.set(null);
    try {
      const { results } = await this.client.checkAccess({
        checks: [{ kind: Kinds.Beskar7Machine, namespace, name, verb: 'patch' }],
      });
      if (uid === this.uid) {
        this.canPatch.set(results[0]?.allowed ?? false);
      }
    } catch {
      // Unknown: the button stays usable and the API server decides.
    }
  }

  protected start(): void {
    this.close();
    this.withdrawn.set(null);
    this.confirmed = this.facts();
    this.confirming.set(true);
    this.focus('#force-title');
  }

  protected cancel(): void {
    this.close();
    this.focus('#force-start');
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancel();
    }
  }

  protected onOff(e: Event): void {
    this.off.set((e.target as HTMLInputElement).checked);
  }

  protected onConfirmInput(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected async run(): Promise<void> {
    if (!this.ready() || this.facts() !== this.confirmed) {
      return;
    }
    const { namespace, name, uid, resourceVersion } = this.machine().metadata;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.hostOps.forceReleaseHost({
        ref: { namespace, name, uid },
        resourceVersion,
      });
      if (uid === this.uid) {
        this.close();
        this.sent.set(true);
        this.focus('#force-sent');
      }
    } catch (err) {
      if (uid === this.uid) {
        if (this.facts() !== this.confirmed) {
          this.withdraw(
            `${describeError(err)} The host changed meanwhile: review it as it is now.`,
          );
        } else {
          this.error.set(describeError(err));
          this.focus('#force-error');
        }
      }
    } finally {
      if (uid === this.uid) {
        this.busy.set(false);
      }
    }
  }

  private close(): void {
    this.confirming.set(false);
    this.off.set(false);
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
