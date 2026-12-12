import { Code, ConnectError, type Client } from '@connectrpc/connect';

import type { ResourceService } from '../app/gen/forge/v1alpha1/resource_pb';
import { WatchResponse_Type } from '../app/gen/forge/v1alpha1/resource_pb';
import { encodeObject, type KubeObject } from '../app/core/k8s';

export type WatchStep =
  | { type: 'ADDED' | 'MODIFIED' | 'DELETED'; object: KubeObject; rv?: string }
  | { type: 'BOOKMARK'; rv: string }
  | { error: Code }
  | { wait: number }
  /** The server takes this long to answer; only as the first step. */
  | { answerAfter: number }
  | { end: true };

export interface ListCall {
  namespace: string;
  fieldSelector: string;
  continue: string;
}

/**
 * Scripted ResourceService client for live-list tests. Each list call takes
 * the next entry of `lists` (objects, a promise of objects, or an error code); each
 * watch call takes the next script of `watches`. A watch whose script has no
 * terminal step stays open until aborted.
 */
export class FakeResourceClient {
  readonly listCalls: ListCall[] = [];
  readonly watchCalls: { resourceVersion: string }[] = [];
  /** Watches past their script and not yet aborted. */
  openWatches = 0;
  readonly eventCalls: { uid: string }[] = [];
  /** Events returned by listEvents. */
  events: KubeObject[] = [];
  /** Answer to every access check. */
  allowed = true;

  constructor(
    private readonly lists: (KubeObject[] | Code | Promise<KubeObject[]>)[],
    private readonly watches: WatchStep[][] = [],
  ) {}

  asClient(): Client<typeof ResourceService> {
    return this as unknown as Client<typeof ResourceService>;
  }

  async list(req: { namespace?: string; fieldSelector?: string; continue?: string }) {
    this.listCalls.push({
      namespace: req.namespace ?? '',
      fieldSelector: req.fieldSelector ?? '',
      continue: req.continue ?? '',
    });
    const entry = this.lists.shift() ?? [];
    const next = entry instanceof Promise ? await entry : entry;
    if (typeof next === 'number') {
      throw new ConnectError('scripted', next);
    }
    return {
      items: next.map((o) => ({ json: encodeObject(o) })),
      continue: '',
      resourceVersion: '100',
    };
  }

  async checkAccess(req: { checks: unknown[] }) {
    return { results: req.checks.map(() => ({ allowed: this.allowed })) };
  }

  async listEvents(req: { involvedObject?: { uid?: string } }) {
    this.eventCalls.push({ uid: req.involvedObject?.uid ?? '' });
    return {
      items: this.events.map((o) => ({ json: encodeObject(o) })),
      continue: '',
      resourceVersion: '1',
    };
  }

  async *watch(
    req: { resourceVersion?: string },
    opts: { signal?: AbortSignal; onHeader?: (h: Headers) => void } = {},
  ) {
    this.watchCalls.push({ resourceVersion: req.resourceVersion ?? '' });
    const script = this.watches.shift() ?? [];
    if (script[0] && 'answerAfter' in script[0]) {
      const { answerAfter } = script[0];
      await new Promise((r) => setTimeout(r, answerAfter));
    }
    opts.onHeader?.(new Headers());
    for (const step of script) {
      await Promise.resolve();
      if ('answerAfter' in step) {
        continue;
      }
      if ('error' in step) {
        throw new ConnectError('scripted', step.error);
      }
      if ('wait' in step) {
        await new Promise((r) => setTimeout(r, step.wait));
        continue;
      }
      if ('end' in step) {
        return;
      }
      if (step.type === 'BOOKMARK') {
        yield { type: WatchResponse_Type.BOOKMARK, resourceVersion: step.rv };
        continue;
      }
      yield {
        type: WatchResponse_Type[step.type],
        object: { json: encodeObject(step.object) },
        resourceVersion: step.rv ?? step.object.metadata.resourceVersion,
      };
    }
    // Stay open until the consumer aborts.
    this.openWatches++;
    await new Promise<void>((resolve) => {
      if (opts.signal?.aborted) {
        resolve();
      }
      opts.signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    this.openWatches--;
    throw new ConnectError('aborted', Code.Canceled);
  }
}
