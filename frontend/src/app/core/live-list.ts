import {
  DestroyRef,
  Injector,
  Signal,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Code, ConnectError, type Client } from '@connectrpc/connect';

import { ResourceService, WatchResponse_Type } from '../gen/forge/v1alpha1/resource_pb';
import { RESOURCE_CLIENT, describeError } from './api';
import { decodeObject, type KubeObject } from './k8s';
import type { KindId } from './kinds';

export type LiveStatus = 'loading' | 'live' | 'reconnecting' | 'error';

export interface LiveListOptions {
  /** Namespace to list; '' lists all namespaces the user may list. */
  namespace?: () => string;
  labelSelector?: () => string;
  fieldSelector?: () => string;
  /** Upper bound on items kept in memory. */
  maxItems?: number;
}

export interface LiveList<T extends KubeObject> {
  items: Signal<T[]>;
  status: Signal<LiveStatus>;
  error: Signal<string | null>;
  /** True when the item cap was reached and the list is incomplete. */
  truncated: Signal<boolean>;
  /** Time of the last successful list or event. */
  updatedAt: Signal<Date | null>;
  reload(): void;
}

const PAGE = 500;
const DEFAULT_MAX = 5000;

/** Delay before retry n (0-based): exponential from 1s to 30s with full jitter. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const cap = Math.min(30_000, 1000 * 2 ** attempt);
  return Math.round(cap / 2 + (random() * cap) / 2);
}

function key(o: KubeObject): string {
  return o.metadata.uid || `${o.metadata.namespace ?? ''}/${o.metadata.name}`;
}

function isAbort(err: unknown): boolean {
  return (
    (err instanceof ConnectError && err.code === Code.Canceled) ||
    (err instanceof DOMException && err.name === 'AbortError')
  );
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

/**
 * Lists a kind and keeps the result current with a watch stream. The watch
 * resumes from its last resource version when the server ends it, relists
 * when the version has expired, and retries other failures with jittered
 * exponential backoff. Permission errors stop the loop.
 *
 * Must be called in an injection context.
 */
export function liveList<T extends KubeObject>(
  kind: KindId,
  opts: LiveListOptions = {},
): LiveList<T> {
  const client = inject(RESOURCE_CLIENT);
  const destroyRef = inject(DestroyRef);
  const injector = inject(Injector);
  return createLiveList<T>(client, kind, opts, destroyRef, injector);
}

export function createLiveList<T extends KubeObject>(
  client: Client<typeof ResourceService>,
  kind: KindId,
  opts: LiveListOptions,
  destroyRef: DestroyRef,
  injector: Injector,
): LiveList<T> {
  const map = new Map<string, T>();
  const version = signal(0);
  const status = signal<LiveStatus>('loading');
  const error = signal<string | null>(null);
  const truncated = signal(false);
  const updatedAt = signal<Date | null>(null);
  const max = opts.maxItems ?? DEFAULT_MAX;
  const reloadTick = signal(0);
  let flushScheduled = false;

  const items = computed(() => {
    version();
    return Array.from(map.values());
  });

  const flush = () => {
    if (flushScheduled) {
      return;
    }
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      version.update((v) => v + 1);
      updatedAt.set(new Date());
    });
  };

  let controller: AbortController | null = null;

  const run = async (
    signal: AbortSignal,
    namespace: string,
    labelSelector: string,
    fieldSelector: string,
  ) => {
    let attempt = 0;
    let rv = '';
    while (!signal.aborted) {
      try {
        if (!rv) {
          map.clear();
          truncated.set(false);
          let cont = '';
          do {
            const res = await client.list(
              {
                kind: { group: kind.group, kind: kind.kind },
                namespace,
                labelSelector,
                fieldSelector,
                limit: BigInt(PAGE),
                continue: cont,
              },
              { signal },
            );
            for (const o of res.items) {
              if (map.size >= max) {
                truncated.set(true);
                break;
              }
              const obj = decodeObject<T>(o.json);
              map.set(key(obj), obj);
            }
            cont = truncated() ? '' : res.continue;
            rv = res.resourceVersion;
          } while (cont && !signal.aborted);
          flush();
        }
        status.set('live');
        error.set(null);
        attempt = 0;
        for await (const ev of client.watch(
          {
            kind: { group: kind.group, kind: kind.kind },
            namespace,
            labelSelector,
            fieldSelector,
            resourceVersion: rv,
          },
          { signal },
        )) {
          if (ev.resourceVersion) {
            rv = ev.resourceVersion;
          }
          if (ev.type === WatchResponse_Type.BOOKMARK || !ev.object) {
            continue;
          }
          const obj = decodeObject<T>(ev.object.json);
          if (ev.type === WatchResponse_Type.DELETED) {
            map.delete(key(obj));
          } else if (map.size < max || map.has(key(obj))) {
            map.set(key(obj), obj);
          } else {
            truncated.set(true);
          }
          flush();
        }
        // The server ended the watch (timeout); resume from rv.
      } catch (err) {
        if (signal.aborted || isAbort(err)) {
          return;
        }
        if (err instanceof ConnectError && err.code === Code.OutOfRange) {
          rv = '';
          continue;
        }
        if (
          err instanceof ConnectError &&
          (err.code === Code.PermissionDenied ||
            err.code === Code.Unauthenticated ||
            err.code === Code.InvalidArgument)
        ) {
          status.set('error');
          error.set(describeError(err));
          return;
        }
        status.set(map.size > 0 ? 'reconnecting' : 'error');
        error.set(describeError(err));
        await sleep(backoffDelay(attempt++), signal);
        rv = '';
      }
    }
  };

  effect(
    () => {
      reloadTick();
      const ns = opts.namespace?.() ?? '';
      const ls = opts.labelSelector?.() ?? '';
      const fs = opts.fieldSelector?.() ?? '';
      untracked(() => {
        controller?.abort();
        controller = new AbortController();
        status.set('loading');
        error.set(null);
        void run(controller.signal, ns, ls, fs);
      });
    },
    { injector },
  );

  destroyRef.onDestroy(() => controller?.abort());

  return {
    items,
    status: status.asReadonly(),
    error: error.asReadonly(),
    truncated: truncated.asReadonly(),
    updatedAt: updatedAt.asReadonly(),
    reload: () => reloadTick.update((v) => v + 1),
  };
}
