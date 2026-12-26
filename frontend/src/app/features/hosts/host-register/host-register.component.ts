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
import { Router, RouterLink } from '@angular/router';
import { stringify } from 'yaml';

import { CREDENTIALS_CLIENT, RESOURCE_CLIENT, describeError } from '../../../core/api';
import { CapabilitiesService } from '../../../core/capabilities.service';
import { bootWarnings } from '../../../core/host-inspection';
import { encodeObject } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { NamespaceService } from '../../../core/namespace.service';
import {
  type FormErrors,
  type RegistrationForm,
  addressList,
  bmcHostOf,
  emptyForm,
  hostObject,
  caSecretFor,
  insecureTransport,
  secretNameFor,
  validate,
} from './registration';

type Step = 'form' | 'review';

const AUTO_INSPECT = 'beskar7.inspection-policy';

/**
 * Registers a PhysicalHost (ADR-0012): optionally writes a BMC credentials
 * Secret through the write-only credentials service, then creates the host.
 * Both are validated with server-side dry runs first. The password is held
 * only in this form and cleared once it has been written or abandoned.
 */
@Component({
  selector: 'app-host-register',
  imports: [RouterLink],
  templateUrl: './host-register.component.html',
  styleUrl: './host-register.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HostRegisterComponent {
  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly credentials = inject(CREDENTIALS_CLIENT);
  private readonly router = inject(Router);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly ns = inject(NamespaceService);
  private readonly caps = inject(CapabilitiesService);

  protected readonly form = signal<RegistrationForm>(emptyForm(this.ns.selected()));
  protected readonly step = signal<Step>('form');
  protected readonly showErrors = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** A Secret this page created whose host was then refused. */
  protected readonly leftover = signal<string | null>(null);
  /** Permission hints; the gateway enforces RBAC either way. */
  protected readonly canCreateHost = signal<boolean | null>(null);
  protected readonly canCreateSecret = signal<boolean | null>(null);

  protected readonly errors = computed<FormErrors>(() => validate(this.form()));
  protected readonly valid = computed(() => Object.keys(this.errors()).length === 0);
  protected readonly secretName = computed(() => secretNameFor(this.form()));
  protected readonly insecure = computed(() => insecureTransport(this.form()));
  protected readonly plainHttp = computed(() => this.form().address.startsWith('http://'));
  protected readonly addresses = computed(() => addressList(this.form()));
  protected readonly hostYaml = computed(() =>
    stringify(hostObject(this.form()), { lineWidth: 0, version: '1.1' }),
  );

  /** Beskar7 may be one that inspects hosts by itself (v0.17). */
  protected readonly canInspect = computed(
    () => this.caps.available(AUTO_INSPECT) || this.versionUnknown(),
  );
  protected readonly versionUnknown = computed(() => this.caps.undetermined(AUTO_INSPECT));
  /** What Beskar7 boots the server for once the host exists. */
  protected readonly boots = computed(() => bootWarnings(null, hostObject(this.form())));

  /** Last address host copied into the address list, to keep it in step until edited. */
  private autoAddress = '';

  constructor() {
    if (!this.ns.known().length) {
      void this.ns.refresh();
    }
    effect(() => {
      const f = this.form();
      untracked(() => void this.checkAccess(f.namespace, f.credentials === 'new'));
    });
  }

  private accessKey = '';

  private async checkAccess(namespace: string, newSecret: boolean): Promise<void> {
    const key = `${namespace}/${newSecret}`;
    if (!namespace || key === this.accessKey) {
      return;
    }
    this.accessKey = key;
    try {
      const res = await this.resources.checkAccess({
        checks: [
          { kind: Kinds.PhysicalHost, namespace, verb: 'create' },
          { kind: { group: '', kind: 'Secret' }, namespace, verb: 'create' },
        ],
      });
      if (key !== this.accessKey) {
        return;
      }
      this.canCreateHost.set(res.results[0]?.allowed ?? false);
      this.canCreateSecret.set(res.results[1]?.allowed ?? false);
    } catch {
      this.canCreateHost.set(null);
      this.canCreateSecret.set(null);
    }
  }

  protected set<K extends keyof RegistrationForm>(key: K, value: RegistrationForm[K]): void {
    if (key === 'credentials' || key === 'secretName') {
      // The notice describes reusing that Secret; it no longer applies.
      this.leftover.set(null);
    }
    this.form.update((f) => {
      const next = { ...f, [key]: value };
      if (key === 'address') {
        // Keep the authorized address list in step with the URL until edited.
        const h = bmcHostOf(String(value)) ?? '';
        if (f.bmcAddresses === this.autoAddress) {
          next.bmcAddresses = h;
          this.autoAddress = h;
        }
      }
      return next;
    });
  }

  protected onInput<K extends keyof RegistrationForm>(key: K, event: Event): void {
    this.set(key, (event.target as HTMLInputElement).value as RegistrationForm[K]);
  }

  protected toReview(): void {
    this.showErrors.set(true);
    this.error.set(null);
    if (!this.valid()) {
      this.focus('[aria-invalid=true]');
      return;
    }
    this.step.set('review');
    this.focus('#review-title');
  }

  protected back(): void {
    this.step.set('form');
    this.error.set(null);
    this.focus('#name');
  }

  protected async register(): Promise<void> {
    if (!this.valid() || this.busy()) {
      return;
    }
    const f = this.form();
    const host = { json: encodeObject(hostObject(f)) };
    const credReq = {
      namespace: f.namespace,
      name: secretNameFor(f),
      credentials: { username: f.username, password: f.password },
      bmcAddresses: addressList(f),
      insecureTransport: insecureTransport(f),
      caSecretName: caSecretFor(f),
    };
    this.busy.set(true);
    this.error.set(null);
    let created = false;
    try {
      // Validate both objects before writing either.
      await this.resources.create({ object: host, dryRun: true });
      if (f.credentials === 'new') {
        await this.credentials.createBMCCredentials({ ...credReq, dryRun: true });
        await this.credentials.createBMCCredentials(credReq);
        created = true;
        this.forgetPassword();
      }
      await this.resources.create({ object: host });
      this.forgetPassword();
      await this.router.navigate(['/hosts', f.namespace, f.name]);
    } catch (err) {
      if (created) {
        // The Secret exists now; a retry must reuse it, not create it again.
        this.leftover.set(credReq.name);
        this.form.update((x) => ({ ...x, credentials: 'existing', secretName: credReq.name }));
      }
      this.error.set(describeError(err));
      this.focus('[role=alert]');
    } finally {
      this.busy.set(false);
    }
  }

  private forgetPassword(): void {
    this.form.update((x) => ({ ...x, password: '' }));
  }

  private focus(selector: string): void {
    if (this.destroyRef.destroyed) {
      return; // e.g. the user navigated away while a request was in flight
    }
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }
}
