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
import { Router, RouterLink } from '@angular/router';
import { stringify } from 'yaml';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import { encodeObject } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { NamespaceService } from '../../../core/namespace.service';
import { PoolsAvailabilityComponent } from '../../../shared/pools-availability/pools-availability.component';
import {
  type PoolForm,
  type PoolFormErrors,
  emptyPoolForm,
  namespaceList,
  poolLabel,
  poolObject,
  validatePool,
} from '../pool-view';

type Step = 'form' | 'review';

/** Creates a PhysicalHostPool after a server-side dry run. */
@Component({
  selector: 'app-pool-create',
  imports: [RouterLink, PoolsAvailabilityComponent],
  templateUrl: './pool-create.component.html',
  styleUrl: './pool-create.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PoolCreateComponent {
  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly ns = inject(NamespaceService);

  protected readonly form = signal<PoolForm>(emptyPoolForm(this.ns.selected()));
  protected readonly step = signal<Step>('form');
  protected readonly showErrors = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canCreate = signal<boolean | null>(null);

  protected readonly errors = computed<PoolFormErrors>(() => validatePool(this.form()));
  protected readonly valid = computed(() => Object.keys(this.errors()).length === 0);
  protected readonly namespaces = computed(() => namespaceList(this.form()));
  protected readonly label = computed(() => poolLabel(this.form().name || '<name>'));
  protected readonly yaml = computed(() =>
    stringify(poolObject(this.form()), { lineWidth: 0, version: '1.1' }),
  );

  constructor() {
    void this.checkAccess();
  }

  private async checkAccess(): Promise<void> {
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.PhysicalHostPool, verb: 'create' }],
      });
      this.canCreate.set(res.results[0]?.allowed ?? false);
    } catch {
      this.canCreate.set(null);
    }
  }

  protected set<K extends keyof PoolForm>(key: K, value: PoolForm[K]): void {
    this.form.update((f) => ({ ...f, [key]: value }));
  }

  protected onInput(key: 'name' | 'hostNamespaces' | 'matchLabels', e: Event): void {
    this.set(key, (e.target as HTMLInputElement).value);
  }

  protected onAll(e: Event): void {
    this.set('allNamespaces', (e.target as HTMLInputElement).checked);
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

  protected async create(): Promise<void> {
    if (!this.valid() || this.busy()) {
      return;
    }
    const f = this.form();
    const object = { json: encodeObject(poolObject(f)) };
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.resources.create({ object, dryRun: true });
      await this.resources.create({ object });
      if (!this.destroyRef.destroyed) {
        await this.router.navigate(['/pools', f.name]);
      }
    } catch (err) {
      if (!this.destroyRef.destroyed) {
        this.error.set(describeError(err));
        this.focus('[role=alert]');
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
