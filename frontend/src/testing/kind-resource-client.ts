import { Code, ConnectError, type Client } from '@connectrpc/connect';

import { type HostOperationsService } from '../app/gen/forge/v1alpha1/host_pb';
import { type ResourceService, WatchResponse_Type } from '../app/gen/forge/v1alpha1/resource_pb';
import { decodeObject, encodeObject, type KubeObject } from '../app/core/k8s';

interface Req {
  kind?: { kind: string };
  namespace?: string;
  labelSelector?: string;
  fieldSelector?: string;
}

/**
 * ResourceService fake that answers list calls by kind (pages that run
 * several live lists at once), keeps watches open until aborted, and records
 * writes, those of HostOperationsService included (asHostClient). Field selectors on metadata.name and label "exists" selectors are
 * applied, as the API server would.
 */
export class KindResourceClient {
  readonly writes: {
    op: 'create' | 'update' | 'delete' | 'deleteClaimedHost' | 'forceReleaseHost';
    dryRun: boolean;
    body: unknown;
  }[] = [];
  readonly checks: { kind: { kind: string }; verb: string; name?: string }[] = [];
  allowed = true;
  /** Refuse non-dry-run writes with this code. */
  failWrite: Code | null = null;
  /** Refuse dry runs with this code. */
  failDryRun: Code | null = null;
  /** Refuse list calls for these kinds with this code. */
  failList: { kinds: string[]; code: Code } | null = null;
  /** Kinds the user may list in single namespaces only. */
  namespacedOnly: string[] = [];
  /** When set, writes wait for it before answering (a request in flight). */
  gate: Promise<void> | null = null;

  constructor(readonly objects: Record<string, KubeObject[]> = {}) {}

  asClient(): Client<typeof ResourceService> {
    return this as unknown as Client<typeof ResourceService>;
  }

  asHostClient(): Client<typeof HostOperationsService> {
    return this as unknown as Client<typeof HostOperationsService>;
  }

  async list(req: Req) {
    if (this.failList?.kinds.includes(req.kind?.kind ?? '')) {
      throw new ConnectError('list refused', this.failList.code);
    }
    if (!req.namespace && this.namespacedOnly.includes(req.kind?.kind ?? '')) {
      throw new ConnectError('cluster-wide list refused', Code.PermissionDenied);
    }
    let items = this.objects[req.kind?.kind ?? ''] ?? [];
    if (req.namespace) {
      items = items.filter((o) => o.metadata.namespace === req.namespace);
    }
    const name = req.fieldSelector?.match(/^metadata\.name=(.+)$/)?.[1];
    if (name) {
      items = items.filter((o) => o.metadata.name === name);
    }
    if (req.labelSelector) {
      const key = req.labelSelector;
      items = items.filter((o) => o.metadata.labels && key in o.metadata.labels);
    }
    return {
      items: items.map((o) => ({ json: encodeObject(o) })),
      continue: '',
      resourceVersion: '100',
    };
  }

  private readonly watchers = new Set<{ kind: string; push: (ev: unknown) => void }>();

  /** Whether a watch of the kind is open. */
  watching(kind: string): boolean {
    return [...this.watchers].some((w) => w.kind === kind);
  }

  /** Delivers a watch event to every open watch of the kind. */
  emit(kind: string, type: 'ADDED' | 'MODIFIED' | 'DELETED', object: KubeObject): void {
    const ev = { type: WatchResponse_Type[type], object: { json: encodeObject(object) } };
    for (const w of this.watchers) {
      if (w.kind === kind) {
        w.push(ev);
      }
    }
  }

  async *watch(req: Req, opts: { signal?: AbortSignal } = {}) {
    const queue: unknown[] = [];
    let wake: (() => void) | null = null;
    const w = {
      kind: req.kind?.kind ?? '',
      push: (ev: unknown) => {
        queue.push(ev);
        wake?.();
      },
    };
    this.watchers.add(w);
    opts.signal?.addEventListener('abort', () => wake?.(), { once: true });
    try {
      while (!opts.signal?.aborted) {
        if (queue.length) {
          yield queue.shift();
          continue;
        }
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
    } finally {
      this.watchers.delete(w);
    }
    throw new ConnectError('aborted', Code.Canceled);
  }

  async checkAccess(req: { checks: { kind: { kind: string }; verb: string; name?: string }[] }) {
    this.checks.push(...req.checks);
    return { results: req.checks.map(() => ({ allowed: this.allowed })) };
  }

  async create(req: { object: { json: Uint8Array }; dryRun?: boolean }) {
    this.writes.push({ op: 'create', dryRun: !!req.dryRun, body: decodeObject(req.object.json) });
    this.fail(!!req.dryRun);
    return { result: { object: req.object, operations: [], warnings: [], dryRun: !!req.dryRun } };
  }

  async update(req: { object: { json: Uint8Array }; dryRun?: boolean }) {
    this.writes.push({ op: 'update', dryRun: !!req.dryRun, body: decodeObject(req.object.json) });
    await this.gate;
    this.fail(!!req.dryRun);
    return { result: { object: req.object, operations: [], warnings: [], dryRun: !!req.dryRun } };
  }

  async delete(req: { ref: unknown; resourceVersion: string; dryRun?: boolean }) {
    this.writes.push({ op: 'delete', dryRun: !!req.dryRun, body: req });
    await this.gate;
    this.fail(!!req.dryRun);
    return { result: { dryRun: !!req.dryRun } };
  }

  async deleteClaimedHost(req: { ref: unknown; resourceVersion: string; dryRun?: boolean }) {
    this.writes.push({ op: 'deleteClaimedHost', dryRun: !!req.dryRun, body: req });
    await this.gate;
    this.fail(!!req.dryRun);
    return { result: { dryRun: !!req.dryRun } };
  }

  async forceReleaseHost(req: { ref: unknown; resourceVersion: string }) {
    this.writes.push({ op: 'forceReleaseHost', dryRun: false, body: req });
    await this.gate;
    this.fail(false);
    return {};
  }

  async get(req: { ref: { kind: { kind: string }; namespace?: string; name: string } }) {
    const found = (this.objects[req.ref.kind.kind] ?? []).find(
      (o) =>
        o.metadata.name === req.ref.name &&
        (o.metadata.namespace ?? '') === (req.ref.namespace ?? ''),
    );
    if (!found) {
      throw new ConnectError('not found', Code.NotFound);
    }
    return { object: { json: encodeObject(found) } };
  }

  private fail(dryRun: boolean): void {
    const code = dryRun ? this.failDryRun : this.failWrite;
    if (code !== null) {
      throw new ConnectError('refused by the API server', code);
    }
  }
}
