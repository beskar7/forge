# Gateway

Go 1.27, `connectrpc.com/connect`, client-go 0.35. Single binary `forge-gateway`; `forge-gateway hash-password` prints an Argon2id hash for local accounts ([ADR-0011](../adr/0011-local-accounts.md)). The chart runs exactly one replica, because sessions live in its memory ([ADR-0005](../adr/0005-sessions.md)).

## Request path

`server.Handler` wraps the router in this order, outermost first:

1. `securityHeaders` sets `nosniff`, `DENY` framing, `no-referrer`, `no-store` and a deny-all CSP on every gateway response.
2. `dropUnreadBody` gives a body the handler did not read 250 ms more, then stops waiting for it.
3. `limitBodyTime` gives a request body 10 seconds to arrive, sign-in requests included. An RPC gets a new limit once it is worked on (below).
4. `hostAllowlist` refuses a `Host` outside the allowlist with 421. The allowlist is `--allowed-hosts` plus the hosts of the allowed origins. `/healthz` and `/readyz` are exempt.
5. `limitBody` refuses bodies over 2 MiB (413) before any decompression.
6. `stripIdentityHeaders` removes `Impersonate-*`, `X-Remote-User`, `X-Remote-Group`, `X-Forwarded-User/Groups/Email` and `Authorization`.
7. The router sends the request to one of:
   - `/auth/*`: `POST /auth/logout` and `GET /auth/session` in every mode; `GET /auth/login` and `GET /auth/callback` in `oidc` and `dev` mode; `POST /auth/local/login` in `local` mode.
   - `/healthz` and `/readyz`.
   - One prefix per Connect service: `ResourceService`, `HostOperationsService`, `SystemService`, `CredentialsService`, `ProvisioningService`.

Every RPC then passes these steps:

1. `Authenticator.Middleware`: session cookie (401 without one), origin and CSRF header (403), local account re-check, token refresh (503 while the IdP is unreachable). A request with `X-Forge-Activity` restarts the idle timer. The request context ends when the session ends, which closes open watch streams.
2. Concurrency limit, per user name:
   - At most 128 open calls and 48 open watch streams per user, and 400 watch streams in all. More get 429 `resource_exhausted`.
   - At most 4 calls per user and 12 in all are worked on at once. The rest wait before their body is read. Once a call starts, its body has one minute to arrive and its answer 90 seconds to be taken. Each watch event has 30 seconds.
3. Connect handler: a size limit per procedure after decompression (64 KiB by default, 8 KiB for `Watch`, 256 KiB for `ProvisionNode`, 2 MiB for `Create` and `Update`), then the audit interceptor (see [Audit](#audit)).
4. Service handler: resolves the `ClusterRef`, checks the kind allowlist and verb policy, then calls the API server with an impersonating client.

The HTTP server itself accepts at most 1000 connections, reads headers within 10 seconds and limits them to 64 KiB.

## Packages

| Package | Purpose |
|---|---|
| `cmd/forge-gateway` | Flags, start-up checks, listeners, graceful shutdown, `hash-password` |
| `internal/server` | Middleware chain, concurrency limits, service mounting, health endpoints |
| `internal/auth` | Identity mapping, OIDC BFF, local and dev login, sessions, CSRF, session events |
| `internal/localaccounts` | Account file parsing and reload, Argon2id verification, guessing limits (ADR-0011) |
| `internal/kube` | Base config, impersonating clients, per-user API rate limits, discovery, REST mapping, OpenAPI |
| `internal/clusters` | `ClusterRef` resolution |
| `internal/resources` | `ResourceService`: allowlist policy, protected paths, JSON Patch diff, redaction, error mapping, claimed-host and control-plane-machine delete checks. `HostOperationsService` (ADR-0019): `DeleteClaimedHost` and `ForceReleaseHost` |
| `internal/credentials` | `CredentialsService`: write-only BMC credential Secrets (ADR-0012) |
| `internal/provisioning` | `ProvisioningService`: input validation, cloud-config rendering, host pin, dry run and undo (ADR-0013) |
| `internal/system` | `SystemService`: info, session, capabilities, component configuration, component health, controller logs, metrics |
| `internal/controllerlog` | Bounded reading of a controller's log, and the cleaning of its lines (ADR-0027) |
| `internal/metrics` | Prometheus client with fixed PromQL queries (ADR-0018) |
| `internal/audit` | Audit records, request IDs, the audit interceptor and transport (ADR-0021) |
| `internal/version` | Build version and commit, set at link time; the API version |

## Identity and rights

All tenant data is read and written as the signed-in user ([authorization.md](authorization.md)). The gateway's own credentials serve discovery, OpenAPI schemas, `/readyz`, and one list of the Beskar7 manager Deployments in the Beskar7 namespace. That list gives the controller version, the `beskar7.controller` capability and whether host pools are enabled. Each user gets an API rate limiter of their own, so per-request clients do not each start with a fresh allowance.

## Watches

Each `Watch` RPC opens one impersonated watch with bookmarks and a random server timeout of 5 to 10 minutes. When it ends, the client resumes from its last resource version; `OUT_OF_RANGE` means relist. `ResourceService` caps watch streams per user (`--max-watches-per-user`, default 32), below the server-wide limits above. There is no shared privileged cache ([ADR-0009](../adr/0009-no-database.md)).

## Errors

Kubernetes errors are mapped to Connect codes (`NotFound`, `PermissionDenied`, `Aborted` for conflicts, `AlreadyExists`, `InvalidArgument` for validation, `OutOfRange` for expired versions, `ResourceExhausted`, `DeadlineExceeded`). Validation messages from the API server are passed through after redaction so operators can correct input. Transport and internal errors become generic `Unavailable` messages.

## Component health

`SystemService.GetComponentHealth` lists Deployments and Pods as the user in the Beskar7 namespace and in `--component-namespaces`. It returns replica counts, image tags, sanitized condition messages and per-Pod phase, readiness, restarts and last termination reason. It never returns arguments, environment or termination messages. Separately, `GetCapabilities` reports `beskar7.controller` from the gateway's own Deployment list, so every user sees when no reconciling manager runs. See [ADR-0017](../adr/0017-component-health.md).

`SystemService.GetComponentConfiguration` lists the manager Deployment as the user and returns parsed flags with credentials removed ([ADR-0016](../adr/0016-component-configuration.md)).

## Controller logs

`SystemService.GetControllerLog` returns the newest lines of one controller Pod, read as the user. The gateway looks up the Deployment and the Pod by the rules of component health, in the same namespaces, and refuses anything else. It reads the container `manager`, or the first one.

`internal/controllerlog` takes each line apart, removes terminal sequences, control and invisible characters, then the forms of secrets it knows, and puts the line together again. The order matters: a removed character could have hidden a secret. The first line of an answer is shown only if it is certain to be a whole one.

Kubernetes sends the lines asked for beginning with the oldest. If a limit (12 MiB or 12 seconds) is reached before the end, the gateway asks once more for far fewer lines, and fails rather than show old lines as the newest. One user has one read at a time and all users three, apart from the places of other calls; one more is refused at once. Errors are in the gateway's own words, because those of the API server name the node. See [ADR-0027](../adr/0027-controller-logs.md).

## Metrics

`SystemService.GetMetrics` reads from a Prometheus server set with `--prometheus-url` (optional token, CA file and label selector). Without one it returns no numbers. It first asks Kubernetes with a SelfSubjectAccessReview whether the user may get `/metrics`. Only then does it run fixed queries for one of three windows (hour, day, week); nothing from the request reaches PromQL. Failure details go to the gateway log, not to the user. See [ADR-0018](../adr/0018-metrics.md).

## Audit

The audit interceptor wraps every unary call that the contract does not mark `NO_SIDE_EFFECTS`. It assigns a request ID and writes one record per call with the outcome `success`, `refused`, `failed` or `unknown`; dry runs are marked. The impersonating transport sends the request ID to the API server as `Audit-ID` and notes which writes it sent. `CredentialsService` and `ProvisioningService` use an interceptor that records no refusal messages. `GetControllerLog` changes nothing but is not marked, so that each opened log leaves a record. Session events (start, end, changed groups, refused sign-ins, origin and CSRF refusals) go to the same stream. Records are JSON on standard output; the log is JSON on standard error. See [ADR-0021](../adr/0021-audit.md).

## Health

`/healthz` is process liveness. `/readyz` checks API server reachability with the gateway's own credentials. The probes also have a listener of their own (`--health-listen`, port 8081 in the chart), so they get through when all connections are taken.
