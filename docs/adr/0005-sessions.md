# 0005: Backend-for-frontend OIDC sessions held in gateway memory

- Status: Accepted
- Date: 2026-12-11

## Context

Browser-stored tokens (the KubeSwift UI model keeps them in localStorage and sessionStorage) are exposed to any script injection. The mandate requires tokens to stay server side.

## Decision

- OIDC authorization code flow with PKCE (S256), state bound to a short-lived `__Host-` login cookie, nonce verified, using `github.com/coreos/go-oidc/v3` and `golang.org/x/oauth2`.
- Sessions are stored in gateway memory, keyed by a 256-bit random ID in a `__Host-forge-session` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, path `/`). Each session has its own 256-bit CSRF token that the client sends in `X-Forge-CSRF`; requests carrying a foreign `Origin` are rejected.
- Sessions end at the earliest of: absolute lifetime (default 12 h), idle timeout (default 1 h), failed refresh, logout, or revocation. Access tokens are refreshed when near expiry; a refresh failure ends the session, so disabling a user at the IdP ends their Forge session within one access token lifetime.
- Only user input restarts the idle timer. While the user clicks, types or scrolls, the console reports it with a `GetSession` request that carries `X-Forge-Activity`, at most once a minute; loading the page counts too. All other requests (polls, reconnecting watches, retries) leave the timer alone, so an open tab does not keep an unattended session alive. The header is not a security boundary: whoever holds the session can send it. It serves the unattended browser, not a stolen cookie.
- Pending logins are not held server side. State, nonce, PKCE verifier, post-login redirect and creation time are sealed with AES-GCM (per-process random key, fixed additional data) into the short-lived `__Host-forge-login` cookie, so unauthenticated clients cannot exhaust gateway memory by starting logins. The cookie is single use and expires after 10 minutes.
- Post-login redirects are relative paths only, validated after `path.Clean`; backslashes (raw or percent-encoded), userinfo, schemes and opaque URLs are rejected, and the `Location` header is written verbatim rather than through `http.Redirect`.
- The store is bounded and swept every minute: at most 10 sessions per user, where a new one evicts that user's oldest, and by default 10 000 in all, after which new sign-ins are refused.
- Refreshes are serialized per session so concurrent requests cannot replay a rotated refresh token, and run on a context detached from the triggering request, so an aborted RPC cannot end the session. Only a definitive IdP rejection (`invalid_grant`, `invalid_client`, `unauthorized_client`, or a bare 400/401) ends the session; transient failures keep it, continuing while the access token is valid and answering 503 afterwards. A transient failure is reused for 5 seconds so queued requests do not each wait on the IdP.
- A new login ends the session named by the browser's existing cookie, if any.
- All IdP requests (discovery, keys, code exchange, refresh) use one HTTP client with a 15 s timeout; an optional CA file adds trust for a private IdP CA without affecting the Kubernetes connection. The token endpoint authentication method is fixed up front: public clients send only `client_id` in the form; confidential clients use `--oidc-token-auth-method` (`basic` or `post`), or by default the provider's discovery document (`client_secret_basic` preferred). It is not auto-detected, because the oauth2 library's auto-detection retries a failed exchange with the other method and so sends the single-use code and the client secret twice. The IdP client follows only same-host GET redirects, so a redirected token request cannot re-send a code, refresh token or secret elsewhere.
- Ending a session (logout, refresh failure, eviction, expiry) cancels the contexts of that session's in-flight requests, including open watch streams.
- Requests whose `Host` is not in the allowlist (configured hosts plus the hosts of allowed origins) are refused with 421, except the health endpoints.
- Development mode (`--auth-mode=dev`) logs in a fixed identity, goes through the same claim mapping, and is refused unless the gateway listens on a loopback address. `--dev-insecure-cookies` is refused outside dev mode.

## Consequences

- Sessions are not shared between gateway replicas, so the chart runs exactly one and its schema refuses more. Ingress affinity cannot help: requests reach the gateway through the frontend pods and a ClusterIP Service. A shared encrypted session store is a future ADR if horizontal scaling is needed.
- A gateway restart ends all sessions; users log in again.
- Input reaches the gateway up to a minute late, so an idle timeout of a few minutes is the practical minimum. Other API clients must send the header themselves to outlast the idle timeout.
- Known limitations: a failure to verify a refreshed ID token (including a transient key-fetch failure after IdP key rotation) ends the session. In dev mode, a cross-site navigation to `/auth/login` replaces the current session; dev mode is loopback only.
