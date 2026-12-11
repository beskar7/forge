import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';
import { YAMLParseError, parse, stringify } from 'yaml';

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

  private readonly client = inject(RESOURCE_CLIENT);

  protected readonly mode = signal<Mode>('view');
  protected readonly draft = signal('');
  protected readonly base = signal<KubeObject | null>(null);
  protected readonly preview = signal<Preview | null>(null);
  protected readonly error = signal<string | null>(null);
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
    effect(() => {
      const o = this.object();
      const kind = this.kind();
      if (!o) {
        return;
      }
      const key = `${kind.group}/${kind.kind}/${o.metadata.namespace ?? ''}/${o.metadata.name}`;
      if (key !== this.accessKey) {
        this.accessKey = key;
        untracked(() => void this.checkAccess(kind, o));
      }
    });
  }

  private async checkAccess(kind: KindId, o: KubeObject): Promise<void> {
    this.canEdit.set(null);
    try {
      const res = await this.client.checkAccess({
        checks: [
          { kind, namespace: o.metadata.namespace ?? '', name: o.metadata.name, verb: 'update' },
        ],
      });
      this.canEdit.set(res.results[0]?.allowed ?? false);
    } catch {
      this.canEdit.set(false);
    }
  }

  protected startEdit(): void {
    const o = this.object();
    if (!o) {
      return;
    }
    this.base.set(structuredClone(o));
    this.draft.set(this.text());
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('edit');
  }

  protected cancel(): void {
    this.base.set(null);
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('view');
  }

  /** Discards the draft and starts again from the live object. */
  protected restart(): void {
    this.startEdit();
  }

  protected backToEdit(): void {
    this.preview.set(null);
    this.clearMessages();
    this.mode.set('edit');
  }

  protected onDraft(event: Event): void {
    this.draft.set((event.target as HTMLTextAreaElement).value);
  }

  protected async review(): Promise<void> {
    const base = this.base();
    if (!base || this.busy()) {
      return;
    }
    this.clearMessages();
    let desired: KubeObject;
    try {
      desired = parseDraft(this.draft(), base);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
      return;
    }
    this.busy.set(true);
    try {
      const res = await this.client.update({
        object: { json: encodeObject(desired) },
        dryRun: true,
      });
      const result = res.result?.object
        ? decodeObject<KubeObject>(res.result.object.json)
        : desired;
      const lines = lineDiff(toYaml(editable(base)), toYaml(editable(result)));
      this.preview.set({
        diff: withContext(lines),
        changed: hasChanges(lines),
        paths: (res.result?.operations ?? []).map((op) => `${op.op} ${op.path}`),
        warnings: res.result?.warnings ?? [],
        desired,
      });
      this.mode.set('review');
    } catch (err) {
      this.showError(err);
    } finally {
      this.busy.set(false);
    }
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
      this.base.set(null);
      this.preview.set(null);
      this.mode.set('view');
      this.notice.set(warnings.length ? `Saved, with warnings: ${warnings.join('; ')}` : 'Saved.');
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

  private clearMessages(): void {
    this.error.set(null);
    this.errorStale.set(false);
    this.notice.set(null);
  }
}

/** The object without fields that are not edited through Forge. */
export function editable(o: KubeObject): KubeObject {
  const c = structuredClone(o) as KubeObject & { status?: unknown };
  delete c.status;
  delete (c.metadata as { managedFields?: unknown }).managedFields;
  return c;
}

export function toYaml(o: unknown): string {
  return stringify(o, { lineWidth: 0 });
}

/**
 * Parses the edited YAML and checks what the gateway would refuse anyway,
 * so the message can be specific. The edit is always based on the version
 * that was opened, whatever the text says.
 */
export function parseDraft(text: string, base: KubeObject): KubeObject {
  let value: unknown;
  try {
    value = parse(text, { uniqueKeys: true });
  } catch (err) {
    if (err instanceof YAMLParseError) {
      const at = err.linePos?.[0];
      throw new Error(
        `YAML error${at ? ` on line ${at.line}` : ''}: ${err.message.split('\n')[0]}`,
      );
    }
    throw err;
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
