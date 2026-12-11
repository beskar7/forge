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
import { parseDocument, stringify } from 'yaml';

import { RESOURCE_CLIENT, describeError } from '../../core/api';
import { type KubeObject, decodeObject, encodeObject } from '../../core/k8s';
import type { KindId } from '../../core/kinds';
import { type DiffItem, hasChanges, lineDiff, withContext } from '../line-diff';

type Mode = 'view' | 'edit' | 'review';

interface Preview {
  diff: DiffItem[];
  changed: boolean;
  paths: string[];
  warnings: string[];
  desired: KubeObject;
}

/**
 * Shows an object as YAML and, when the user may update it, edits it:
 * edit, review the server's dry-run result as a diff, then apply. The
 * gateway decides what may change (protected fields, redacted values,
 * resourceVersion); this component only explains its answers.
 *
 * status and managedFields are left out of the editable text: status is
 * written by controllers and managedFields by the API server.
 */
@Component({
  selector: 'app-resource-yaml',
  templateUrl: './resource-yaml.component.html',
  styleUrl: './resource-yaml.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ResourceYamlComponent {
  readonly kind = input.required<KindId>();
  readonly object = input.required<KubeObject | undefined>();
  /** When set, the object is shown but never edited here; the text says why. */
  readonly readOnlyReason = input<string | null>(null);

  private readonly client = inject(RESOURCE_CLIENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  /** Unique per instance, so several editors can share a page. */
  protected readonly uid = `yaml-${++instances}`;

  protected readonly mode = signal<Mode>('view');
  protected readonly draft = signal('');
  protected readonly base = signal<KubeObject | null>(null);
  protected readonly preview = signal<Preview | null>(null);
  protected readonly error = signal<string | null>(null);
  /** The error is about the YAML text itself (marks the editor invalid). */
  protected readonly errorInText = signal(false);
  protected readonly errorStale = signal(false);
  protected readonly notice = signal<string | null>(null);
  protected readonly busy = signal(false);
  /** null while unknown; the gateway enforces RBAC either way. */
  protected readonly canEdit = signal<boolean | null>(null);

  protected readonly text = computed(() => {
    const o = this.object();
    return o ? toYaml(editable(o)) : '';
  });

  /** The live object moved on since editing started. */
  protected readonly stale = computed(() => {
    const b = this.base();
    const o = this.object();
    return !!b && !!o && b.metadata.resourceVersion !== o.metadata.resourceVersion;
  });

  private accessKey = '';

  constructor() {
    // A read-only reason that arrives mid-edit ends the edit.
    effect(() => {
      if (this.readOnlyReason()) {
        untracked(() => {
          if (this.mode() !== 'view') {
            this.cancel();
          }
        });
      }
    });
    effect(() => {
      const o = this.object();
      const kind = this.kind();
      if (!o) {
        return;
      }
      const key = `${kind.group}/${kind.kind}/${o.metadata.namespace ?? ''}/${o.metadata.name}`;
      if (key !== this.accessKey) {
        const first = this.accessKey === '';
        this.accessKey = key;
        untracked(() => {
          // Another object: an open edit belonged to the previous one.
          if (!first && this.mode() !== 'view') {
            this.cancel();
          }
          void this.checkAccess(kind, o, key);
        });
      }
    });
  }

  private async checkAccess(kind: KindId, o: KubeObject, key: string): Promise<void> {
    this.canEdit.set(null);
    let allowed = false;
    try {
      const res = await this.client.checkAccess({
        checks: [
          { kind, namespace: o.metadata.namespace ?? '', name: o.metadata.name, verb: 'update' },
        ],
      });
      allowed = res.results[0]?.allowed ?? false;
    } catch {
      allowed = false;
    }
    if (key === this.accessKey) {
      this.canEdit.set(allowed);
    }
  }

  protected startEdit(): void {
    const o = this.object();
    if (!o || this.readOnlyReason()) {
      return;
    }
    const unsafe = unsafeIntegerPath(o);
    const merge = mergeKeyPath(o);
    if (unsafe || merge) {
      this.clearMessages();
      this.error.set(
        unsafe
          ? `${unsafe} holds a number too large for a browser to edit exactly. Edit this object with kubectl.`
          : `${merge} is a key named "<<", which YAML reads as a merge. Edit this object with kubectl.`,
      );
      return;
    }
    this.base.set(structuredClone(o));
    this.draft.set(this.text());
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('edit');
    this.focus('textarea');
  }

  protected cancel(): void {
    this.base.set(null);
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('view');
    this.focus('[data-focus=view]');
  }

  /** Discards the draft and starts again from the live object. */
  protected restart(): void {
    this.startEdit();
  }

  protected backToEdit(): void {
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('edit');
    this.focus('textarea');
  }

  protected onDraft(event: Event): void {
    this.draft.set((event.target as HTMLTextAreaElement).value);
  }

  protected async review(): Promise<void> {
    const base = this.base();
    if (!base || this.busy() || this.readOnlyReason()) {
      return;
    }
    this.clearMessages();
    const draft = this.draft();
    let desired: KubeObject;
    try {
      desired = parseDraft(draft, base);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
      this.errorInText.set(true);
      return;
    }
    this.busy.set(true);
    try {
      const res = await this.client.update({
        object: { json: encodeObject(desired) },
        dryRun: true,
      });
      // Ignore an answer to a request the user has since abandoned.
      if (this.base() !== base || this.mode() !== 'edit' || this.draft() !== draft) {
        return;
      }
      const result = res.result?.object
        ? decodeObject<KubeObject>(res.result.object.json)
        : desired;
      const lines = lineDiff(toYaml(forDiff(base)), toYaml(forDiff(result)));
      this.preview.set({
        diff: withContext(lines),
        changed: hasChanges(lines),
        paths: (res.result?.operations ?? []).map((op) => `${op.op} ${op.path}`),
        warnings: res.result?.warnings ?? [],
        desired,
      });
      this.mode.set('review');
      this.focus('[data-focus=review]');
    } catch (err) {
      if (this.base() === base && this.mode() === 'edit') {
        this.showError(err);
      }
    } finally {
      this.busy.set(false);
    }
  }

  protected async apply(): Promise<void> {
    const p = this.preview();
    if (!p || this.busy() || this.readOnlyReason()) {
      return;
    }
    this.clearMessages();
    this.busy.set(true);
    try {
      const res = await this.client.update({ object: { json: encodeObject(p.desired) } });
      const warnings = res.result?.warnings ?? [];
      this.base.set(null);
      this.preview.set(null);
      this.mode.set('view');
      this.notice.set(warnings.length ? `Saved, with warnings: ${warnings.join('; ')}` : 'Saved.');
      this.focus('[data-focus=view]');
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
    }
  }

  protected async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.text());
      this.notice.set('Copied to the clipboard.');
    } catch {
      this.notice.set('The browser did not allow copying. Select the text instead.');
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

  /** Moves focus after a mode switch removed the focused control. */
  private focus(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }

  private clearMessages(): void {
    this.errorInText.set(false);
    this.error.set(null);
    this.errorStale.set(false);
    this.notice.set(null);
  }
}

let instances = 0;

/** The object without fields that are not edited through Forge. */
export function editable(o: KubeObject): KubeObject {
  const c = structuredClone(o) as KubeObject & { status?: unknown };
  delete c.status;
  delete (c.metadata as { managedFields?: unknown }).managedFields;
  return c;
}

/** As editable, also without generation, which a spec change always bumps. */
function forDiff(o: KubeObject): KubeObject {
  const c = editable(o);
  delete (c.metadata as { generation?: unknown }).generation;
  return c;
}

/**
 * YAML 1.1 output quotes values such as "on", "yes" and "2024-01-01", so
 * kubectl (whose parser follows YAML 1.1) reads the copied text the same way.
 */
export function toYaml(o: unknown): string {
  return stringify(o, { lineWidth: 0, version: '1.1' });
}

/** The path of an integer JSON.parse may already have rounded, if any. */
export function unsafeIntegerPath(v: unknown, path = ''): string | null {
  if (typeof v === 'number') {
    return Number.isInteger(v) && !Number.isSafeInteger(v) ? path || '/' : null;
  }
  if (v && typeof v === 'object') {
    for (const [k, e] of Object.entries(v)) {
      const p = unsafeIntegerPath(e, `${path}/${k}`);
      if (p) {
        return p;
      }
    }
  }
  return null;
}

/** The path of a literal "<<" key, which YAML 1.1 would read as a merge. */
export function mergeKeyPath(v: unknown, path = ''): string | null {
  if (v && typeof v === 'object') {
    for (const [k, e] of Object.entries(v)) {
      const p = `${path}/${k}`;
      if (k === '<<' && !Array.isArray(v)) {
        return p;
      }
      const inner = mergeKeyPath(e, p);
      if (inner) {
        return inner;
      }
    }
  }
  return null;
}

/** Refuses values JSON cannot carry (binary, timestamps, infinities). */
function plainJsonPath(v: unknown, path = ''): string | null {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') {
    return null;
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) ? null : path || '/';
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const p = plainJsonPath(v[i], `${path}/${i}`);
      if (p) return p;
    }
    return null;
  }
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      const p = plainJsonPath(e, `${path}/${k}`);
      if (p) return p;
    }
    return null;
  }
  return path || '/';
}

/**
 * Parses the edited YAML and checks what the gateway would refuse anyway,
 * so the message can be specific. The edit is always based on the version
 * that was opened, whatever the text says.
 */
export function parseDraft(text: string, base: KubeObject): KubeObject {
  const doc = parseDocument(text, { uniqueKeys: true, version: '1.1' });
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) {
    const at = problem.linePos?.[0];
    throw new Error(
      `YAML error${at ? ` on line ${at.line}` : ''}: ${problem.message.split('\n')[0]}`,
    );
  }
  let value: unknown;
  try {
    value = doc.toJS();
  } catch (err) {
    throw new Error(`YAML error: ${err instanceof Error ? err.message : String(err)}`);
  }
  const bad = plainJsonPath(value);
  if (bad) {
    throw new Error(
      `${bad} is not a plain JSON value (binary, timestamp or infinite number). Quote it as a string.`,
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The YAML must be a single object.');
  }
  const o = value as KubeObject;
  const md = o.metadata as KubeObject['metadata'] | undefined;
  if (o.apiVersion !== base.apiVersion || o.kind !== base.kind) {
    throw new Error(`apiVersion and kind must stay ${base.apiVersion} ${base.kind}.`);
  }
  if (
    !md ||
    typeof md !== 'object' ||
    md.name !== base.metadata.name ||
    (md.namespace ?? '') !== (base.metadata.namespace ?? '')
  ) {
    throw new Error(
      'metadata.name and metadata.namespace cannot change. Create a new object instead.',
    );
  }
  md.resourceVersion = base.metadata.resourceVersion;
  return o;
}
