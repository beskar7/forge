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

import { RESOURCE_CLIENT, describeError } from '../../core/api';
import { bootWarnings } from '../../core/host-inspection';
import { type KubeObject, decodeObject, encodeObject } from '../../core/k8s';
import { noUpdateReason } from '../../core/edit-policy';
import type { KindId } from '../../core/kinds';
import { NamespaceService } from '../../core/namespace.service';
import { DiffViewComponent } from '../../shared/diff-view/diff-view.component';
import { type DiffItem, hasChanges, lineDiff, withContext } from '../../shared/line-diff';
import { editable, forDiff, toYaml } from '../../shared/yaml';
import {
  type Entry,
  type KindRule,
  desiredUpdate,
  entryName,
  groupOf,
  resolveDocuments,
} from './workspace';

type Stage = 'edit' | 'review' | 'done';

/** The review of one document. */
interface Reviewed {
  entry: Entry;
  name: string;
  action: 'create' | 'update' | 'unchanged' | 'refused';
  diff: DiffItem[];
  paths: string[];
  warnings: string[];
  error?: string;
  /** What apply sends. */
  desired?: KubeObject;
  outcome?: 'applied' | 'failed' | 'skipped' | 'not attempted';
  outcomeMessage?: string;
}

/** The most objects "Load from the cluster" reads. */
const MAX_LOAD = 5000;

/** Kinds offered for "Load from the cluster": not events or namespaces. */
const NOT_LOADABLE = new Set(['/Event', 'events.k8s.io/Event', '/Namespace']);

/**
 * Multi-document YAML: paste, read a local file or load objects from the
 * cluster; review every document as a server-side dry run against the live
 * object; then apply them in file order (ADR-0014). Every write goes
 * through the gateway's ordinary create and update, as the signed-in user.
 */
@Component({
  selector: 'app-workspace',
  imports: [DiffViewComponent],
  templateUrl: './workspace.component.html',
  styleUrl: './workspace.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceComponent {
  private readonly client = inject(RESOURCE_CLIENT);
  protected readonly ns = inject(NamespaceService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private destroyed = false;

  protected readonly stage = signal<Stage>('edit');
  protected readonly text = signal('');
  protected readonly kinds = signal<KindRule[] | null>(null);
  protected readonly kindsError = signal<string | null>(null);
  protected readonly reviewed = signal<Reviewed[]>([]);
  protected readonly error = signal<string | null>(null);
  protected readonly notice = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly loadKind = signal('');

  protected readonly loadable = computed(() =>
    (this.kinds() ?? []).filter(
      (k) => k.verbs.includes('list') && !NOT_LOADABLE.has(`${k.group}/${k.kind}`),
    ),
  );

  /** Apply needs every document reviewed without a refusal, and a change. */
  protected readonly canApply = computed(() => {
    const r = this.reviewed();
    return (
      r.length > 0 &&
      r.every((x) => x.action !== 'refused') &&
      r.some((x) => x.action === 'create' || x.action === 'update')
    );
  });

  protected readonly counts = computed(() => {
    const c = { create: 0, update: 0, unchanged: 0, refused: 0 };
    for (const r of this.reviewed()) {
      c[r.action]++;
    }
    return c;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => (this.destroyed = true));
    void this.loadKinds();
  }

  private async loadKinds(): Promise<void> {
    try {
      const res = await this.client.listKinds({});
      this.kinds.set(
        res.kinds.map((k) => ({
          group: k.kind?.group ?? '',
          kind: k.kind?.kind ?? '',
          namespaced: k.namespaced,
          versions: k.servedVersions,
          verbs: k.gatewayVerbs,
        })),
      );
    } catch (err) {
      this.kindsError.set(describeError(err));
    }
  }

  protected onText(event: Event): void {
    this.text.set((event.target as HTMLTextAreaElement).value);
  }

  protected async onFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.busy()) {
      return;
    }
    this.clearMessages();
    if (file.size > 2 * 1024 * 1024) {
      this.error.set(`${file.name} is larger than 2 MiB; split it into smaller files.`);
      return;
    }
    this.text.set(await file.text());
    this.notice.set(`Read ${file.name}. Nothing is sent until you review.`);
  }

  /** Replaces the text with every object of one kind in the selected namespace. */
  protected async loadFromCluster(): Promise<void> {
    const key = this.loadKind();
    const rule = this.loadable().find((k) => `${k.group}/${k.kind}` === key);
    if (!rule || this.busy()) {
      return;
    }
    this.clearMessages();
    this.busy.set(true);
    try {
      const objects: KubeObject[] = [];
      let cont = '';
      do {
        const res = await this.client.list({
          kind: { group: rule.group, kind: rule.kind },
          namespace: rule.namespaced ? this.ns.selected() : '',
          limit: BigInt(500),
          continue: cont,
        });
        objects.push(...res.items.map((i) => decodeObject<KubeObject>(i.json)));
        cont = res.continue;
      } while (cont && objects.length < MAX_LOAD);
      const truncated = !!cont;
      objects.sort((a, b) =>
        `${a.metadata.namespace ?? ''}/${a.metadata.name}`.localeCompare(
          `${b.metadata.namespace ?? ''}/${b.metadata.name}`,
        ),
      );
      this.text.set(objects.map((o) => toYaml(exported(o))).join('---\n'));
      const where = rule.namespaced ? this.ns.selected() || 'all namespaces' : 'the cluster';
      this.notice.set(
        objects.length
          ? `Loaded ${objects.length} ${rule.kind} object${objects.length === 1 ? '' : 's'} from ${where}, without status${truncated ? `; there are more, only the first ${MAX_LOAD} are shown` : ''}. Redacted values are shown as placeholders and an update keeps them. To copy objects to another namespace, also remove finalizers, owner references and redacted annotations, which Forge does not set on create.`
          : `No ${rule.kind} objects in ${where}.`,
      );
    } catch (err) {
      this.error.set(describeError(err));
    } finally {
      this.busy.set(false);
    }
  }

  protected async review(): Promise<void> {
    const kinds = this.kinds();
    if (!kinds || this.busy()) {
      return;
    }
    this.clearMessages();
    const entries = resolveDocuments(this.text(), kinds, this.ns.selected());
    if (!entries.length) {
      this.error.set(
        'There is nothing to review: paste YAML, read a file, or load from the cluster.',
      );
      return;
    }
    this.busy.set(true);
    try {
      const out: Reviewed[] = [];
      for (const e of entries) {
        out.push(await this.reviewOne(e));
      }
      this.reviewed.set(out);
      this.stage.set('review');
      this.focus('[data-focus=review]');
    } finally {
      this.busy.set(false);
    }
  }

  private async reviewOne(e: Entry): Promise<Reviewed> {
    const r: Reviewed = {
      entry: e,
      name: entryName(e),
      action: 'refused',
      diff: [],
      paths: [],
      warnings: [],
    };
    if (e.error || !e.object || !e.kind) {
      r.error = e.error ?? 'This document cannot be reviewed.';
      return r;
    }
    const doc = e.object;
    const kind: KindId & { version: string } = {
      ...e.kind,
      version: groupOf(doc.apiVersion).version,
    };
    let live: KubeObject | null = null;
    try {
      const res = await this.client.get({
        ref: { kind, namespace: doc.metadata.namespace ?? '', name: doc.metadata.name },
      });
      live = res.object ? decodeObject<KubeObject>(res.object.json) : null;
    } catch (err) {
      if (!(err instanceof ConnectError && err.code === Code.NotFound)) {
        r.error = describeError(err);
        return r;
      }
    }
    try {
      if (!live) {
        if (!e.verbs?.includes('create')) {
          r.error = `${doc.kind} does not exist, and Forge does not create ${doc.kind} objects.`;
          return r;
        }
        const res = await this.client.create({ object: { json: encodeObject(doc) }, dryRun: true });
        const result = res.result?.object ? decodeObject<KubeObject>(res.result.object.json) : doc;
        r.action = 'create';
        r.diff = withContext(lineDiff('', toYaml(forDiff(result))));
        r.warnings = [...(res.result?.warnings ?? []), ...bootWarnings(null, result)];
        r.desired = doc;
        return r;
      }
      if (!e.verbs?.includes('update')) {
        r.error = `${r.name} exists, and Forge does not change ${doc.kind} objects.`;
        return r;
      }
      const desired = desiredUpdate(doc, live);
      const res = await this.client.update({
        object: { json: encodeObject(desired) },
        dryRun: true,
      });
      const result = res.result?.object
        ? decodeObject<KubeObject>(res.result.object.json)
        : desired;
      const lines = lineDiff(toYaml(forDiff(live)), toYaml(forDiff(result)));
      const ops = res.result?.operations ?? [];
      r.action = ops.length && hasChanges(lines) ? 'update' : 'unchanged';
      const policy = r.action === 'update' ? noUpdateReason(e.kind) : null;
      if (policy) {
        r.action = 'refused';
        r.error = `${r.name} exists and this document changes it. ${policy}`;
      }
      r.diff = withContext(lines);
      r.paths = ops.map((op) => `${op.op} ${op.path}`);
      r.warnings = [...(res.result?.warnings ?? []), ...bootWarnings(live, result)];
      r.desired = desired;
      return r;
    } catch (err) {
      r.action = 'refused';
      r.error =
        err instanceof ConnectError || !(err instanceof Error) ? describeError(err) : err.message;
      return r;
    }
  }

  protected async apply(): Promise<void> {
    if (!this.canApply() || this.busy()) {
      return;
    }
    this.clearMessages();
    this.busy.set(true);
    const list = this.reviewed().map((r) => ({ ...r }));
    let failed = false;
    try {
      for (const r of list) {
        if (failed || this.destroyed) {
          r.outcome = 'not attempted';
          continue;
        }
        if (r.action === 'unchanged' || !r.desired) {
          r.outcome = 'skipped';
          continue;
        }
        try {
          const json = encodeObject(r.desired);
          const res =
            r.action === 'create'
              ? await this.client.create({ object: { json } })
              : await this.client.update({ object: { json } });
          r.outcome = 'applied';
          const w = res.result?.warnings ?? [];
          r.outcomeMessage = w.length ? `Warnings: ${w.join('; ')}` : '';
        } catch (err) {
          failed = true;
          r.outcome = 'failed';
          r.outcomeMessage =
            err instanceof ConnectError && err.code === Code.Aborted
              ? 'It changed since the review. Review again.'
              : describeError(err);
        }
        this.reviewed.set([...list]);
      }
    } finally {
      this.reviewed.set(list);
      this.stage.set('done');
      this.busy.set(false);
      this.focus('[data-focus=done]');
    }
  }

  protected backToEdit(): void {
    this.reviewed.set([]);
    this.clearMessages();
    this.stage.set('edit');
    this.focus('#yaml');
  }

  protected readonly applied = computed(() =>
    this.reviewed().filter((r) => r.outcome === 'applied'),
  );
  protected readonly failedOne = computed(() =>
    this.reviewed().find((r) => r.outcome === 'failed'),
  );

  private focus(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }

  private clearMessages(): void {
    this.error.set(null);
    this.notice.set(null);
  }
}

/** An object as exported: editable fields only, without server identity. */
export function exported(o: KubeObject): KubeObject {
  const c = editable(o);
  const md = c.metadata as unknown as Record<string, unknown>;
  for (const k of ['uid', 'resourceVersion', 'generation', 'creationTimestamp', 'selfLink']) {
    delete md[k];
  }
  return c;
}
