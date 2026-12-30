import { Injectable, inject } from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../../core/api';
import {
  type Beskar7Machine,
  type KubeEvent,
  type KubeObject,
  type PhysicalHost,
  type PhysicalHostPool,
  decodeObject,
} from '../../../core/k8s';
import { type KindId, Kinds } from '../../../core/kinds';
import { SessionService } from '../../../core/session.service';
import { claimedHost } from '../../machines/machine-view';
import {
  type Collected,
  type Missing,
  OBJECT_KINDS,
  type ObjectKind,
  type Read,
} from './export-file';
import { type Root, claimedThroughPool, objectId, otherNamespace } from './related';

const PAGE = 500;
/** As on the pages (live-list.ts). */
const MAX_ITEMS = 5000;
export const READ_LIMIT_MS = 60_000;

type NamespacedKind = Exclude<ObjectKind, 'PhysicalHostPool'>;
const NAMESPACED = [
  ...OBJECT_KINDS.filter((k): k is NamespacedKind => k !== 'PhysicalHostPool'),
  'Event',
] as const;
type Namespaced = Record<NamespacedKind, Read<KubeObject[]>> & { Event: Read<KubeEvent[]> };
type Lists = Namespaced & { PhysicalHostPool: Read<KubeObject[]> };

/** Adds the objects that are not in the list yet. */
function addNew<T extends KubeObject>(list: T[], more: T[]): void {
  const id = (o: T) => objectId(o.kind, o.metadata.namespace, o.metadata.name);
  const known = new Set(list.map(id));
  for (const o of more) {
    if (!known.has(id(o))) {
      list.push(o);
    }
  }
}

/** A reason in fixed words: the text of an error names the user. */
export function missingReason(err: unknown): Missing {
  switch (ConnectError.from(err).code) {
    case Code.PermissionDenied:
      return 'not permitted';
    case Code.NotFound:
    case Code.Unimplemented:
      return 'not served';
    case Code.DeadlineExceeded:
    case Code.Canceled:
      return 'timed out';
    default:
      return 'failed';
  }
}

/** Reads what the diagnostic export is made from, with calls the pages make too. */
@Injectable({ providedIn: 'root' })
export class ExportService {
  private readonly resources = inject(RESOURCE_CLIENT);
  private readonly system = inject(SYSTEM_CLIENT);
  private readonly session = inject(SessionService);

  /**
   * Parts that cannot be read are named in the result; only the caller's
   * signal ends it. Without a session every part is missing. For one object
   * its namespace is read whole, to know the names that messages can hold.
   */
  async collect(namespace: string, signal: AbortSignal, root?: Root): Promise<Collected> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(READ_LIMIT_MS)]);
    const readAt = Date.now();
    const [here, pools, info, capabilities, health, managers] = await Promise.all([
      this.namespaced(namespace, limit),
      this.list<KubeObject>(Kinds.PhysicalHostPool, '', limit),
      this.read(() => this.system.getInfo({}, { signal: limit }), null),
      this.read(() => this.system.getCapabilities({}, { signal: limit }), null),
      this.read(
        async () => (await this.system.getComponentHealth({}, { signal: limit })).namespaces,
        [],
      ),
      this.read(() => this.system.getComponentConfiguration({}, { signal: limit }), null),
    ]);
    const lists = { ...here, PhysicalHostPool: pools };
    if (root) {
      await this.addElsewhere(root, lists, limit);
    }
    signal.throwIfAborted();
    const { Event: events, ...objects } = lists;
    const user = this.session.user();
    return {
      namespace,
      root,
      readAt,
      objects,
      events,
      info,
      capabilities,
      health,
      managers,
      user,
    };
  }

  /** Adds the namespace of the other one of a host and its machine, if it is another one. */
  private async addElsewhere(root: Root, lists: Lists, signal: AbortSignal): Promise<void> {
    const own = lists[root.kind];
    let object = own.value.find(
      (o) => o.metadata.name === root.name && o.metadata.namespace === root.namespace,
    );
    if (!object && own.missing) {
      // Not among the first ones of a very long list, or the list failed.
      object = (await this.list(Kinds[root.kind], root.namespace, signal, root.name)).value.at(0);
      if (object) {
        own.value.push(object);
      }
    }
    let elsewhere = otherNamespace(object);
    const machine = root.kind === 'Beskar7Machine' ? (object as Beskar7Machine) : undefined;
    if (machine && claimedThroughPool(machine, lists.PhysicalHost.value as PhysicalHost[])) {
      const pool = lists.PhysicalHostPool.value.find(
        (p) => p.metadata.name === machine.spec?.poolRef,
      ) as PhysicalHostPool | undefined;
      const from = pool?.spec?.hostNamespaces ?? [];
      const reads = await Promise.all(
        (from.length ? from : ['']).map((ns) =>
          this.list<PhysicalHost>(Kinds.PhysicalHost, ns, signal),
        ),
      );
      const host = claimedHost(
        machine,
        reads.flatMap((r) => r.value),
      );
      elsewhere = host?.metadata.namespace;
      if (!host) {
        const missing = reads.find((r) => r.missing)?.missing;
        lists.PhysicalHost.missingElsewhere = missing;
        lists.Event.missingElsewhere = missing;
      }
      // Messages can name the others too.
      reads.forEach((r) => addNew(lists.PhysicalHost.value, r.value));
    }
    if (!elsewhere || elsewhere === root.namespace) {
      return;
    }
    const there = await this.namespaced(elsewhere, signal);
    for (const k of NAMESPACED) {
      addNew<KubeObject>(lists[k].value, there[k].value);
      lists[k].missingElsewhere = there[k].missing;
    }
  }

  /** Everything the file needs from one namespace, or from all of them. */
  private async namespaced(namespace: string, signal: AbortSignal): Promise<Namespaced> {
    return Object.fromEntries(
      await Promise.all(
        NAMESPACED.map(async (k) => [k, await this.list(Kinds[k], namespace, signal)]),
      ),
    ) as Namespaced;
  }

  private async read<T>(call: () => Promise<T>, empty: T): Promise<Read<T>> {
    try {
      return { value: await call() };
    } catch (err) {
      return { value: empty, missing: missingReason(err) };
    }
  }

  private async list<T extends KubeObject>(
    kind: KindId,
    namespace: string,
    signal: AbortSignal,
    name = '',
  ): Promise<Read<T[]>> {
    const value: T[] = [];
    let cont = '';
    try {
      do {
        const res = await this.resources.list(
          {
            kind,
            namespace,
            limit: BigInt(PAGE),
            continue: cont,
            fieldSelector: name && `metadata.name=${name}`,
          },
          { signal },
        );
        for (const o of res.items) {
          value.push(decodeObject<T>(o.json));
        }
        cont = res.continue;
      } while (cont && value.length < MAX_ITEMS);
    } catch (err) {
      return { value, missing: missingReason(err) };
    }
    return cont ? { value, missing: 'too many to read' } : { value };
  }
}
