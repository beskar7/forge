import { Injectable, inject } from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../../core/api';
import { type KubeEvent, type KubeObject, decodeObject } from '../../../core/k8s';
import { type KindId, Kinds } from '../../../core/kinds';
import { SessionService } from '../../../core/session.service';
import { type Collected, type Missing, OBJECT_KINDS, type Read } from './export-file';
import { type Root, otherNamespace } from './related';

const PAGE = 500;
/** As on the pages (live-list.ts). */
const MAX_ITEMS = 5000;
export const READ_LIMIT_MS = 60_000;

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
    const found = root
      ? (await this.list<KubeObject>(Kinds[root.kind], root.namespace, limit, root.name)).value.at(
          0,
        )
      : undefined;
    const elsewhere = otherNamespace(found);
    const both = async <T extends KubeObject>(kind: KindId): Promise<Read<T[]>> => {
      const [here, there] = await Promise.all([
        this.list<T>(kind, namespace, limit),
        elsewhere ? this.list<T>(kind, elsewhere, limit) : undefined,
      ]);
      return there
        ? {
            value: [...here.value, ...there.value],
            missing: here.missing,
            missingElsewhere: there.missing,
          }
        : here;
    };
    const [lists, events, info, capabilities, health, managers] = await Promise.all([
      Promise.all(
        OBJECT_KINDS.map(async (k) => [
          k,
          // Pools have no namespace.
          k === 'PhysicalHostPool'
            ? await this.list<KubeObject>(Kinds[k], '', limit)
            : await both<KubeObject>(Kinds[k]),
        ]),
      ),
      both<KubeEvent>(Kinds.Event),
      this.read(() => this.system.getInfo({}, { signal: limit }), null),
      this.read(() => this.system.getCapabilities({}, { signal: limit }), null),
      this.read(
        async () => (await this.system.getComponentHealth({}, { signal: limit })).namespaces,
        [],
      ),
      this.read(() => this.system.getComponentConfiguration({}, { signal: limit }), null),
    ]);
    signal.throwIfAborted();
    const objects = Object.fromEntries(lists) as Collected['objects'];
    // Not among the first ones of a very long list.
    if (
      root &&
      found &&
      !objects[root.kind].value.some(
        (o) => o.metadata.name === root.name && o.metadata.namespace === root.namespace,
      )
    ) {
      objects[root.kind].value.push(found);
    }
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
