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

import { CREDENTIALS_CLIENT, RESOURCE_CLIENT, describeError } from '../../../core/api';

interface Fields {
  username: string;
  password: string;
  confirm: string;
}

type FieldErrors = Partial<Record<keyof Fields, string>>;

const empty: Fields = { username: '', password: '', confirm: '' };

/**
 * Validates the rotation form; the keys match the input fields. The rules
 * match registration's, so any username Forge wrote can be written again.
 */
export function rotationErrors(f: Fields): FieldErrors {
  const e: FieldErrors = {};
  if (!f.username.trim()) {
    e.username = 'Enter the BMC username.';
  }
  if (!f.password) {
    e.password = 'Enter the new BMC password.';
  }
  if (f.password && f.confirm !== f.password) {
    e.confirm = 'The passwords do not match.';
  }
  return e;
}

/**
 * Replaces the username and password in a host's BMC credentials Secret
 * through the write-only credentials service (ADR-0012). The current values
 * are never read or shown. Only Secrets Forge created can be rotated; the
 * gateway refuses others. The password is held only while the form is open.
 */
@Component({
  selector: 'app-rotate-credentials',
  templateUrl: './rotate-credentials.component.html',
  styleUrl: './rotate-credentials.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RotateCredentialsComponent {
  readonly namespace = input.required<string>();
  readonly secretName = input.required<string>();

  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly credentials = inject(CREDENTIALS_CLIENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly open = signal(false);
  protected readonly fields = signal<Fields>({ ...empty });
  protected readonly showErrors = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly done = signal(false);
  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canPatch = signal<boolean | null>(null);

  protected readonly errors = computed(() => rotationErrors(this.fields()));
  protected readonly valid = computed(() => Object.keys(this.errors()).length === 0);

  private accessKey = '';
  /** Bumped when the Secret changes or the page goes away; a request from an older generation is abandoned. */
  private generation = 0;

  constructor() {
    effect(() => {
      const ns = this.namespace();
      const name = this.secretName();
      untracked(() => {
        // A different Secret: anything typed or in flight for the previous one is dropped.
        this.generation++;
        this.busy.set(false);
        this.cancel(false);
        this.done.set(false);
        void this.checkAccess(ns, name);
      });
    });
    this.destroyRef.onDestroy(() => {
      this.generation++;
      this.fields.set({ ...empty });
    });
  }

  private async checkAccess(namespace: string, name: string): Promise<void> {
    const key = `${namespace}/${name}`;
    this.accessKey = key;
    this.canPatch.set(null);
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: { group: '', kind: 'Secret' }, namespace, name, verb: 'patch' }],
      });
      if (key === this.accessKey) {
        this.canPatch.set(res.results[0]?.allowed ?? false);
      }
    } catch {
      if (key === this.accessKey) {
        this.canPatch.set(null);
      }
    }
  }

  protected start(): void {
    this.open.set(true);
    this.done.set(false);
    this.error.set(null);
    this.focus('#rotate-username');
  }

  protected cancel(refocus = true): void {
    this.open.set(false);
    this.fields.set({ ...empty });
    this.showErrors.set(false);
    this.error.set(null);
    if (refocus) {
      this.focus('#rotate-start');
    }
  }

  protected onInput(key: keyof Fields, event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.fields.update((f) => ({ ...f, [key]: value }));
  }

  protected async submit(): Promise<void> {
    if (this.busy()) {
      return;
    }
    this.showErrors.set(true);
    this.error.set(null);
    if (!this.valid()) {
      this.focus('[aria-invalid=true]');
      return;
    }
    const f = this.fields();
    const gen = this.generation;
    const req = {
      namespace: this.namespace(),
      name: this.secretName(),
      credentials: { username: f.username, password: f.password },
    };
    this.busy.set(true);
    try {
      await this.credentials.rotateBMCCredentials({ ...req, dryRun: true });
      if (gen !== this.generation) {
        return; // the user left this Secret: do not write what they can no longer see
      }
      await this.credentials.rotateBMCCredentials(req);
      if (gen !== this.generation) {
        return;
      }
      this.cancel(false);
      this.done.set(true);
      this.focus('#rotate-done');
    } catch (err) {
      if (gen !== this.generation) {
        return;
      }
      this.error.set(describeError(err));
      this.focus('#rotate-error');
    } finally {
      if (gen === this.generation) {
        this.busy.set(false);
      }
    }
  }

  private focus(selector: string): void {
    if (this.destroyRef.destroyed) {
      return;
    }
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
