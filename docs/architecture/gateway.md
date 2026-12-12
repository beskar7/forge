# Gateway

Go 1.27, `connectrpc.com/connect`, client-go 0.35. Single binary `forge-gateway`.

## Request path

1. `securityHeaders` sets `nosniff`, `DENY` framing, `no-referrer`, `no-store` and a deny-all CSP for gateway responses.
2. `limitBody` rejects bodies over 2 MiB before any decompression; the limit per call after decompression is 64 KiB, or 2 MiB where the call carries an object.
3. `stripIdentityHeaders` removes `Impersonate-*`, `X-Remote-*`, `X-Forwarded-User/Groups/Email` and `Authorization`.
4. `/auth/*` routes handle login, callback, session bootstrap and logout. `/forge.v1alpha1.*` RPCs pass `Authenticator.Middleware`: session cookie, origin check, CSRF header, token refresh.
5. Handlers resolve the `ClusterRef`, check the kind allowlist and verb policy, then call the API server with an impersonating client.

## Packages

| Package | Purpose |
|---|---|
| `internal/auth` | Identity mapping, OIDC BFF, sessions, CSRF |
| `internal/kube` | Base config, impersonating clients, discovery, REST mapping, OpenAPI |
| `internal/clusters` | ClusterRef resolution |
| `internal/resources` | Allowlist policy, protected paths, JSON Patch diff, redaction, error mapping, ResourceService |
| `internal/system` | SystemService: info, session, capabilities |
| `internal/audit` | Audit records for changes and sessions, request IDs (ADR-0021) |
| `internal/server` | HTTP assembly, health |

## Watches

Each `Watch` RPC opens one impersonated watch with bookmarks and a randomized 5 to 10 minute server timeout. When it ends the client resumes from its last resource version; `OUT_OF_RANGE` means relist. Per-user concurrency is capped. There is no shared privileged cache (ADR-0009).

## Errors

Kubernetes errors are mapped to Connect codes (`NotFound`, `PermissionDenied`, `Aborted` for conflicts, `InvalidArgument` for validation, `OutOfRange` for expired versions). Validation messages from the API server are passed through after redaction so operators can correct input; transport and internal errors become generic `Unavailable` messages.

## Health

`/healthz` is process liveness. The probes use a listener of their own (`--health-listen`, port 8081 in the chart), so they get through when all connections are taken. `/readyz` checks API server reachability with the gateway's own credentials.
