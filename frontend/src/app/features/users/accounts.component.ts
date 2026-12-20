import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';

import { USER_MANAGEMENT_CLIENT, describeError } from '../../core/api';
import { SessionService } from '../../core/session.service';
import type { LocalAccount } from '../../gen/forge/v1alpha1/users_pb';
import {
  MIN_PASSWORD,
  invalidGroup,
  parseGroups,
  passwordProblem,
  plausibleEmail,
  validName,
  withoutPrefix,
} from './users';

type Panel = 'add' | 'edit' | 'password' | 'delete';

interface AccountForm {
  username: string;
  displayName: string;
  email: string;
  groups: string;
  disabled: boolean;
  password: string;
  confirm: string;
}

type Field = keyof AccountForm;

const empty: AccountForm = {
  username: '',
  displayName: '',
  email: '',
  groups: '',
  disabled: false,
  password: '',
  confirm: '',
};

/**
 * Local accounts (ADR-0024): list, add, edit, reset password, delete. Every
 * change carries the resourceVersion the form was opened with, so the gateway refuses
 * it if someone else changed the accounts meanwhile. Passwords live only in
 * this form and are cleared once sent.
 */
@Component({
  selector: 'app-accounts',
  templateUrl: './accounts.component.html',
  styleUrl: './users.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccountsComponent {
  private readonly client = inject(USER_MANAGEMENT_CLIENT);
  private readonly session = inject(SessionService);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly minPassword = MIN_PASSWORD;
  protected readonly accounts = signal<LocalAccount[] | null>(null);
  protected readonly secret = signal('');
  protected readonly usernamePrefix = signal('');
  protected readonly groupsPrefix = signal('');
  private resourceVersion = '';
  /** The version the open form was filled from. */
  private formVersion = '';

  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);

  protected readonly panel = signal<Panel | null>(null);
  protected readonly target = signal('');
  protected readonly form = signal<AccountForm>(empty);
  protected readonly showErrors = signal(false);
  protected readonly busy = signal(false);
  protected readonly submitError = signal<string | null>(null);

  /** The account the admin is signed in with, if it is a local one here. */
  protected readonly self = computed(() =>
    withoutPrefix(this.session.user()?.username ?? '', this.usernamePrefix()),
  );

  protected readonly selfListed = computed(
    () => !!this.self() && !!this.accounts()?.some((a) => a.username === this.self()),
  );

  protected readonly errors = computed(() => {
    const f = this.form();
    const p = this.panel();
    const out: Partial<Record<Field, string>> = {};
    if (p === 'add') {
      if (!validName(f.username)) {
        out.username =
          'Lowercase letters, digits and . _ @ -, starting with a letter or digit, at most 64.';
      } else if (this.accounts()?.some((a) => a.username === f.username)) {
        out.username = 'An account with this name exists.';
      }
    }
    if (p === 'add' || p === 'edit') {
      const bad = invalidGroup(parseGroups(f.groups));
      if (bad !== undefined) {
        out.groups = `"${bad}" is not a valid group name.`;
      }
      if (!plausibleEmail(f.email.trim())) {
        out.email = 'Not an email address.';
      }
    }
    if (p === 'add' || p === 'password') {
      const problem = passwordProblem(f.password, f.confirm);
      if (problem) {
        out.password = problem;
      }
    }
    return out;
  });
  protected readonly valid = computed(() => Object.keys(this.errors()).length === 0);

  constructor() {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const res = await this.client.listLocalAccounts({});
      this.accounts.set(res.accounts);
      this.resourceVersion = res.resourceVersion;
      this.usernamePrefix.set(res.usernamePrefix);
      this.groupsPrefix.set(res.groupsPrefix);
      this.secret.set(res.secret ? `${res.secret.namespace}/${res.secret.name}` : '');
      this.loadError.set(null);
    } catch (err) {
      this.loadError.set(describeError(err));
    } finally {
      this.loading.set(false);
    }
  }

  /**
   * Groups the signed-in admin is about to take away from their own account.
   * One of them may be what lets them manage users, so the form warns.
   */
  protected readonly ownGroupsRemoved = computed(() => {
    if (this.panel() !== 'edit' || this.target() !== this.self()) {
      return [];
    }
    const before = this.accounts()?.find((a) => a.username === this.target())?.groups ?? [];
    const after = new Set(parseGroups(this.form().groups));
    return before.filter((g) => !after.has(g));
  });

  protected isSelf(a: LocalAccount): boolean {
    return a.username === this.self();
  }

  protected open(panel: Panel, a?: LocalAccount): void {
    this.notice.set(null);
    this.conflict.set(false);
    this.submitError.set(null);
    this.showErrors.set(false);
    this.panel.set(panel);
    this.target.set(a?.username ?? '');
    this.formVersion = this.resourceVersion;
    this.form.set(
      a
        ? {
            ...empty,
            username: a.username,
            displayName: a.displayName,
            email: a.email,
            groups: a.groups.join(', '),
            disabled: a.disabled,
          }
        : { ...empty },
    );
    this.focus('#account-panel-title');
  }

  protected close(): void {
    const was = this.target();
    this.panel.set(null);
    this.form.set({ ...empty });
    this.submitError.set(null);
    this.focus(was ? `[data-account="${was}"]` : '#account-add');
  }

  protected onInput(field: Field, e: Event): void {
    const t = e.target as HTMLInputElement;
    const value = t.type === 'checkbox' ? t.checked : t.value;
    this.form.update((f) => ({ ...f, [field]: value }));
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.close();
    }
  }

  protected async submit(): Promise<void> {
    const panel = this.panel();
    if (!panel || this.busy()) {
      return;
    }
    this.showErrors.set(true);
    if (!this.valid()) {
      this.focus('[aria-invalid="true"]');
      return;
    }
    const f = this.form();
    const username = panel === 'add' ? f.username : this.target();
    if (panel === 'delete' || (panel === 'edit' && f.disabled)) {
      if (username === this.self()) {
        return;
      }
    }
    const account = {
      username,
      displayName: f.displayName.trim(),
      email: f.email.trim(),
      groups: parseGroups(f.groups),
      disabled: f.disabled,
    };
    // Not the list's: it may have been read again since, and the form still
    // holds the account as it was.
    const resourceVersion = this.formVersion;
    this.busy.set(true);
    this.submitError.set(null);
    try {
      let done: string;
      switch (panel) {
        case 'add':
          await this.client.createLocalAccount({
            account: { ...account, disabled: false },
            password: f.password,
            resourceVersion,
          });
          done = `Account ${username} added.`;
          break;
        case 'edit':
          await this.client.updateLocalAccount({ account, resourceVersion });
          done = `Account ${username} saved.`;
          break;
        case 'password':
          await this.client.setLocalAccountPassword({
            username,
            password: f.password,
            resourceVersion,
          });
          done = `Password of ${username} changed. Its open sessions end once the gateway reloads the accounts.`;
          break;
        case 'delete':
          await this.client.deleteLocalAccount({ username, resourceVersion });
          done = `Account ${username} deleted.`;
          break;
      }
      this.panel.set(null);
      this.form.set({ ...empty });
      this.notice.set(`${done} Sign-in picks up the change within about two minutes.`);
      await this.load();
      this.focus('#accounts-notice');
    } catch (err) {
      // Passwords never outlive a request, whatever its outcome.
      this.form.update((x) => ({ ...x, password: '', confirm: '' }));
      if (err instanceof ConnectError && err.code === Code.Aborted) {
        this.panel.set(null);
        this.form.set({ ...empty });
        this.loadError.set(null);
        this.notice.set(null);
        await this.load();
        this.submitError.set(null);
        this.conflict.set(true);
        this.focus('#accounts-conflict');
      } else {
        this.submitError.set(describeError(err));
        this.focus('#account-error');
      }
    } finally {
      this.busy.set(false);
    }
  }

  /** The accounts changed while the admin was editing; the list was reloaded. */
  protected readonly conflict = signal(false);

  protected dismissConflict(): void {
    this.conflict.set(false);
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
