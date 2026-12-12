import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
} from '@angular/core';

import { toYaml } from '../yaml';
import type { FormState } from './form-state';
import {
  type FieldKind,
  type Json,
  type JsonObject,
  type JsonSchema,
  type Path,
  fieldKind,
  isRequired,
  labelFor,
  pathString,
} from './schema';

const SCALARS: FieldKind[] = ['string', 'enum', 'integer', 'number', 'boolean', 'int-or-string'];

/**
 * One field of a schema-derived form, rendering itself again for nested
 * groups and list items (ADR-0015). Every value lives in the FormState.
 */
@Component({
  selector: 'app-schema-field',
  templateUrl: './schema-field.component.html',
  styleUrl: './schema-field.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SchemaFieldComponent {
  readonly form = input.required<FormState>();
  readonly schema = input.required<JsonSchema>();
  readonly path = input.required<Path>();
  /** Label for list items, which have no key of their own. */
  readonly itemLabel = input<string | null>(null);
  /** The top-level group renders its fields without a frame. */
  readonly bare = input(false);

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly kind = computed(() => fieldKind(this.schema()));
  protected readonly policy = computed(() => this.form().policyAt(this.path()));
  protected readonly mode = computed(() => this.policy().mode ?? 'edit');
  protected readonly id = computed(() => this.form().id(this.path()));
  protected readonly key = computed(() => pathString(this.path()));
  protected readonly inList = computed(() => typeof this.path().at(-1) === 'number');
  protected readonly required = computed(
    () => !this.inList() && isRequired(this.form().root, this.path()),
  );

  protected readonly label = computed(() => {
    const own = this.itemLabel() ?? this.policy().label;
    if (own) {
      return own;
    }
    const last = this.path().at(-1);
    return typeof last === 'string' ? labelFor(last) : '';
  });

  protected readonly help = computed(() => this.policy().help ?? this.schema().description ?? '');
  protected readonly value = computed(() => this.form().get(this.path()));
  protected readonly raw = computed(() => this.form().rawAt(this.path()));
  protected readonly error = computed(() => this.form().errors().get(this.key()) ?? null);
  protected readonly disabled = computed(() => this.form().disabled());

  protected readonly warning = computed(() => {
    const w = this.policy().warn;
    return w ? w(this.value(), this.form().live()) : null;
  });

  /** What the input shows: typed text that did not parse, else the value. */
  protected readonly text = computed(() => {
    const r = this.raw();
    if (r) {
      return r.text;
    }
    const v = this.value();
    return v === undefined || v === null ? '' : String(v);
  });

  protected readonly describedBy = computed(() => {
    const ids = [];
    if (this.help() || this.defaultText()) {
      ids.push(this.id() + '-help');
    }
    if (this.error()) {
      ids.push(this.id() + '-error');
    }
    if (this.warning()) {
      ids.push(this.id() + '-warn');
    }
    return ids.length ? ids.join(' ') : null;
  });

  /** Lists and groups render only help and an error. */
  protected readonly groupDescribedBy = computed(() => {
    const ids = [];
    if (this.help()) {
      ids.push(this.id() + '-help');
    }
    if (this.error()) {
      ids.push(this.id() + '-error');
    }
    if (this.warning()) {
      ids.push(this.id() + '-warn');
    }
    return ids.length ? ids.join(' ') : null;
  });

  protected readonly defaultText = computed(() => {
    const d = this.schema().default;
    return d === undefined || d === null || typeof d === 'object' ? '' : String(d);
  });

  protected readonly children = computed(() => {
    const props = this.schema().properties ?? {};
    const req = new Set(this.schema().required ?? []);
    const keys = Object.keys(props);
    // Required fields first, then the rest, each in schema order.
    return [...keys.filter((k) => req.has(k)), ...keys.filter((k) => !req.has(k))].map((k) => ({
      key: k,
      schema: props[k],
      path: [...this.path(), k] as Path,
    }));
  });

  protected readonly items = computed(() => {
    const v = this.value();
    return Array.isArray(v) ? v.map((_, i) => [...this.path(), i] as Path) : [];
  });

  protected readonly itemsSchema = computed(() => this.schema().items ?? {});
  protected readonly itemName = computed(() => {
    const own = this.policy().item;
    if (own) {
      return own;
    }
    const l = this.label();
    return l ? `${l} entry` : 'Entry';
  });

  protected readonly entries = computed(() => {
    const v = this.value();
    return v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : [];
  });

  protected readonly canAddEntry = computed(() => !this.entries().some(([k]) => k === ''));

  protected readonly canAddItem = computed(() => {
    const max = this.schema().maxItems;
    return max === undefined || this.items().length < max;
  });

  protected readonly yaml = computed(() => {
    const v = this.value();
    return v === undefined ? '' : toYaml(v).trimEnd();
  });

  protected readonly display = computed(() => {
    const v = this.value();
    if (v === undefined || v === null || v === '') {
      return null;
    }
    return typeof v === 'object' ? null : String(v);
  });

  protected onText(event: Event): void {
    const text = (event.target as HTMLInputElement | HTMLSelectElement).value;
    const f = this.form();
    const path = this.path();
    const kind = this.kind();
    if (text === '' && !this.inList()) {
      f.remove(path);
      return;
    }
    switch (kind) {
      case 'boolean':
        f.set(path, text === 'true');
        return;
      case 'integer':
      case 'number': {
        const plain = kind === 'integer' ? /^-?\d+$/ : /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
        const n = plain.test(text.trim()) ? Number(text) : NaN;
        if (!Number.isFinite(n) || (kind === 'integer' && !Number.isInteger(n))) {
          f.setRaw(
            path,
            text,
            kind === 'integer' ? 'Must be a whole number.' : 'Must be a number.',
          );
          return;
        }
        if (Math.abs(n) > Number.MAX_SAFE_INTEGER) {
          f.setRaw(path, text, 'Too large to edit exactly here. Use the YAML tab or kubectl.');
          return;
        }
        f.set(path, n);
        return;
      }
      case 'int-or-string':
        // Only canonical integers become numbers: "007" stays text.
        f.set(path, /^-?(0|[1-9]\d{0,14})$/.test(text) ? Number(text) : text);
        return;
      default:
        f.set(path, text);
    }
  }

  protected addItem(): void {
    const items = this.itemsSchema();
    const k = fieldKind(items);
    const blank: Json = k === 'group' ? {} : k === 'integer' || k === 'number' ? 0 : '';
    const v = this.value();
    this.form().set(this.path(), [...(Array.isArray(v) ? v : []), blank]);
  }

  protected removeItem(path: Path): void {
    this.form().remove(path);
    this.focusAdd();
  }

  /** The removed row took focus with it: continue at the list's Add button. */
  private focusAdd(): void {
    afterNextRender(
      () => this.host.nativeElement.querySelector<HTMLElement>(`[id="${this.id()}-add"]`)?.focus(),
      { injector: this.injector },
    );
  }

  protected addEntry(): void {
    this.form().set([...this.path(), ''], '');
  }

  protected removeEntry(key: string): void {
    this.form().remove([...this.path(), key]);
    this.focusAdd();
  }

  protected renameEntry(oldKey: string, event: Event): void {
    const input = event.target as HTMLInputElement;
    const next = input.value;
    const f = this.form();
    const keyPath = [...this.path(), oldKey];
    f.dropRaw([...keyPath, '#key']);
    if (next === oldKey) {
      return;
    }
    const v = (this.value() ?? {}) as JsonObject;
    if (next === '__proto__') {
      f.setRaw([...keyPath, '#key'], next, 'This key cannot be edited here. Use the YAML tab.');
      return;
    }
    if (Object.hasOwn(v, next)) {
      f.setRaw([...keyPath, '#key'], next, `The key ${next} is already used.`);
      return;
    }
    const out: JsonObject = {};
    for (const [k, val] of Object.entries(v)) {
      out[k === oldKey ? next : k] = val;
    }
    f.set(this.path(), out);
  }

  protected setEntry(key: string, event: Event): void {
    this.form().set([...this.path(), key], (event.target as HTMLInputElement).value);
  }

  protected keyText(key: string): string {
    return this.form().rawAt([...this.path(), key, '#key'])?.text ?? key;
  }

  protected keyError(key: string): string | null {
    const f = this.form();
    return (
      f.rawAt([...this.path(), key, '#key'])?.error ??
      f.errors().get(pathString([...this.path(), key])) ??
      null
    );
  }

  protected entryId(index: number, part: string): string {
    return `${this.id()}-${index}-${part}`;
  }

  protected isScalar(k: FieldKind): boolean {
    return SCALARS.includes(k);
  }
}
