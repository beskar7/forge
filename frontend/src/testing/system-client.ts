import { create, type MessageInitShape } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';

import {
  type Capability_State,
  GetCapabilitiesResponseSchema,
  GetComponentHealthResponseSchema,
  GetInfoResponseSchema,
  GetMetricsResponseSchema,
  type SystemService,
} from '../app/gen/forge/v1alpha1/system_pb';

/** SystemService fake for pages that read capabilities and component health. */
export class FakeSystemClient {
  capabilities: { id: string; state: Capability_State; reason?: string }[] = [];
  health: MessageInitShape<typeof GetComponentHealthResponseSchema> = {};
  failCapabilities: Error | null = null;
  failHealth: Error | null = null;
  healthCalls = 0;
  capabilityCalls = 0;

  asClient(): Client<typeof SystemService> {
    return this as unknown as Client<typeof SystemService>;
  }

  async getInfo() {
    return create(GetInfoResponseSchema, { gatewayVersion: 'v-test' });
  }

  async getCapabilities() {
    this.capabilityCalls++;
    if (this.failCapabilities) {
      throw this.failCapabilities;
    }
    return create(GetCapabilitiesResponseSchema, {
      kubernetesVersion: 'v1.35.0',
      capabilities: this.capabilities,
      components: [
        {
          name: 'PhysicalHost.infrastructure.cluster.x-k8s.io',
          version: 'v1beta2',
          source: 'API discovery',
        },
      ],
    });
  }

  async getMetrics() {
    return create(GetMetricsResponseSchema, {});
  }

  async getComponentHealth() {
    this.healthCalls++;
    if (this.failHealth) {
      throw this.failHealth;
    }
    return create(GetComponentHealthResponseSchema, this.health);
  }
}
