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
import { Router, RouterLink } from '@angular/router';
import { Code, ConnectError } from '@connectrpc/connect';

import { HOST_OPERATIONS_CLIENT, RESOURCE_CLIENT, describeError } from '../../../core/api';
import { type PhysicalHost, encodeUpdate } from '../../../core/k8s';
import { isClaimed } from '../../../core/host-cleaning';
import { Kinds } from '../../../core/kinds';
import {
  type HostOp,
  availableOps,
  consequences,
  consumerName,
  opFacts,
  opsNote,
  withOp,
} from './host-ops';

interface OpText {
  /** The button that opens the confirmation. */
  start: string;
  title: string;
  confirm: string;
  done: string;
  danger: boolean;
  /** The host name must be typed. */
  typed: boolean;
}

const TEXT: Record<HostOp, OpText> = {
  'retry-clean': {
    start: 'Retry cleaning',
    title: 'Retry the failed cleaning run?',
    confirm: 'Retry cleaning',
    done: 'Cleaning requested. Beskar7 starts the run when it next works on the host.',
    danger: false,
    typed: false,
  },
  'skip-clean': {
    start: 'Skip cleaning',
    title: 'Make the host available without wiping it?',
    confirm: 'Skip the wipe',
    done: 'Cleaning is turned off. The host becomes Available when its BMC answers.',
    danger: true,
    typed: true,
  },
  pause: {
    start: 'Pause',
    title: 'Pause this host?',
    confirm: 'Pause host',
    done: 'The host is paused.',
    danger: false,
    typed: false,
  },
  resume: {
    start: 'Resume',
    title: 'Resume this host?',
    confirm: 'Resume host',
    done: 'The host is resumed.',
    danger: false,
    typed: false,
  },
  delete: {
    start: 'Delete host',
    title: 'Delete this host?',
    confirm: 'Delete host',
    done: '',
    danger: true,
    typed: true,
  },
};

/** Whether the machine that claims the host still exists. */
type Consumer = 'checking' | 'exists' | 'gone' | 'unknown';

/**
 * The confirmed operations on one host (ADR-0019). Each states what it does
 * to this host in its current state, is withdrawn when that state changes,
 * and is sent pinned to the host's uid and resourceVersion.
 */
@Component({
  selector: 'app-host-operations',
  imports: [RouterLink],
  templateUrl: './host-operations.component.html',
  styleUrl: './host-operations.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HostOperationsComponent {
  readonly host = input.required<PhysicalHost>();

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly hostOps = inject(HOST_OPERATIONS_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly text = TEXT;
  protected readonly ops = computed(() => availableOps(this.host()));
  protected readonly note = computed(() => opsNote(this.host()));
  protected readonly op = signal<HostOp | null>(null);
  protected readonly effects = computed(() => {
    const op = this.op();
    return op ? consequences(this.host(), op, this.consumerState() === 'gone') : [];
  });
  /** Deleting a claimed host is blocked until the operator overrides it. */
  protected readonly blocked = computed(() => this.op() === 'delete' && isClaimed(this.host()));
  protected readonly consumer = computed(() => consumerName(this.host()));
  protected readonly consumerLink = computed(() => {
    const ref = this.host().spec?.consumerRef;
    return ref?.kind === 'Beskar7Machine' && ref.name
      ? ['/machines', ref.namespace || this.host().metadata.namespace || '', ref.name]
      : null;
  });
  protected readonly consumerState = signal<Consumer>('unknown');
  protected readonly override = signal(false);
  protected readonly confirmText = signal('');
  protected readonly ready = computed(() => {
    const op = this.op();
    return (
      !!op &&
      !this.busy() &&
      (!this.blocked() || this.override()) &&
      (!TEXT[op].typed || this.confirmText() === this.host().metadata.name)
    );
  });

  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);
  /** Permission hints; the API server decides either way. */
  protected readonly canPatch = signal<boolean | null>(null);
  protected readonly canDelete = signal<boolean | null>(null);

  private facts = '';
  /** The host a notice speaks about; null until the change it announced is seen. */
  private noticeFacts: string | null = null;
  private hostKey = '';
  /** Bumped when another host is shown; older requests are abandoned. */
  private generation = 0;

  constructor() {
    effect(() => {
      const { namespace = '', name, uid = '' } = this.host().metadata;
      untracked(() => {
        const key = `${namespace}/${name}/${uid}`;
        if (key === this.hostKey) {
          return;
        }
        this.hostKey = key;
        this.generation++;
        this.busy.set(false);
        this.notice.set(null);
        this.close();
        void this.checkAccess(namespace, name);
      });
    });
    effect(() => {
      const facts = opFacts(this.host());
      untracked(() => {
        if (this.op() && !this.busy() && facts !== this.facts) {
          // After a failed request the change can be its own: the answer may have been lost.
          this.withdraw(
            this.error()
              ? 'The host changed after the request failed: review it as it is now.'
              : 'The host changed while you were confirming. Nothing was done; review the host and try again.',
          );
        } else if (!this.op() && this.notice() && facts !== this.noticeFacts) {
          // Old news: the host has moved on since. The change that the
          // operation itself made is the first one, and keeps the notice.
          if (this.noticeFacts === null) {
            this.noticeFacts = facts;
          } else if (document.activeElement?.id !== 'op-notice') {
            this.notice.set(null); // unless that would drop the keyboard focus
          }
        }
      });
    });
  }

  private withdraw(why: string): void {
    this.close();
    this.notice.set(why);
    this.noticeFacts = opFacts(this.host());
    this.focus('#op-notice');
  }

  protected denied(op: HostOp): boolean {
    return (op === 'delete' ? this.canDelete() : this.canPatch()) === false;
  }

  protected start(op: HostOp): void {
    this.close();
    this.notice.set(null);
    this.facts = opFacts(this.host());
    this.op.set(op);
    if (this.blocked()) {
      void this.checkConsumer();
    }
    this.focus('#op-title');
  }

  protected cancel(): void {
    const op = this.op();
    this.close();
    this.focus(`[data-op="${op}"]`);
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancel();
    }
  }

  protected onConfirmInput(e: Event): void {
    this.confirmText.set((e.target as HTMLInputElement).value);
  }

  protected onOverride(e: Event): void {
    this.override.set((e.target as HTMLInputElement).checked);
  }

  protected async run(): Promise<void> {
    const op = this.op();
    const h = this.host();
    if (!op || !this.ready() || opFacts(h) !== this.facts) {
      return;
    }
    const gen = this.generation;
    const page = this.router.url;
    this.busy.set(true);
    this.error.set(null);
    try {
      if (op === 'delete') {
        const { namespace, name, uid, resourceVersion } = h.metadata;
        if (this.override()) {
          await this.hostOps.deleteClaimedHost({ ref: { namespace, name, uid }, resourceVersion });
        } else {
          await this.client.delete({
            ref: { kind: Kinds.PhysicalHost, namespace, name, uid },
            resourceVersion,
          });
        }
        // The host can vanish, and this card with it, before the answer is here.
        if (this.router.url === page) {
          await this.router.navigate(['/hosts']);
        }
        return;
      }
      const desired = withOp(h, op, `forge-${new Date().toISOString()}`);
      await this.client.update({ object: { json: encodeUpdate(desired) } });
      if (gen === this.generation) {
        this.close();
        this.notice.set(TEXT[op].done);
        const now = opFacts(this.host());
        this.noticeFacts = now === this.facts ? null : now;
        this.focus('#op-notice');
      }
    } catch (err) {
      if (gen === this.generation) {
        if (opFacts(this.host()) !== this.facts) {
          // The change arrived while the request was on its way. After a lost
          // answer it can be the request's own, so do not say nothing was done.
          this.withdraw(
            `${describeError(err)} The host changed meanwhile: review it as it is now.`,
          );
        } else {
          this.error.set(describeError(err));
          this.focus('#op-error');
        }
      }
    } finally {
      if (gen === this.generation) {
        this.busy.set(false);
      }
    }
  }

  private async checkAccess(namespace: string, name: string): Promise<void> {
    const gen = this.generation;
    this.canPatch.set(null);
    this.canDelete.set(null);
    try {
      const { results } = await this.client.checkAccess({
        checks: ['patch', 'delete'].map((verb) => ({
          kind: Kinds.PhysicalHost,
          namespace,
          name,
          verb,
        })),
      });
      if (gen === this.generation) {
        this.canPatch.set(results[0]?.allowed ?? false);
        this.canDelete.set(results[1]?.allowed ?? false);
      }
    } catch {
      // Unknown: the buttons stay usable and the API server decides.
    }
  }

  private async checkConsumer(): Promise<void> {
    const link = this.consumerLink();
    if (!link) {
      this.consumerState.set('unknown');
      return;
    }
    const facts = this.facts;
    this.consumerState.set('checking');
    let state: Consumer = 'exists';
    try {
      await this.client.get({
        ref: { kind: Kinds.Beskar7Machine, namespace: link[1], name: link[2] },
      });
    } catch (err) {
      state = ConnectError.from(err).code === Code.NotFound ? 'gone' : 'unknown';
    }
    if (facts === this.facts) {
      this.consumerState.set(state);
    }
  }

  private close(): void {
    this.op.set(null);
    this.consumerState.set('unknown');
    this.override.set(false);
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
