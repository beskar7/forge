# 0005: Backend-for-frontend OIDC sessions held in gateway memory

- Status: Accepted
- Date: 2026-12-11

## Context

Browser-stored tokens (the KubeSwift UI model keeps them in localStorage and sessionStorage) are exposed to any script injection. The mandate requires tokens to stay server side.

## Decision

- OIDC authorization code flow with PKCE (S256), state bound to a short-lived `__Host-` login cookie, nonce verified, using `github.com/coreos/go-oidc/v3` and `golang.org/x/oauth2`.
- Sessions are stored in gateway memory, keyed by a 256-bit random ID in a `__Host-forge-session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, path `/`). Each session has its own 256-bit CSRF token that the client sends in `X-Forge-CSRF`; requests carrying a foreign `Origin` are rejected.
- Sessions end at the earliest of: absolute lifetime (default 12 h), idle timeout (default 1 h), failed refresh, logout, or revocation. Access tokens are refreshed when near expiry; a refresh failure ends the session, so disabling a user at the IdP ends their Forge session within one access token lifetime.
- The store is bounded (default 10 000 sessions) and swept every minute.
- Development mode (`--auth-mode=dev`) logs in a fixed identity, goes through the same claim mapping, and is refused unless the gateway listens on a loopback address. `--dev-insecure-cookies` is refused outside dev mode.

## Consequences

- With more than one gateway replica, sessions are not shared. The chart defaults to one replica; multiple replicas need ingress session affinity. A shared encrypted session store is a future ADR if horizontal scaling is required.
- A gateway restart ends all sessions; users log in again.
