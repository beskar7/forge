import { Code, ConnectError, type Client } from '@connectrpc/connect';

import type { ResourceService } from '../app/gen/forge/v1alpha1/resource_pb';
import { decodeObject, encodeObject, type KubeObject } from '../app/core/k8s';

interface Req {
  kind?: { kind: string };
  labelSelector?: string;
  fieldSelector?: string;
}

/**
 * ResourceService fake that answers list calls by kind (pages that run
 * several live lists at once), keeps watches open until aborted, and records
 * writes. Field selectors on metadata.name and label "exists" selectors are
 * applied, as the API server would.
 */
export class KindResourceClient {
  readonly writes: { op: 'create' | 'delete'; dryRun: boolean; body: unknown }[] = [];
  readonly checks: { kind: { kind: string }; verb: string; name?: string }[] = [];
  allowed = true;
  /** Refuse non-dry-run writes with this code. */
  failWrite: Code | null = null;
  /** Refuse dry runs with this code. */
  failDryRun: Code | null = null;

  constructor(readonly objects: Record<string, KubeObject[]> = {}) {}

  asClient(): Client<typeof ResourceService> {
    return this as unknown as Client<typeof ResourceService>;
  }

  async list(req: Req) {
    let items = this.objects[req.kind?.kind ?? ''] ?? [];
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

  async *watch(_req: Req, opts: { signal?: AbortSignal } = {}) {
    await new Promise<void>((resolve) => {
      if (opts.signal?.aborted) {
        resolve();
      }
      opts.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    yield* [];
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

  async delete(req: { ref: unknown; resourceVersion: string; dryRun?: boolean }) {
    this.writes.push({ op: 'delete', dryRun: !!req.dryRun, body: req });
    this.fail(!!req.dryRun);
    return { result: { dryRun: !!req.dryRun } };
  }

  private fail(dryRun: boolean): void {
    const code = dryRun ? this.failDryRun : this.failWrite;
    if (code !== null) {
      throw new ConnectError('refused by the API server', code);
    }
  }
}
