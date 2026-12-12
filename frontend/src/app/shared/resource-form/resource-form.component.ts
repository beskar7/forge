import {
  ChangeDetectionStrategy,
  Component,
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
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT, describeError } from '../../core/api';
import { type KubeObject, decodeObject, encodeObject } from '../../core/k8s';
import type { KindId } from '../../core/kinds';
import { DiffViewComponent } from '../diff-view/diff-view.component';
import { type UpdatePreview, previewUpdate } from '../mutation';
import { FormState, type FormPolicy } from '../schema-form/form-state';
import type { JsonSchema } from '../schema-form/schema';
import { SchemaFieldComponent } from '../schema-form/schema-field.component';
import { unsafeIntegerPath } from '../yaml';

type Mode = 'edit' | 'review';

/**
 * Edits an object's spec with a form derived from the kind's published
 * schema (ADR-0015), then reviews the server's dry-run result as a diff
 * and applies it, like the YAML editor. Fields the form does not show
 * keep their value.
 */
@Component({
  selector: 'app-resource-form',
  templateUrl: './resource-form.component.html',
  styleUrl: './resource-form.component.scss',
  imports: [DiffViewComponent, SchemaFieldComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ResourceFormComponent {
  readonly kind = input.required<KindId>();
  readonly object = input.required<KubeObject | undefined>();
  readonly policy = input<FormPolicy>({});

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly uid = `form-${++instances}`;
  protected readonly form = signal<FormState | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly mode = signal<Mode>('edit');
  protected readonly base = signal<KubeObject | null>(null);
  protected readonly preview = signal<UpdatePreview | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly errorStale = signal(false);
  protected readonly notice = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly canEdit = signal<boolean | null>(null);
  protected readonly blocked = signal<string | null>(null);

  protected readonly dirty = computed(() => {
    const f = this.form();
    const b = this.base();
    return !!f && !!b && f.dirtyAgainst(b);
  });

  protected readonly stale = computed(() => {
    const b = this.base();
    const o = this.object();
    return !!b && !!o && b.metadata.resourceVersion !== o.metadata.resourceVersion;
  });

  protected readonly invalidCount = computed(() => this.form()?.errors().size ?? 0);

  private loadedKind = '';
  private accessKey = '';

  constructor() {
    effect(() => {
      const kind = this.kind();
      const key = `${kind.group}/${kind.kind}`;
      if (key !== this.loadedKind) {
        this.loadedKind = key;
        untracked(() => void this.loadSchema(kind));
      }
    });
    effect(() => {
      const o = this.object();
      const f = this.form();
      if (!o || !f) {
        return;
      }
      untracked(() => {
        const key = `${o.metadata.namespace ?? ''}/${o.metadata.name}`;
        if (key !== this.accessKey) {
          const switched = this.accessKey !== '';
          this.accessKey = key;
          void this.checkAccess(o, key);
          if (switched) {
            this.base.set(null);
            this.preview.set(null);
            this.mode.set('edit');
            this.clearMessages();
          }
        }
        // An untouched form follows the live object; an edited one keeps
        // its base and shows that it is stale.
        const b = this.base();
        if (!b || (this.mode() === 'edit' && !f.dirtyAgainst(b))) {
          this.rebase(o, f);
        }
      });
    });
  }

  private async loadSchema(kind: KindId): Promise<void> {
    this.form.set(null);
    this.loadError.set(null);
    try {
      const res = await this.client.getSchema({ kind: { group: kind.group, kind: kind.kind } });
      const schema = JSON.parse(new TextDecoder().decode(res.openapiV3Json)) as JsonSchema;
      const spec = schema.properties?.['spec'];
      if (!spec) {
        this.loadError.set(
          `The cluster publishes no schema for ${kind.kind} spec. Use the YAML tab.`,
        );
        return;
      }
      const f = new FormState(spec, this.policy(), () => this.base() ?? this.object()!, this.uid);
      f.disabled.set(this.canEdit() !== true);
      this.form.set(f);
    } catch (err) {
      this.loadError.set(`The schema could not be read: ${describeError(err)} Use the YAML tab.`);
    }
  }

  private async checkAccess(o: KubeObject, key: string): Promise<void> {
    this.canEdit.set(null);
    this.form()?.disabled.set(true);
    let allowed = false;
    try {
      const res = await this.client.checkAccess({
        checks: [
          {
            kind: this.kind(),
            namespace: o.metadata.namespace ?? '',
            name: o.metadata.name,
            verb: 'update',
          },
        ],
      });
      allowed = res.results[0]?.allowed ?? false;
    } catch {
      allowed = false;
    }
    if (key === this.accessKey) {
      this.canEdit.set(allowed);
      this.form()?.disabled.set(!allowed || !!this.blocked());
    }
  }

  private rebase(o: KubeObject, f: FormState): void {
    this.base.set(structuredClone(o));
    f.reset(o);
    const unsafe = unsafeIntegerPath(o);
    this.blocked.set(
      unsafe
        ? `${unsafe} holds a number too large for a browser to edit exactly. Edit this object with kubectl.`
        : null,
    );
    f.disabled.set(this.canEdit() !== true || !!unsafe);
  }

  /** Discards the edits and starts again from the live object. */
  protected restart(): void {
    const o = this.object();
    const f = this.form();
    if (!o || !f) {
      return;
    }
    this.clearMessages();
    this.preview.set(null);
    this.mode.set('edit');
    this.rebase(o, f);
    this.focus('[data-focus=form]');
  }

  protected async review(): Promise<void> {
    const f = this.form();
    const base = this.base();
    if (!f || !base || this.busy() || f.disabled()) {
      return;
    }
    this.clearMessages();
    const n = f.errors().size;
    if (n) {
      this.error.set(n === 1 ? 'One field needs attention.' : `${n} fields need attention.`);
      this.focus('[aria-invalid=true]');
      return;
    }
    this.busy.set(true);
    // The form is locked while the server checks it, and an answer for an
    // older draft is dropped, so the review always matches what is sent.
    f.disabled.set(true);
    const draft = f.draft();
    let reviewing = false;
    try {
      const preview = await previewUpdate(this.client, base, f.desired(base));
      if (this.base() !== base || this.mode() !== 'edit' || f.draft() !== draft) {
        return;
      }
      this.preview.set(preview);
      this.mode.set('review');
      reviewing = true;
      this.focus('[data-focus=review]');
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
      if (!reviewing) {
        f.disabled.set(this.canEdit() !== true || !!this.blocked());
      }
    }
  }

  protected backToEdit(): void {
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('edit');
    this.form()?.disabled.set(this.canEdit() !== true || !!this.blocked());
    this.focus('[data-focus=form]');
  }

  protected async apply(): Promise<void> {
    const p = this.preview();
    if (!p || this.busy()) {
      return;
    }
    this.clearMessages();
    this.busy.set(true);
    try {
      const res = await this.client.update({ object: { json: encodeObject(p.desired) } });
      const warnings = res.result?.warnings ?? [];
      this.preview.set(null);
      this.mode.set('edit');
      // Continue from the saved object; the watch brings the same version.
      const saved = res.result?.object
        ? decodeObject<KubeObject>(res.result.object.json)
        : this.object();
      const f = this.form();
      if (saved && f) {
        this.rebase(saved, f);
      }
      this.notice.set(warnings.length ? `Saved, with warnings: ${warnings.join('; ')}` : 'Saved.');
      this.focus('[data-focus=form]');
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
    }
  }

  private showError(err: unknown): void {
    const stale = err instanceof ConnectError && err.code === Code.Aborted;
    this.errorStale.set(stale);
    this.error.set(
      stale
        ? 'The object changed since you started editing. Start again from the current version; your edits are not kept.'
        : describeError(err),
    );
  }

  private focus(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }

  private clearMessages(): void {
    this.error.set(null);
    this.errorStale.set(false);
    this.notice.set(null);
  }
}

let instances = 0;
