import { InjectionToken, inject } from '@angular/core';
import {
  Code,
  ConnectError,
  createClient,
  type Client,
  type Interceptor,
  type Transport,
} from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';

import { CredentialsService } from '../gen/forge/v1alpha1/credentials_pb';
import { ProvisioningService } from '../gen/forge/v1alpha1/provisioning_pb';
import { ResourceService } from '../gen/forge/v1alpha1/resource_pb';
import { SystemService } from '../gen/forge/v1alpha1/system_pb';
import { ActivityService } from './activity.service';
import { SessionService } from './session.service';

/**
 * Attaches the session's CSRF token and reports session loss. Requests the
 * console sends on its own are marked, so that an open tab does not keep an
 * unattended session alive (ADR-0005).
 */
export function sessionInterceptor(
  session: SessionService,
  activity: ActivityService,
): Interceptor {
  return (next) => async (req) => {
    const input = activity.unreported();
    if (!input) {
      req.header.set('X-Forge-Background', '1');
    }
    const token = session.csrfToken();
    if (token) {
      req.header.set('X-Forge-CSRF', token);
    }
    try {
      const res = await next(req);
      activity.reported(input);
      return res;
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.Unauthenticated) {
        session.markExpired();
      }
      throw err;
    }
  };
}

export const TRANSPORT = new InjectionToken<Transport>('forge transport', {
  providedIn: 'root',
  factory: () =>
    createConnectTransport({
      // Same origin: nginx (or the dev server proxy) routes /forge.v1alpha1.*
      // to the gateway. The browser never talks to the API server.
      baseUrl: window.location.origin,
      useBinaryFormat: false,
      fetch: (input, init) => fetch(input, { ...init, credentials: 'same-origin' }),
      interceptors: [sessionInterceptor(inject(SessionService), inject(ActivityService))],
    }),
});

export const RESOURCE_CLIENT = new InjectionToken<Client<typeof ResourceService>>(
  'resource client',
  {
    providedIn: 'root',
    factory: () => createClient(ResourceService, inject(TRANSPORT)),
  },
);

/** Write-only BMC credentials (ADR-0012). */
export const CREDENTIALS_CLIENT = new InjectionToken<Client<typeof CredentialsService>>(
  'credentials client',
  {
    providedIn: 'root',
    factory: () => createClient(CredentialsService, inject(TRANSPORT)),
  },
);

/** Guided provisioning flows (ADR-0013). */
export const PROVISIONING_CLIENT = new InjectionToken<Client<typeof ProvisioningService>>(
  'provisioning client',
  {
    providedIn: 'root',
    factory: () => createClient(ProvisioningService, inject(TRANSPORT)),
  },
);

export const SYSTEM_CLIENT = new InjectionToken<Client<typeof SystemService>>('system client', {
  providedIn: 'root',
  factory: () => createClient(SystemService, inject(TRANSPORT)),
});

/** A short, operator-facing description of an RPC failure. */
export function describeError(err: unknown): string {
  if (err instanceof ConnectError) {
    switch (err.code) {
      case Code.PermissionDenied:
        return `Not permitted: ${err.rawMessage}`;
      case Code.Unauthenticated:
        return 'Your session ended. Sign in again.';
      case Code.Unavailable:
        return err.rawMessage || 'The gateway or management cluster is unavailable.';
      case Code.NotFound:
        return err.rawMessage || 'Not found.';
      case Code.Aborted:
        return err.rawMessage || 'The object changed. Reload and try again.';
      default:
        return err.rawMessage || err.message;
    }
  }
  return err instanceof Error ? err.message : String(err);
}
