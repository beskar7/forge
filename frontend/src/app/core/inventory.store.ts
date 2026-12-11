import { Injectable, inject } from '@angular/core';

import type { Beskar7Machine, KubeObject, PhysicalHost } from './k8s';
import { Kinds } from './kinds';
import { liveList } from './live-list';
import { NamespaceService } from './namespace.service';

/**
 * Shared live lists for the kinds most pages need, scoped by the namespace
 * filter. One watch per kind serves the shell counters, the overview and the
 * list pages. Created on first use (inside the authenticated shell).
 */
@Injectable({ providedIn: 'root' })
export class InventoryStore {
  private readonly ns = inject(NamespaceService);
  private readonly namespace = () => this.ns.selected();

  readonly hosts = liveList<PhysicalHost>(Kinds.PhysicalHost, { namespace: this.namespace });
  readonly machines = liveList<Beskar7Machine>(Kinds.Beskar7Machine, { namespace: this.namespace });
  readonly clusters = liveList<KubeObject>(Kinds.Cluster, { namespace: this.namespace });
}
