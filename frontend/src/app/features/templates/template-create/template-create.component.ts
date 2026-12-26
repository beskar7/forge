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
import { stringify } from 'yaml';

import { RESOURCE_CLIENT, describeError } from '../../../core/api';
import {
  type Beskar7MachineTemplate,
  type PhysicalHostPool,
  decodeObject,
  encodeObject,
} from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { NamespaceService } from '../../../core/namespace.service';
import {
  MAX_PCI_ROWS,
  type PciRow,
  type PciRowErrors,
  type TemplateForm,
  type TemplateFormErrors,
  emptyPciRow,
  emptyTemplateForm,
  formFromTemplate,
  templateObject,
  validateTemplate,
} from '../template-view';

type PciKey = keyof PciRowErrors;
type Step = 'form' | 'review';
type TextKey = Exclude<
  keyof TemplateForm,
  'digestMode' | 'targetImageLayout' | 'matchAt' | 'pciDevices' | 'carried'
>;

/**
 * Creates a Beskar7MachineTemplate after a server-side dry run, from scratch
 * or as an editable clone of an existing one (?from=namespace/name).
 */
@Component({
  selector: 'app-template-create',
  imports: [RouterLink],
  templateUrl: './template-create.component.html',
  styleUrl: './template-create.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TemplateCreateComponent {
  /** namespace/name of the template to clone, from the query string. */
  readonly from = input<string>();

  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly router = inject(Router);
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly ns = inject(NamespaceService);

  /** Pool names for suggestions only, read once; listing them may be denied. */
  protected readonly poolNames = signal<string[]>([]);

  protected readonly form = signal<TemplateForm>(emptyTemplateForm(this.ns.selected()));
  protected readonly source = signal<string | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly loading = signal(false);
  protected readonly step = signal<Step>('form');
  protected readonly showErrors = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** Permission hint; the gateway enforces RBAC either way. */
  protected readonly canCreate = signal<boolean | null>(null);
  private accessKey = '';
  private loadKey = '';
  private accessTimer: ReturnType<typeof setTimeout> | undefined;

  protected readonly errors = computed<TemplateFormErrors>(() => validateTemplate(this.form()));
  protected readonly valid = computed(() => Object.keys(this.errors()).length === 0);
  /** Only the namespace matters for the permission check (equal values do not re-run it). */
  private readonly namespace = computed(() => this.form().namespace);
  protected readonly yaml = computed(() =>
    stringify(templateObject(this.form()), { lineWidth: 0, version: '1.1' }),
  );
  /** The cloned template has a layout this form does not know. */
  protected readonly otherLayout = computed(
    () => 'targetImageLayout' in (this.form().carried.spec ?? {}),
  );
  protected readonly maxPciRows = MAX_PCI_ROWS;
  protected readonly carriedNote = computed(() => {
    const c = this.form().carried;
    return [
      c.metadata ? 'the labels and annotations given to each machine' : '',
      c.matchExpressions?.length ? 'set-based host selector rules' : '',
      ...Object.keys(c.spec ?? {}).map((k) => `spec.${k}`),
      ...Object.keys(c.hardware ?? {}).map((k) => `spec.hardwareRequirements.${k}`),
      ...new Set(
        this.form().pciDevices.flatMap((r) =>
          Object.keys(r.carried ?? {}).map((k) => `spec.hardwareRequirements.pciDevices[].${k}`),
        ),
      ),
    ].filter(Boolean);
  });

  constructor() {
    effect(() => {
      const from = this.from();
      untracked(() => void this.loadSource(from));
    });
    effect(() => {
      const namespace = this.namespace();
      untracked(() => {
        clearTimeout(this.accessTimer);
        this.canCreate.set(null);
        this.accessTimer = setTimeout(() => void this.checkAccess(namespace), 400);
      });
    });
    this.destroyRef.onDestroy(() => clearTimeout(this.accessTimer));
    void this.loadPools();
  }

  private async loadPools(): Promise<void> {
    try {
      const res = await this.resources.list({ kind: Kinds.PhysicalHostPool });
      if (!this.destroyRef.destroyed) {
        this.poolNames.set(
          res.items.map((i) => decodeObject<PhysicalHostPool>(i.json).metadata.name).sort(),
        );
      }
    } catch {
      // Suggestions only.
    }
  }

  private async loadSource(from: string | undefined): Promise<void> {
    const wasClone = this.source() !== null || this.loading();
    this.loadKey = from ?? '';
    this.source.set(null);
    this.loadError.set(null);
    this.loading.set(false);
    if (!from) {
      if (wasClone) {
        // Leaving a clone for a plain create: start from an empty form.
        this.form.set(emptyTemplateForm(this.ns.selected()));
        this.step.set('form');
        this.showErrors.set(false);
      }
      return;
    }
    const slash = from.indexOf('/');
    const namespace = slash > 0 ? from.slice(0, slash) : '';
    const name = slash > 0 ? from.slice(slash + 1) : '';
    if (!namespace || !name) {
      this.loadError.set(`"${from}" is not namespace/name.`);
      return;
    }
    this.loading.set(true);
    try {
      const res = await this.resources.list({
        kind: Kinds.Beskar7MachineTemplate,
        namespace,
        fieldSelector: `metadata.name=${name}`,
      });
      if (this.loadKey !== from || this.destroyRef.destroyed) {
        return;
      }
      const item = res.items[0];
      if (!item) {
        this.loadError.set(`Template ${from} was not found, or you cannot read it.`);
        return;
      }
      this.form.set(formFromTemplate(decodeObject<Beskar7MachineTemplate>(item.json)));
      this.source.set(from);
      this.step.set('form');
    } catch (err) {
      if (this.loadKey === from) {
        this.loadError.set(describeError(err));
      }
    } finally {
      if (this.loadKey === from) {
        this.loading.set(false);
      }
    }
  }

  private async checkAccess(namespace: string): Promise<void> {
    this.accessKey = namespace;
    this.canCreate.set(null);
    if (!namespace) {
      return;
    }
    try {
      const res = await this.resources.checkAccess({
        checks: [{ kind: Kinds.Beskar7MachineTemplate, namespace, verb: 'create' }],
      });
      if (this.accessKey === namespace) {
        this.canCreate.set(res.results[0]?.allowed ?? false);
      }
    } catch {
      if (this.accessKey === namespace) {
        this.canCreate.set(null);
      }
    }
  }

  protected onInput(key: TextKey, e: Event): void {
    const value = (e.target as HTMLInputElement).value;
    this.form.update((f) => ({ ...f, [key]: value }));
  }

  protected setDigestMode(mode: TemplateForm['digestMode']): void {
    this.form.update((f) => ({ ...f, digestMode: mode }));
  }

  protected setLayout(layout: TemplateForm['targetImageLayout']): void {
    this.form.update((f) => {
      const spec = { ...f.carried.spec };
      delete spec['targetImageLayout'];
      const carried = { ...f.carried, spec: Object.keys(spec).length ? spec : undefined };
      return { ...f, targetImageLayout: layout, carried };
    });
  }

  protected onMatchAt(e: Event): void {
    const v = (e.target as HTMLSelectElement).value as TemplateForm['matchAt'];
    this.form.update((f) => ({ ...f, matchAt: v }));
  }

  protected onPci(index: number, key: PciKey, e: Event): void {
    const value = (e.target as HTMLInputElement).value;
    this.setPci((rows) => rows.map((r, i) => (i === index ? { ...r, [key]: value } : r)));
  }

  protected addPci(): void {
    const index = this.form().pciDevices.length;
    if (index < MAX_PCI_ROWS) {
      this.setPci((rows) => [...rows, emptyPciRow()]);
      this.focus(`#pci-${index}-vendorID`);
    }
  }

  protected removePci(index: number): void {
    this.setPci((rows) => rows.filter((_, i) => i !== index));
    const left = this.form().pciDevices.length;
    this.focus(left ? `#pci-${Math.min(index, left - 1)}-remove` : '#pci-add');
  }

  private setPci(change: (rows: PciRow[]) => PciRow[]): void {
    this.form.update((f) => ({ ...f, pciDevices: change(f.pciDevices) }));
  }

  protected pciError(index: number, key: PciKey): string | null {
    return (this.showErrors() && this.errors().pciDevices?.[index]?.[key]) || null;
  }

  /** aria-describedby for a field: its hint, plus its error when shown. */
  protected describedBy(key: keyof TemplateFormErrors, hint?: string): string | null {
    const ids = [hint, this.showErrors() && this.errors()[key] ? `err-${key}` : '']
      .filter(Boolean)
      .join(' ');
    return ids || null;
  }

  protected invalid(key: keyof TemplateFormErrors): true | null {
    return this.showErrors() && this.errors()[key] ? true : null;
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
    const object = { json: encodeObject(templateObject(f)) };
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.resources.create({ object, dryRun: true });
      await this.resources.create({ object });
      if (!this.destroyRef.destroyed) {
        await this.router.navigate(['/templates', f.namespace, f.name]);
      }
    } catch (err) {
      if (!this.destroyRef.destroyed) {
        this.error.set(describeError(err));
        this.focus('#create-error');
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
