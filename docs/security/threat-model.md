# Forge threat model

Status: initial (M0), revised at each milestone. Mitigation status is tracked in [risk-register.md](risk-register.md).

## System boundaries and data flows

```mermaid
flowchart LR
  B[Operator browser] -- HTTPS same origin --> N[nginx: static assets + proxy]
  N -- /forge.v1alpha1.* /auth/* --> G[Forge gateway]
  B -. redirect .-> I[OIDC provider]
  G -- code exchange, refresh, JWKS --> I
  G -- impersonated requests --> K[Kubernetes API server]
  K --> C[Beskar7 controllers]
  C -- Redfish --> M[BMCs]
  C -- iPXE / callbacks --> H[Bare-metal hosts]
```

Trust boundaries: browser to nginx (internet or corporate network), nginx to gateway (pod network), gateway to IdP, gateway to API server. The browser never talks to the API server, BMCs or hosts. Forge never talks to BMCs or hosts.

## Assets

| Asset | Where | Sensitivity |
|---|---|---|
| OIDC access, refresh and ID tokens | Gateway memory only | High |
| Session ID and CSRF token | Cookie (HttpOnly) and gateway memory; CSRF token in page memory | High |
| Gateway service account token (can impersonate users) | Gateway pod | Critical |
| BMC credentials (`username`, `password` Secrets) | Kubernetes Secrets; never read by Forge | Critical |
| Per-host bootstrap tokens and boot nonces (`<host>-bootstrap-token` Secrets) | Kubernetes Secrets; never read by Forge | Critical |
| Bootstrap data Secrets (cluster join material) | Kubernetes Secrets; never read by Forge | Critical |
| Inventory and topology (BMC addresses, MACs, serials) | Beskar7 resources | Medium (tenant metadata) |
| Audit records | Gateway standard output | Integrity-sensitive |

## Threat actors

1. Unauthenticated network attacker reaching the Forge URL.
2. Authenticated user of one tenant namespace trying to read or change another tenant's resources.
3. Authenticated user trying to escalate to cluster-wide or controller privileges.
4. Malicious website visited by an authenticated operator (CSRF, clickjacking).
5. Script injection through data rendered in the UI (labels, annotations, event messages, condition messages from controllers or BMCs).
6. Compromised dependency or build pipeline.
7. Insider with access to gateway logs or the gateway pod.

## Threats and mitigations

| ID | Threat | Mitigation |
|---|---|---|
| T-01 | Session theft through XSS | Tokens never reach the browser. Session cookie HttpOnly. CSP `script-src 'self'` without `unsafe-inline`/`unsafe-eval`; Angular template sanitization; no `innerHTML` bindings of resource data; YAML shown as text. |
| T-02 | CSRF | Per-session CSRF token header required on every RPC and on logout; `SameSite=Lax`; requests with a foreign `Origin` rejected. |
| T-03 | Login CSRF and code injection | PKCE S256, state bound to a `__Host-` login cookie compared in constant time, nonce verified, pending login state sealed (AES-GCM) in that cookie rather than held server side and expiring after 10 minutes, open redirects prevented (`SafeRedirect` validates the cleaned path and rejects backslashes, userinfo and schemes; `Location` written verbatim). |
| T-04 | Identity forgery or privilege escalation through impersonation | Identity only from verified ID tokens; `system:` names rejected; prefixes enforced; inbound identity headers stripped; impersonation headers set only by the gateway; gateway service account holds `impersonate` and minimal read rights, not cluster-admin. Residual risk: the service account token can impersonate any non-system user (R-01). |
| T-05 | Cross-namespace access | All reads and writes run as the user; no shared privileged cache; namespace selector is navigation only. |
| T-06 | Shared-pool metadata disclosure | Pools are cluster-scoped; their status holds only counters. Forge computes pool membership views from hosts the user can list; it never aggregates hosts the user cannot read. Pool capacity shown to a tenant is limited to the pool's own status counters. |
| T-07 | Secret disclosure | Secrets are not allowlisted for read. `Redact` removes Secret data defensively, replaces HMAC binding and retired secret-bearing annotations, strips `managedFields` and `last-applied-configuration`, blanks inline kubeadm `files[].content` and `users[].passwd`, and removes URL userinfo and bearer tokens from event, condition and error text. Logs never include objects or tokens. |
| T-08 | Bypassing Beskar7 lifecycle safeguards | Signed annotations, controller-owned spec fields, finalizers and owner references are protected in the gateway. Forge issues no Redfish commands. Deleting a claimed host and force release have their own checks in the gateway, and confirmations in the console (ADR-0019). The gateway refuses to delete a Cluster API Machine that a control plane manages (ADR-0020). |
| T-09 | Stale or duplicate destructive operations | Update requires the base resourceVersion and patches with a `test` operation; delete requires a UID precondition; UI disables resubmission while a request is in flight. |
| T-10 | Resource exhaustion | Request bodies capped at 4 MiB before decompression; objects capped at 1 MiB; list page size capped at 200; per-user watch cap; session store bounded globally and per user (10), pending logins carried in sealed cookies instead of memory; responses capped at 64 MiB; server header and read timeouts; API client QPS limits. |
| T-11 | SSRF | The gateway contacts only the configured API server and IdP issuer. No user-supplied URLs are fetched (image digests are validated for format only). |
| T-12 | Malicious YAML | YAML is parsed in the browser with a maintained parser with alias expansion limits; the gateway accepts JSON only and size-limits it; `fieldValidation=Strict`. |
| T-13 | Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY`. |
| T-14 | Supply chain | Lockfiles, `npm ci`, npm install scripts not executed by default, Go module checksums, actions pinned to SHAs, dependency and image scanning, SBOMs. |
| T-15 | Audit tampering or gaps | Every call that can change something, refused ones and dry runs included, every session start and end, and every refused sign-in is recorded with action, target and outcome, and the user where known (ADR-0021). The log level cannot silence the records. The request ID is also the audit ID in the API server's log, which the gateway cannot alter. Keeping the records depends on the operator's log pipeline (R-04). |
| T-16 | Dev mode reaching production | Dev mode refused unless listening on loopback; insecure cookies refused outside dev mode; OIDC mode refuses non-secure cookies. |
| T-17 | Lab data leaking into the repository | Lab addresses, credentials and evidence stay outside Git; CI secret scanning. |
| T-18 | Terminal escape injection | Not applicable until a console exists (ADR-0008). |
| T-19 | Host header and DNS rebinding | Requests are refused (421) unless `Host` is in the allowlist (configured hosts plus allowed-origin hosts); health endpoints exempt. |
| T-21 | Password guessing against local accounts (ADR-0011) | Argon2id hashes (64 MiB, 3 passes; weaker hashes refused); 12-character minimum when hashing; per-username lockout after 5 failures in 15 minutes, counting attempts in flight, with existing accounts always tracked; invalid names refused before any check; best-effort per-address limit; identical responses and dummy-hash timing for unknown, disabled, locked and wrong-password cases; at most two verifications at once (memory). No MFA in local mode. Residual: an attacker can lock a known username out for 15 minutes at a time, or delay sign-ins by saturating the two verification slots; lockout state resets on gateway restart. |
| T-22 | Local account file disclosure or tampering | Only the gateway pod mounts the Secret, read-only and readable by its group alone; Forge never reads Secrets through its API; the file holds hashes, not passwords. Invalid files fail closed at startup and are rejected on reload. Login requires an allowed `Origin` and the `X-Forge-Login` header (login CSRF). Residual: whoever can write the Secret can grant themselves any group, as with any RBAC binding. |
| T-23 | BMC credentials exposed through the registration path (ADR-0012) | Credentials are written once, as the user, by a dedicated service that never reads Secrets: API responses are requested as `PartialObjectMetadata` and anything else is refused unread; the browser gets only the object reference; values are never logged or audited, and the encoded request body and the response are cleared after use (best effort: protobuf, base64 and transport buffers are not). Error messages from the API server are passed through with the username and password removed in plain, JSON-escaped and base64 form, because admission webhooks and policies may quote the request. Create never overwrites; rotation applies only to Secrets labelled `forge.beskar7.io/credentials=bmc` (JSON Patch `test`). Access checks answer Secret create and patch only, never read. Forge applies Beskar7's own bmc-addresses rules before writing, so a list Beskar7 would reject is never stored. Residual: a webhook could quote the credentials in a form Forge does not recognise (for example inside a larger encoded object); the plaintext passes through the browser, nginx and the gateway in transit (TLS at the ingress), as on any write path. |
| T-20 | Revoked session keeps working | Ending a session cancels its in-flight requests and watch streams; refreshes are serialized per session. End-to-end tested with Keycloak 26.7: disabling the user makes the next refresh fail and ends the Forge session. An IdP sign-out alone does not reliably revoke offline tokens, so the documented procedure is disabling the user. Residual: open watches continue until their 5 to 10 minute reconnect. |

## Trust assumptions

- The API server enforces RBAC and admission correctly; Beskar7 webhooks and CEL rules are authoritative.
- The IdP is trusted to authenticate users and to assert group membership correctly. In local mode, whoever can write the local account Secret holds that trust.
- TLS is terminated by the ingress or by nginx with a trusted certificate.
- The cluster operator restricts who can read the gateway's service account token and the OIDC client secret.

## Lab and production separation

Validation uses dedicated namespaces and `forge-` prefixes on the lab management cluster, disposable VM hosts behind Redfish emulators, and a dedicated OIDC realm. Production contexts are never used.
