import { create } from '@bufbuild/protobuf';

import {
  type ManagerConfiguration,
  ManagerConfigurationSchema,
  ManagerFlagSchema,
  ManagerFlag_State,
} from '../app/gen/forge/v1alpha1/system_pb';

export const NS = 'capb7-system';

/** A manager as the v0.14 chart runs it, with more or other flags. */
export function chartManager(
  flags: Record<string, string> = {},
  over: Partial<ManagerConfiguration> = {},
): ManagerConfiguration {
  return manager(
    {
      'health-probe-bind-address': ':8081',
      'metrics-bind-address': ':8443',
      'leader-elect': 'true',
      'bootstrap-url-base': `https://capb7-controller-manager.${NS}.svc:8082`,
      'inspection-cert-dir': '/tmp/k8s-webhook-server/serving-certs',
      'enable-webhook': 'true',
      'webhook-port': '9443',
      ...flags,
    },
    {
      helmRelease: 'beskar7',
      helmReleaseNamespace: NS,
      helmChart: 'beskar7-0.14.0',
      ...over,
    },
  );
}

export function manager(
  flags: Record<string, string>,
  over: Partial<ManagerConfiguration> = {},
): ManagerConfiguration {
  const m = create(ManagerConfigurationSchema, {
    deployment: 'capb7-controller-manager',
    image: 'ghcr.io/beskar7/manager:v0.14.0',
    version: 'v0.14.0',
    replicas: 1,
    rolledOut: true,
    flags: Object.entries(flags).map(([name, value]) =>
      create(ManagerFlagSchema, { name, value, state: ManagerFlag_State.KNOWN }),
    ),
  });
  return Object.assign(m, over);
}

/** Adds a flag in another state than known. */
export function withFlag(
  m: ManagerConfiguration,
  name: string,
  state: ManagerFlag_State,
  value = '',
): ManagerConfiguration {
  m.flags = [
    ...m.flags.filter((f) => f.name !== name),
    create(ManagerFlagSchema, { name, state, value }),
  ];
  return m;
}
