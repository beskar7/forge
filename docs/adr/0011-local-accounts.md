# 0011: Local accounts for installs without an identity provider

- Status: Accepted
- Date: 2026-12-11

## Context

Forge authenticates through OIDC (ADR-0005). Disconnected and air-gapped management clusters often have no reachable identity provider, and running a second component such as Keycloak only for the console adds operational weight. These installs still need named users, Kubernetes RBAC by group, and an audit trail. ADR-0009 rules out a database.

## Decision

The gateway gains a third authentication mode, `local`, used instead of `oidc` (the two are not combined in one deployment).

- **Account file.** Accounts are a YAML file mounted from a Kubernetes Secret: username, Argon2id password hash (PHC string), groups, optional display name and email, and a `disabled` flag. Operators manage it like any other Secret (GitOps, sealed secrets). Forge has no account-management UI and never writes the file. (Changed by [ADR-0024](0024-user-management.md): the Users page edits the Secret as the signed-in user, and those changes apply at once.)
- **Hashes only.** Passwords are never stored. `forge-gateway hash-password` reads a password from the terminal without echo (or from stdin), requires at least 12 characters, and prints an Argon2id hash with 64 MiB memory, 3 passes and parallelism 1. The gateway refuses hashes weaker than 19 MiB memory and 2 passes, and refuses other algorithms.
- **Reload and immediate revocation.** The gateway re-reads the file when it changes (checked every 10 s; kubelet propagates Secret updates after its sync delay, typically one to two minutes). Every authenticated request re-checks the session's account against the current file: a removed or disabled account, or one whose groups or password changed, ends the session on the next request, and a reload ends such sessions at once, cancelling their open watch streams. An invalid file on reload is rejected and the previous accounts stay in force; an invalid or empty file at startup stops the gateway (fail closed).
- **Identity mapping.** Usernames and groups get the configured prefixes (default `forge:`), exactly as OIDC claims do, so RBAC bindings look the same in both modes. Usernames and group names must match `^[a-z0-9][a-z0-9._@-]{0,63}$` (so no `system:` names, no colons and no whitespace); a file with any other name is refused.
- **Login endpoint.** `POST /auth/local/login` takes a JSON body. It requires an allowed `Origin` and the header `X-Forge-Login: 1`; a cross-site page cannot send either without a CORS preflight, which the gateway never grants (login CSRF). On success it creates a server-side session exactly like an OIDC login (same cookies, CSRF token, lifetime and idle timeout); there are no tokens and no refresh.
- **Guessing limits.** Failed logins are limited per username and per client address in gateway memory (one replica, ADR-0005): after 5 failures for a username within 15 minutes, that username is locked for 15 minutes; attempts still being verified count towards the 5, so parallel requests gain nothing. Existing accounts are always tracked; made-up usernames are tracked up to a bound, so a flood of them cannot switch off an account's lockout. Names that no account could have are refused before any check. A client address is limited to 20 attempts per minute. Responses are identical for unknown users, wrong passwords, disabled accounts and lockouts, and unknown users are verified against a dummy hash so timing does not reveal which usernames exist. Every success, failure and lockout is logged with the username and client, never the password. At most two password verifications run at once, since each takes 64 MiB.
- **Logout** ends the server-side session; there is no IdP logout.

## Consequences

- Disconnected installs need no external identity provider. Revocation is immediate on the next request, which is stronger than OIDC refresh-based revocation.
- Password quality, rotation and multi-factor authentication are the operator's responsibility; local mode offers no MFA. Installs that need MFA or central account lifecycle should use OIDC.
- The account file is as sensitive as any credential store. Only the gateway's pod mounts it, and Forge never reads Secrets through its API (ADR-0004). Argon2id limits the damage if the Secret leaks.
- Lockout state lives in memory and resets when the gateway restarts; an attacker who can restart the gateway is already beyond this control.
- The address limit keys on the connection address plus `X-Forwarded-For` (the frontend nginx appends its peer), because the gateway sits behind that proxy and usually an ingress. A client can vary that header, so the address limit is best-effort; the per-username lockout is the control against guessing.
- At most two password checks run at once, so a flood of sign-in attempts can delay or refuse real sign-ins (after 5 seconds of waiting) while it lasts. This and the lockout below are accepted denial-of-service risks for small operator teams.
- Timing hides whether an account exists only for hashes made with the default parameters (`hash-password`); the docs require them. While a flood fills the bound on made-up usernames, new made-up names are no longer locked out, and timing can then tell a locked real account from a made-up name.
- Lockout per username lets an attacker lock a known user out for 15 minutes at a time. This is accepted for small operator teams; the address limit slows mass lockouts.
