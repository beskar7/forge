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

import { USER_MANAGEMENT_CLIENT, describeError } from '../../core/api';
import { SessionService } from '../../core/session.service';
import {
  type AccessGrant,
  type AccessProfile,
  AccessSubject_Kind,
} from '../../gen/forge/v1alpha1/users_pb';

interface GrantForm {
  profile: string;
  kind: AccessSubject_Kind;
  name: string;
  namespace: string;
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Who manages a grant, in words. */
export function managedByLabel(m: string): string {
  switch (m) {
    case 'forge':
      return 'Forge';
    case 'helm':
      return 'Helm chart';
    default:
      return 'Other';
  }
}

/**
 * Who has which Forge profile (ADR-0024). A grant is previewed with a dry run
 * before it is made. Only grants Forge made can be revoked here; the chart's
 * bindings change with a Helm upgrade.
 */
@Component({
  selector: 'app-access',
  templateUrl: './access.component.html',
  styleUrl: './users.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccessComponent {
  private readonly client = inject(USER_MANAGEMENT_CLIENT);
  private readonly session = inject(SessionService);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly Kind = AccessSubject_Kind;
  protected readonly managedByLabel = managedByLabel;

  protected readonly profiles = signal<AccessProfile[]>([]);
  protected readonly grants = signal<AccessGrant[] | null>(null);
  protected readonly usernamePrefix = signal('');
  protected readonly groupsPrefix = signal('');
  protected readonly loading = signal(false);
  protected readonly loadError = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);

  protected readonly granting = signal(false);
  protected readonly form = signal<GrantForm>(this.emptyForm());
  protected readonly showErrors = signal(false);
  /** The dry run's answer; set while the admin reviews it. */
  protected readonly preview = signal<AccessGrant | null>(null);
  protected readonly busy = signal(false);
  protected readonly grantError = signal<string | null>(null);

  protected readonly revoking = signal<AccessGrant | null>(null);
  protected readonly revokeError = signal<string | null>(null);

  protected readonly profile = computed(() =>
    this.grantable().find((p) => p.name === this.form().profile),
  );
  /** The others are given in the chart's values only. */
  protected readonly grantable = computed(() => this.profiles().filter((p) => !p.chartOnly));
  protected readonly chartOnly = computed(() => this.profiles().filter((p) => p.chartOnly));
  protected readonly prefix = computed(() =>
    this.form().kind === AccessSubject_Kind.GROUP ? this.groupsPrefix() : this.usernamePrefix(),
  );
  protected readonly errors = computed(() => {
    const f = this.form();
    const out: { profile?: string; name?: string; namespace?: string } = {};
    if (!this.profile()) {
      out.profile = 'Choose a profile.';
    }
    const name = f.name.trim();
    if (name === '') {
      out.name = f.kind === AccessSubject_Kind.GROUP ? 'Enter a group.' : 'Enter a username.';
    } else if (/\s/.test(name)) {
      out.name = 'The name has no spaces.';
    } else if (this.prefix() !== '' && name.startsWith(this.prefix())) {
      out.name = `Enter the name without the prefix ${this.prefix()}.`;
    }
    const ns = f.namespace.trim();
    if (ns !== '' && !DNS_LABEL.test(ns)) {
      out.namespace = 'Not a namespace name.';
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
      const res = await this.client.listAccess({});
      this.profiles.set(res.profiles);
      this.grants.set(res.grants);
      this.usernamePrefix.set(res.usernamePrefix);
      this.groupsPrefix.set(res.groupsPrefix);
      this.loadError.set(null);
    } catch (err) {
      this.loadError.set(describeError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected profileOf(name: string): AccessProfile | undefined {
    return this.profiles().find((p) => p.name === name);
  }

  protected where(g: AccessGrant): string {
    if (g.namespace) {
      return g.namespace;
    }
    if (g.outsideProfile) {
      return 'All namespaces';
    }
    // Where it is bound, which may differ from where the profile is bound now.
    const bound = [...new Set(g.bindings.map((b) => b.namespace).filter(Boolean))].sort();
    if (bound.length) {
      return bound.join(', ');
    }
    const fixed = this.profileOf(g.profile)?.fixedNamespaces ?? [];
    return fixed.length ? fixed.join(', ') : 'All namespaces';
  }

  protected kindLabel(k: AccessSubject_Kind | undefined): string {
    switch (k) {
      case AccessSubject_Kind.GROUP:
        return 'Group';
      case AccessSubject_Kind.SERVICE_ACCOUNT:
        return 'ServiceAccount';
      default:
        return 'User';
    }
  }

  protected startGrant(): void {
    this.notice.set(null);
    this.closeRevoke();
    this.form.set(this.emptyForm());
    this.showErrors.set(false);
    this.preview.set(null);
    this.grantError.set(null);
    this.granting.set(true);
    this.focus('#grant-title');
  }

  protected cancelGrant(): void {
    this.granting.set(false);
    this.preview.set(null);
    this.grantError.set(null);
    this.focus('#grant-start');
  }

  protected onInput(field: keyof GrantForm, e: Event): void {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const value = field === 'kind' ? Number(t.value) : t.value;
    this.form.update((f) => {
      const next = { ...f, [field]: value };
      // A profile in fixed namespaces, or one that is cluster-wide only, has
      // no namespace to choose.
      if (field === 'profile' && !this.canChooseNamespace(String(value))) {
        next.namespace = '';
      }
      return next;
    });
    // The preview no longer matches the form.
    this.preview.set(null);
  }

  protected canChooseNamespace(profile: string): boolean {
    const p = this.profileOf(profile);
    return !!p && p.namespaced && p.fixedNamespaces.length === 0;
  }

  protected onGrantKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancelGrant();
    }
  }

  private request(dryRun: boolean) {
    const f = this.form();
    return {
      profile: f.profile,
      subject: { kind: f.kind, name: f.name.trim() },
      namespace: this.canChooseNamespace(f.profile) ? f.namespace.trim() : '',
      dryRun,
    };
  }

  /** First press: dry run and show what would be made. Second: make it. */
  protected async submitGrant(): Promise<void> {
    if (this.busy()) {
      return;
    }
    this.showErrors.set(true);
    if (!this.valid()) {
      this.focus('[aria-invalid="true"]');
      return;
    }
    const confirming = this.preview() !== null;
    const form = this.form();
    this.busy.set(true);
    this.grantError.set(null);
    try {
      const res = await this.client.grantAccess(this.request(!confirming));
      if (!confirming) {
        if (form !== this.form()) {
          // The answer is about what the form held before.
          this.grantError.set('The form changed while it was checked. Review it again.');
          this.focus('#grant-error');
          return;
        }
        this.preview.set(res.grant ?? null);
        this.focus('#grant-preview');
        return;
      }
      const g = res.grant;
      this.granting.set(false);
      this.preview.set(null);
      this.notice.set(
        `Granted ${g?.profile ?? this.form().profile} to ${g?.subject?.kubernetesName || this.form().name.trim()}. It applies to new requests at once.`,
      );
      await this.load();
      this.focus('#access-notice');
    } catch (err) {
      this.preview.set(null);
      this.grantError.set(describeError(err));
      this.focus('#grant-error');
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Whether a grant applies to the signed-in user, directly or through one of
   * their groups. Both sides are Kubernetes names, prefixes included.
   */
  protected appliesToMe(g: AccessGrant): boolean {
    const me = this.session.user();
    const name = g.subject?.kubernetesName;
    if (!me || !name) {
      return false;
    }
    return g.subject?.kind === AccessSubject_Kind.USER
      ? name === me.username
      : me.groups.includes(name);
  }

  protected startRevoke(g: AccessGrant): void {
    this.notice.set(null);
    this.granting.set(false);
    this.revokeError.set(null);
    this.revoking.set(g);
    this.focus('#revoke-title');
  }

  protected cancelRevoke(): void {
    const id = this.revoking()?.id;
    this.closeRevoke();
    this.focus(id ? `[data-grant="${id}"]` : '#grant-start');
  }

  private closeRevoke(): void {
    this.revoking.set(null);
    this.revokeError.set(null);
  }

  protected onRevokeKey(e: KeyboardEvent): void {
    if (e.key === 'Escape' && !this.busy()) {
      e.preventDefault();
      this.cancelRevoke();
    }
  }

  protected async revoke(): Promise<void> {
    const g = this.revoking();
    if (!g || this.busy()) {
      return;
    }
    this.busy.set(true);
    this.revokeError.set(null);
    try {
      await this.client.revokeAccess({ id: g.id, dryRun: false });
      this.closeRevoke();
      this.notice.set(`Revoked ${g.profile} from ${g.subject?.kubernetesName ?? g.subject?.name}.`);
      await this.load();
      this.focus('#access-notice');
    } catch (err) {
      this.revokeError.set(describeError(err));
      this.focus('#revoke-error');
    } finally {
      this.busy.set(false);
    }
  }

  private emptyForm(): GrantForm {
    return { profile: '', kind: AccessSubject_Kind.GROUP, name: '', namespace: '' };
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
