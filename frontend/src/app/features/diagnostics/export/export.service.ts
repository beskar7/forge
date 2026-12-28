import { Injectable, inject } from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';

import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../../core/api';
import { type KubeEvent, type KubeObject, decodeObject } from '../../../core/k8s';
import { Kinds } from '../../../core/kinds';
import { SessionService } from '../../../core/session.service';
import { type Collected, type Missing, OBJECT_KINDS, type Read } from './export-file';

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

  /** Parts that cannot be read are named in the result; only the caller's signal ends it. Without a session every part is missing. */
  async collect(namespace: string, signal: AbortSignal): Promise<Collected> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(READ_LIMIT_MS)]);
    const readAt = Date.now();
    const [lists, events, info, capabilities, health, managers] = await Promise.all([
      Promise.all(
        OBJECT_KINDS.map(async (k) => [
          k,
          // Pools have no namespace.
          await this.list<KubeObject>(Kinds[k], k === 'PhysicalHostPool' ? '' : namespace, limit),
        ]),
      ),
      this.list<KubeEvent>(Kinds.Event, namespace, limit),
      this.read(() => this.system.getInfo({}, { signal: limit }), null),
      this.read(() => this.system.getCapabilities({}, { signal: limit }), null),
      this.read(
        async () => (await this.system.getComponentHealth({}, { signal: limit })).namespaces,
        [],
      ),
      this.read(() => this.system.getComponentConfiguration({}, { signal: limit }), null),
    ]);
    signal.throwIfAborted();
    const user = this.session.user();
    return {
      namespace,
      readAt,
      objects: Object.fromEntries(lists) as Collected['objects'],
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
    kind: { group: string; kind: string },
    namespace: string,
    signal: AbortSignal,
  ): Promise<Read<T[]>> {
    const value: T[] = [];
    let cont = '';
    try {
      do {
        const res = await this.resources.list(
          { kind, namespace, limit: BigInt(PAGE), continue: cont },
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
