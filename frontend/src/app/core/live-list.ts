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
import { TabVisibility } from './tab-visibility';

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
  /** The error is a missing permission, not a failure that may pass. */
  denied: Signal<boolean>;
  /** True when the item cap was reached and the list is incomplete. */
  truncated: Signal<boolean>;
  /** Time of the last successful list or event. */
  updatedAt: Signal<Date | null>;
  reload(): void;
}

const PAGE = 500;
const DEFAULT_MAX = 5000;
/** A watch that ends sooner than this without events counts as a failure. */
const MIN_WATCH_MS = 5000;
/** Changes are shown at most this often; a rollout can bring hundreds at once. */
export const FLUSH_MS = 250;
/**
 * Errors that retrying cannot fix: no permission, no session, a bad request,
 * or a kind the cluster does not serve (CRD not installed).
 */
const TERMINAL = new Set<Code>([
  Code.PermissionDenied,
  Code.Unauthenticated,
  Code.InvalidArgument,
  Code.Unimplemented,
  Code.NotFound,
]);

/** Delay before retry n (0-based): exponential from 1s to 30s with full jitter. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const cap = Math.min(30_000, 1000 * 2 ** attempt);
  return Math.round(cap / 2 + (random() * cap) / 2);
}

function key(o: KubeObject): string {
  return o.metadata.uid || `${o.metadata.namespace ?? ''}/${o.metadata.name}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Lists a kind and keeps the result current with a watch stream. The watch
 * resumes from its last resource version when the server ends it, relists
 * when the version has expired, and retries other failures with jittered
 * exponential backoff. Permission errors stop the loop. While the tab is out
 * of sight the stream is closed; it resumes in the same way afterwards.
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
  // Each run owns its map; only the current run's map is published, so a
  // superseded run (namespace change, reload) can never leak stale objects.
  let current = new Map<string, T>();
  const version = signal(0);
  const status = signal<LiveStatus>('loading');
  const error = signal<string | null>(null);
  const denied = signal(false);
  const truncated = signal(false);
  const updatedAt = signal<Date | null>(null);
  const max = opts.maxItems ?? DEFAULT_MAX;
  const reloadTick = signal(0);
  let flushScheduled = false;
  let flushedAt = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  const items = computed(() => {
    version();
    return Array.from(current.values());
  });

  const flush = () => {
    if (flushScheduled) {
      return;
    }
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      clearTimeout(flushTimer);
      flushTimer = undefined;
      flushedAt = Date.now();
      version.update((v) => v + 1);
      updatedAt.set(new Date());
    });
  };

  /** A lone change shows at once, the rest of a burst together. */
  const flushSoon = () => {
    const wait = flushedAt + FLUSH_MS - Date.now();
    if (wait <= 0) {
      flush();
    } else {
      flushTimer ??= setTimeout(flush, Math.min(wait, FLUSH_MS));
    }
  };

  let controller: AbortController | null = null;
  const tab = injector.get(TabVisibility);

  const run = async (
    signal: AbortSignal,
    namespace: string,
    labelSelector: string,
    fieldSelector: string,
  ) => {
    const kindRef = { group: kind.group, kind: kind.kind };
    let attempt = 0;
    let rv = '';
    let stream: AbortController | null = null;
    /** When the server answered the current watch; 0 before that. */
    let opened = 0;
    let expired = false;
    let wake: AbortController | null = null;

    const lasted = () => opened > 0 && Date.now() - opened >= MIN_WATCH_MS;
    /** A stream worked, so the next failure is a new one. */
    const worked = () => {
      attempt = 0;
      expired = false;
    };
    const pause = async () => {
      wake = new AbortController();
      await sleep(backoffDelay(attempt++), AbortSignal.any([signal, wake.signal]));
    };

    /**
     * Applies the events of one watch. This has to be a function of its own:
     * the build turns `for await` into code that keeps its error in a `var`,
     * and in a loop the error of one stream would be thrown again at the end
     * of every later one.
     */
    const follow = async (closed: AbortSignal): Promise<void> => {
      for await (const ev of client.watch(
        { kind: kindRef, namespace, labelSelector, fieldSelector, resourceVersion: rv },
        { signal: closed, onHeader: () => (opened = Date.now()) },
      )) {
        if (closed.aborted) {
          break;
        }
        worked();
        if (ev.resourceVersion) {
          rv = ev.resourceVersion;
        }
        if (ev.type === WatchResponse_Type.BOOKMARK || !ev.object) {
          continue;
        }
        const obj = decodeObject<T>(ev.object.json);
        if (ev.type === WatchResponse_Type.DELETED) {
          current.delete(key(obj));
        } else if (current.size < max || current.has(key(obj))) {
          current.set(key(obj), obj);
        } else {
          truncated.set(true);
        }
        flushSoon();
      }
    };

    const closeStream = () => stream?.abort();
    signal.addEventListener('abort', closeStream);
    const stopListening = tab.onChange((away) => {
      if (away) {
        closeStream();
      } else {
        worked(); // somebody looks again: try now, whatever failed before
        wake?.abort();
      }
    });
    signal.addEventListener('abort', stopListening);
    while (!signal.aborted) {
      stream = null;
      opened = 0;
      try {
        if (!rv) {
          const listed = new Map<string, T>();
          let cut = false;
          let cont = '';
          do {
            const res = await client.list(
              {
                kind: kindRef,
                namespace,
                labelSelector,
                fieldSelector,
                limit: BigInt(PAGE),
                continue: cont,
              },
              { signal },
            );
            if (signal.aborted) {
              return;
            }
            for (const o of res.items) {
              if (listed.size >= max) {
                cut = true;
                break;
              }
              const obj = decodeObject<T>(o.json);
              listed.set(key(obj), obj);
            }
            cont = cut ? '' : res.continue;
            rv = res.resourceVersion;
          } while (cont);
          current = listed;
          truncated.set(cut);
          flush();
        }
        if (tab.away) {
          status.set('reconnecting');
          await tab.back(signal);
          continue;
        }
        status.set('live');
        error.set(null);
        stream = new AbortController();
        await follow(stream.signal);
        // The server ended the watch; resume from rv. After a stream that
        // closes at once (a proxy or server problem) wait first, so that it
        // cannot become a hot reconnect loop.
        if (lasted()) {
          worked();
        } else if (!stream.signal.aborted) {
          await pause();
        }
      } catch (err) {
        // Only this list's own abort ends the loop. A Canceled from the
        // server (a gateway pod shutting down ends its open requests) is
        // retried like any other interruption.
        if (signal.aborted) {
          return;
        }
        if (stream?.signal.aborted) {
          continue; // closed because the tab is out of sight
        }
        if (err instanceof ConnectError && err.code === Code.OutOfRange) {
          rv = '';
          if (lasted()) {
            worked();
          }
          // A fresh list helps at once, unless its version is too old again.
          if (expired) {
            await pause();
          }
          expired = true;
          continue;
        }
        if (err instanceof ConnectError && TERMINAL.has(err.code)) {
          // What was listed before can no longer be kept current, so it is
          // not shown as if it were.
          signal.removeEventListener('abort', closeStream);
          signal.removeEventListener('abort', stopListening);
          stopListening();
          current = new Map<string, T>();
          truncated.set(false);
          flush();
          denied.set(err.code === Code.PermissionDenied);
          status.set('error');
          error.set(describeError(err));
          return;
        }
        // A list that works does not end the backoff, only a stream that does:
        // where streams are refused, this would load the list every second.
        if (lasted()) {
          worked();
        }
        status.set(current.size > 0 ? 'reconnecting' : 'error');
        error.set(describeError(err));
        await pause();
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
        // Never show the previous scope's objects under the new one.
        current = new Map<string, T>();
        truncated.set(false);
        flush();
        status.set('loading');
        denied.set(false);
        error.set(null);
        void run(controller.signal, ns, ls, fs);
      });
    },
    { injector },
  );

  destroyRef.onDestroy(() => {
    controller?.abort();
    clearTimeout(flushTimer);
  });

  return {
    items,
    status: status.asReadonly(),
    error: error.asReadonly(),
    denied: denied.asReadonly(),
    truncated: truncated.asReadonly(),
    updatedAt: updatedAt.asReadonly(),
    reload: () => reloadTick.update((v) => v + 1),
  };
}
