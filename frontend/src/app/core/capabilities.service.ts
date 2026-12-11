import { Injectable, computed, inject, signal } from '@angular/core';

import {
  Capability_State,
  type GetCapabilitiesResponse,
  type GetInfoResponse,
} from '../gen/forge/v1alpha1/system_pb';
import { SYSTEM_CLIENT, describeError } from './api';

/** What the connected management cluster supports, as reported by the gateway. */
@Injectable({ providedIn: 'root' })
export class CapabilitiesService {
  private readonly client = inject(SYSTEM_CLIENT);
  readonly capabilities = signal<GetCapabilitiesResponse | null>(null);
  readonly info = signal<GetInfoResponse | null>(null);
  readonly error = signal<string | null>(null);

  readonly clusterName = computed(() => {
    const def = this.info()?.clusters.find((c) => c.default);
    return def?.displayName || def?.name || '';
  });

  async load(): Promise<void> {
    try {
      const [info, caps] = await Promise.all([
        this.client.getInfo({}),
        this.client.getCapabilities({}),
      ]);
      this.info.set(info);
      this.capabilities.set(caps);
      this.error.set(null);
    } catch (err) {
      this.error.set(describeError(err));
    }
  }

  available(id: string): boolean {
    return (
      this.capabilities()?.capabilities.find((c) => c.id === id)?.state ===
      Capability_State.AVAILABLE
    );
  }

  reason(id: string): string {
    return this.capabilities()?.capabilities.find((c) => c.id === id)?.reason ?? '';
  }
}
