import { Injectable, inject, signal } from '@angular/core';

import { RESOURCE_CLIENT } from './api';
import { decodeObject, type KubeObject } from './k8s';
import { Kinds } from './kinds';

const STORAGE_KEY = 'forge.namespace';

/**
 * The namespace filter. It is a navigation convenience only: authorization
 * is always decided by the API server for the signed-in user.
 */
/** Upper bound on namespaces offered in the selector. */
const MAX_NAMESPACES = 5000;

@Injectable({ providedIn: 'root' })
export class NamespaceService {
  private readonly client = inject(RESOURCE_CLIENT);
  /** '' means all namespaces the user may list. */
  readonly selected = signal<string>(this.read());
  readonly known = signal<string[]>([]);
  /** False when the user may not list namespaces; the selector then accepts free text. */
  readonly listable = signal(true);

  select(ns: string): void {
    this.selected.set(ns);
    try {
      localStorage.setItem(STORAGE_KEY, ns);
    } catch {
      // ignore
    }
  }

  async refresh(): Promise<void> {
    try {
      const names: string[] = [];
      let cont = '';
      do {
        const res = await this.client.list({ kind: Kinds.Namespace, limit: 500n, continue: cont });
        names.push(...res.items.map((o) => decodeObject<KubeObject>(o.json).metadata.name));
        cont = res.continue;
      } while (cont && names.length < MAX_NAMESPACES);
      this.known.set(names.sort());
      this.listable.set(true);
    } catch {
      this.listable.set(false);
    }
  }

  private read(): string {
    try {
      return localStorage.getItem(STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  }
}
