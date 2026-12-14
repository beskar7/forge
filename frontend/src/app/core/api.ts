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
import { HostOperationsService } from '../gen/forge/v1alpha1/host_pb';
import { ProvisioningService } from '../gen/forge/v1alpha1/provisioning_pb';
import { ResourceService } from '../gen/forge/v1alpha1/resource_pb';
import { SystemService } from '../gen/forge/v1alpha1/system_pb';
import { UserManagementService } from '../gen/forge/v1alpha1/users_pb';
import { SessionService } from './session.service';

/** Attaches the session's CSRF token and reports session loss. */
export function sessionInterceptor(session: SessionService): Interceptor {
  return (next) => async (req) => {
    const token = session.csrfToken();
    if (token) {
      req.header.set('X-Forge-CSRF', token);
    }
    try {
      return await next(req);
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
      interceptors: [sessionInterceptor(inject(SessionService))],
    }),
});

export const RESOURCE_CLIENT = new InjectionToken<Client<typeof ResourceService>>(
  'resource client',
  {
    providedIn: 'root',
    factory: () => createClient(ResourceService, inject(TRANSPORT)),
  },
);

/** Host operations the generic resource calls cannot express (ADR-0019). */
export const HOST_OPERATIONS_CLIENT = new InjectionToken<Client<typeof HostOperationsService>>(
  'host operations client',
  {
    providedIn: 'root',
    factory: () => createClient(HostOperationsService, inject(TRANSPORT)),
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

/** Local accounts and access to Forge profiles, as the signed-in user (ADR-0024). */
export const USER_MANAGEMENT_CLIENT = new InjectionToken<Client<typeof UserManagementService>>(
  'user management client',
  {
    providedIn: 'root',
    factory: () => createClient(UserManagementService, inject(TRANSPORT)),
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
