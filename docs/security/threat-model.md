# Forge threat model

Status: revised at each milestone; every threat was last checked against code and tests in M8. [Verification](#verification) names the test behind each mitigation, and what has none. Accepted and open risks are in [risk-register.md](risk-register.md).

## System boundaries and data flows

```mermaid
flowchart LR
  B[Operator browser] -- HTTPS same origin --> N[nginx: static assets + proxy]
  N -- /forge.v1alpha1.* /auth/* --> G[Forge gateway]
  B -. redirect .-> I[OIDC provider]
  G -- code exchange, refresh, JWKS --> I
  G -- impersonated requests --> K[Kubernetes API server]
  G -. optional fixed queries .-> P[Prometheus]
  K --> C[Beskar7 controllers]
  C -- Redfish --> M[BMCs]
  C -- iPXE / callbacks --> H[Bare-metal hosts]
```

Trust boundaries: browser to nginx (internet or corporate network), nginx to gateway (pod network), gateway to IdP, gateway to API server, gateway to Prometheus when configured. The browser never talks to any of these except the IdP, nor to BMCs or hosts. Forge never talks to BMCs or hosts.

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
| T-01 | Session theft through XSS | Tokens never reach the browser. Session cookie HttpOnly. CSP `script-src 'self'`, styles only from Forge or with a nonce that is new on every load, no `unsafe-inline` or `unsafe-eval`; Angular template sanitization; no `innerHTML` bindings of resource data; YAML shown as text. |
| T-02 | CSRF | Per-session CSRF token header required on every RPC and on logout; `SameSite=Lax`; requests with a foreign `Origin` rejected. |
| T-03 | Login CSRF and code injection | PKCE S256, state bound to a `__Host-` login cookie compared in constant time, nonce verified, pending login state sealed (AES-GCM) in that cookie rather than held server side and expiring after 10 minutes, open redirects prevented (`SafeRedirect` validates the cleaned path and rejects backslashes, userinfo and schemes; `Location` written verbatim). |
| T-04 | Identity forgery or privilege escalation through impersonation | Identity only from verified ID tokens; `system:` names, and names with surrounding white space or control characters that could hide one, rejected; a username and a groups prefix are required (the gateway refuses to start with either empty, or starting with `system:`), so no IdP name maps to an existing subject such as `kubeadm:cluster-admins`; inbound identity headers stripped; impersonation headers set only by the gateway; redirects from the API server are not followed, because the gateway's token would go with the request; gateway service account holds `impersonate` and minimal read rights, not cluster-admin. Residual risk: the service account token can impersonate any non-system user (R-01). |
| T-05 | Cross-namespace access | All reads and writes run as the user; no shared privileged cache; namespace selector is navigation only. |
| T-06 | Shared-pool metadata disclosure | Pools are cluster-scoped; their status holds only counters. Forge computes pool membership views from hosts the user can list; it never aggregates hosts the user cannot read. Pool capacity shown to a tenant is limited to the pool's own status counters. |
| T-07 | Secret disclosure | Secrets are not allowlisted for read. `Redact` removes Secret data defensively, replaces HMAC binding and retired secret-bearing annotations, strips `managedFields` and `last-applied-configuration`, blanks inline kubeadm `files[].content` and `users[].passwd` and the tokens, certificate keys and kubeconfig users a node joins with, and removes URL userinfo (also with unescaped characters in the password, with slashes written as `\/`, and as Go's URL errors repeat it), bearer tokens and basic authorization headers from event, condition and error text. Logs never include objects or tokens. |
| T-08 | Bypassing Beskar7 lifecycle safeguards | Signed annotations, controller-owned spec fields, finalizers and owner references are protected in the gateway. Forge issues no Redfish commands. Deleting a claimed host and force release have their own checks in the gateway, and confirmations in the console (ADR-0019). The gateway refuses to delete a Cluster API Machine that a control plane manages (ADR-0020). |
| T-09 | Stale or duplicate destructive operations | Update requires the base resourceVersion and patches with a `test` operation; delete requires a UID precondition; UI disables resubmission while a request is in flight. |
| T-10 | Resource exhaustion | Request bodies capped at 2 MiB before and after decompression, and at 64 KiB unless the call carries an object, because a message of many empty parts takes a hundred times its size in memory; objects capped at 1 MiB, 64 levels, 10,000 values and paths of 4096 characters, the levels and values counted before decoding; error messages of the API server cut at 8 KiB; list page size capped at 200; per-user watch cap; session store bounded globally and per user (10), pending logins carried in sealed cookies instead of memory; responses capped at 64 MiB; 10 seconds to send the headers, 10 seconds for the body of a request whose sender is not known yet and a minute for others, and a quarter of a second for the rest of a body once the request is answered; at most 4 calls of a user and 12 in total worked on at once, the others waiting unread, with 90 seconds to take an answer; at most 128 calls of a user open at all, and 32 watch streams of a user (the chart's default) and 400 in total, each with a small buffer, 30 seconds to take an event and no replay of the inventory; one read of a controller log per user and three in total, with places of their own, each at most 16 MiB and 20 seconds; more are refused, and 1,000 connections are accepted in total, with a port of their own for the probes; the runtime collects garbage harder from four fifths of the container's memory on; 50 requests a second to the API server per user. Residual: users acting together can slow the console down (R-12). |
| T-11 | SSRF | The gateway contacts only the configured API server, IdP and, if set, Prometheus. The issuer must use https (plain HTTP only on loopback, for tests). The token, key and sign-out endpoints come from the issuer's discovery document and are trusted as the issuer is; they are not checked against the issuer's host. It fetches no URL a user supplies (image digests are validated for format only), follows no redirect from the API server or Prometheus, and users cannot supply PromQL (ADR-0018). |
| T-12 | Malicious YAML | YAML is parsed in the browser with a maintained parser with alias expansion limits; the gateway accepts JSON only and size-limits it; `fieldValidation=Strict`. |
| T-13 | Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options: DENY`. |
| T-14 | Supply chain | Lockfiles, `npm ci` without install scripts, Go module checksums, actions, base images and scanners pinned by digest, dependency, secret, licence and image scanning in CI; a daily scan of the dependencies on `main` and the images of the latest release (`scan.yml`). Released images, the chart and the release files carry build provenance attestations (ADR-0023). Not yet: SBOMs. |
| T-15 | Audit tampering or gaps | Every call that can change something, refused ones and dry runs included, every opened controller log, every session start and end, and every refused sign-in is recorded with action, target and outcome, and the user where known (ADR-0021). The log level cannot silence the records. The request ID is also the audit ID in the API server's log, which the gateway cannot alter. Keeping the records depends on the operator's log pipeline (R-04). |
| T-16 | Dev mode reaching production | Dev mode refused unless listening on loopback; insecure cookies refused outside dev mode; OIDC mode refuses non-secure cookies. |
| T-17 | Lab data leaking into the repository | Lab addresses, credentials and evidence stay outside Git; CI secret scanning. |
| T-18 | Terminal escape injection | Terminal sequences and control characters are removed from controller logs, line breaks within a value are shown as `\n`, and the browser shows lines as text without markup or links (ADR-0027). Forge has no terminal (ADR-0008). |
| T-19 | Host header and DNS rebinding | Requests are refused (421) unless `Host` is in the allowlist (configured hosts plus allowed-origin hosts); health endpoints exempt. |
| T-21 | Password guessing against local accounts (ADR-0011) | Argon2id hashes (64 MiB, 3 passes; weaker hashes refused); 12-character minimum when hashing; per-username lockout after 5 failures in 15 minutes, counting attempts in flight, with existing accounts always tracked; invalid names refused before any check; best-effort per-address limit; identical responses for unknown, disabled, locked and wrong-password cases, and a dummy hash so that unknown, disabled and wrong take the same time (a locked name is refused at once, whether or not it exists); at most two verifications at once (memory). No MFA in local mode. Residual: an attacker can lock a known username out for 15 minutes at a time, or delay sign-ins by saturating the two verification slots; lockout state resets on gateway restart. |
| T-22 | Local account file disclosure or tampering | Only the gateway pod mounts the Secret, read-only and readable by its group alone; Forge's resource API never reads Secrets, and the Users page reads and writes this one only as a user who holds the `accounts` profile (T-24); the file holds hashes, not passwords. Invalid files fail closed at startup and are rejected on reload. Login requires an allowed `Origin` and the `X-Forge-Login` header (login CSRF). Residual: whoever can write the Secret can grant themselves any group, as with any RBAC binding. |
| T-23 | BMC credentials exposed through the registration path (ADR-0012) | Credentials are written once, as the user, by a dedicated service that never reads Secrets: API responses are requested as `PartialObjectMetadata` and anything else is refused unread; the browser gets only the object reference; values are never logged or audited, and the encoded request body and the response are cleared after use (best effort: protobuf, base64 and transport buffers are not). Error messages from the API server are passed through with the username and password removed in plain, JSON-escaped and base64 form, because admission webhooks and policies may quote the request. Create never overwrites; rotation applies only to Secrets labelled `forge.beskar7.io/credentials=bmc` (JSON Patch `test`). Access checks answer Secret create and patch only, never read. Forge applies Beskar7's own bmc-addresses rules before writing, so a list Beskar7 would reject is never stored. Residual: a webhook could quote the credentials in a form Forge does not recognise (for example inside a larger encoded object); the plaintext passes through the browser, nginx and the gateway in transit (TLS at the ingress), as on any write path. |
| T-20 | Revoked session keeps working | Ending a session cancels its in-flight requests and watch streams; refreshes are serialized per session. End-to-end tested with Keycloak 26.7: disabling the user makes the next refresh fail and ends the Forge session. An IdP sign-out alone does not reliably revoke offline tokens, so the documented procedure is disabling the user. Residual: open watches continue until their 5 to 10 minute reconnect. Groups are read again only when the IdP returns a new ID token with a refresh; an IdP that omits it leaves a removed group in the session until the session ends (12 hours at most), so remove the user's access in Kubernetes as well, or disable the user. |
| T-25 | Disclosure through controller logs (ADR-0027) | The logs are free text about all namespaces, so few people may read them: a profile of its own, off by default, given in the chart only and never cluster-wide. The gateway reads as the user and refuses other namespaces, Deployments that are no controllers and Pods of others. Each line is bounded, taken apart, stripped of terminal sequences and invisible characters, and searched for secrets by the name of a field and by form; the first line of an answer is held back unless it is whole. A log is never part of the diagnostic export, is not stored, and its lines never reach the gateway's own log. Each opened log is recorded. Residual: a secret in a form the rules do not know is shown (R-08), which the page says; with kubectl a holder reads the log of every Pod in these namespaces as it is; whoever may already read them in Kubernetes needs no profile. |
| T-24 | Privilege escalation through the Users page (ADR-0024) | The page reads and writes as the signed-in user; the gateway has no RBAC or Secret rights of its own. Kubernetes refuses a binding of a role the user may not bind (escalation check), and the chart's `access` profile may bind only Forge's profile roles. Grants are bindings with fixed names derived from the grant, labelled `forge.beskar7.io/grant`; only bindings with that label and a Forge role are revoked, each with a UID precondition. Account changes carry the Secret's resourceVersion, are checked by the same parser as sign-in before they are written, and refuse to delete or disable the signed-in account. They are refused when the caller's own account in the Secret was disabled, removed, regrouped or given another password, and they apply to sign-in and open sessions at once, so a revoked admin cannot undo it; the API server's messages about the Secret are not passed on, and passwords are never logged or audited. A binding is a Forge grant only if its label, single subject, name and ID agree, so a copied label cannot hide access or widen a revoke. Residual: with kubectl, `access` can delete any binding in the cluster (cluster-admin ones included), bind `components` cluster-wide and bind a Role named like `configuration` or `accounts` in any namespace, since Kubernetes cannot limit delete by label or bind by scope; it can revoke grants of others; `accounts` can read the password hashes and regroup any account, and `access` can grant itself `accounts`, so in local mode either is worth the strongest group bound to local accounts. A gateway restart before the mounted file is updated (one to two minutes) puts the previous accounts in force until then. After a change on the page, putting back exactly the previous Secret with kubectl takes up to three minutes to act. Someone with `access` but not `accounts` who was disabled with kubectl can still grant access until the file is updated and their session ends: review the Access tab after removing an administrator. Both are administrator profiles. |

## Verification

Where each mitigation is tested. *Unit* and *integration* are the Go tests (integration runs against a real API server), *browser* is `make browser-test`, *e2e* is `make e2e-oidc` with Keycloak and the Helm chart on kind.

| ID | Tests | Not tested |
|---|---|---|
| T-01 | Browser: markup in an error message shown as text, the CSP on every kind of answer, no violation on any page, no token in cookies or storage a script can read | Angular itself |
| T-02 | Unit: every RPC in the API definition refuses a missing or wrong token and foreign, `null` and look-alike origins. Browser: the same through nginx, with the correct call succeeding | |
| T-03 | Unit: state, nonce, PKCE, the sealed cookie, redirects, and ID tokens that are forged, expired or meant for somebody else. E2e: the real flow | |
| T-04 | Unit: `system:` names and hidden ones, prefixes, stripped headers, unfollowed redirects. Integration: the gateway's own account has no access. Browser: forged identity headers | A stolen gateway token (R-01) |
| T-05 | Integration: list and watch across namespaces, writes without the right. Browser: a user of one namespace | |
| T-06 | Browser: a user of one namespace sees only that namespace's hosts | Pool counters are visible to whoever may read the pool, by design |
| T-07 | Unit: redaction, passwords in error text. Integration and browser: Secrets refused to a user who may read them with kubectl. Browser: no password in an answer or, after the whole run, in the gateway's log, plain or base64 | Secrets in free text in a form Forge does not know (R-08), also in a diagnostic export that a user shares (ADR-0026; unit tests plant markers, known secrets and known names); the text of watch errors |
| T-08 | Unit: every protected field, annotation and label for every writable kind; 40,000 random edits compared independently of the code under test. Integration: new objects, claimed hosts, managed Machines. Browser: a protected field in the editor | |
| T-09 | Integration: stale edits and deletes, a wrong UID, a change between the gateway's check and its write. Browser: stale edits, typed deletion | |
| T-10 | Unit: body size, compressed, slow and unfinished bodies, deep objects, message sizes per call, working, waiting and open calls per user, calls and streams in total, answers and streams nobody reads, API requests per user, the memory target, session limits. Integration: the watch limit per user, no watch without a version. Load: 15 users at once and 400 unread streams with a large inventory (`make performance-test`) | The limits on pages, answer size, connections and the time to send headers |
| T-11 | Unit: redirects of the API server, Prometheus and IdP, fixed PromQL | |
| T-12 | Unit: multiplying and circular aliases, tags, prototype keys; JSON size and depth. Integration: unknown fields refused | |
| T-13 | Unit and browser: the headers on every kind of answer | |
| T-14 | CI: the scans, on every change and daily | Pinning is checked in review, not by a test |
| T-15 | Unit and integration: a record for every write, refused ones included; lost records reported; the same ID in the API server's audit log | |
| T-16 | Unit: dev mode off loopback and insecure cookies outside dev mode stop the gateway from starting | |
| T-17 | CI: secret scan | Lab addresses are checked in review |
| T-18 | Unit: sequences and invisible characters in lines; markup shown as text | |
| T-19 | Unit: the allowlist, for every RPC | |
| T-20 | Unit: cancelled requests and refresh. Browser: sign-out ends the session on the server. E2e: a disabled user | |
| T-21 | Unit: lockout, limits, equal answers, the dummy hash | The limit of two password checks at once |
| T-22 | Unit: rejected files and reload, login CSRF | |
| T-23 | Unit: errors without credentials, metadata-only answers. Integration: create, rotate, rights. Browser: registration | |
| T-24 | Unit: profile matching, grant labels, prefixes, input checks, hidden Secret errors. Integration: the API server refuses a grant of a role the user may not bind; a grant takes effect in its namespace only and its revoke ends it; viewers cannot list or revoke; stale and self-affecting account changes refused; unchanged hashes and other Secret keys kept; a grant in two fixed namespaces and its revoke; a copied grant label neither joins a grant nor is revoked. Unit, against a stand-in API server: a caller whose account was disabled, removed or given another password is refused; a change applies at once and a lagging file does not undo it; records name privilege changes; API errors never quote the file; a revoke reaches former namespaces and goes on after a failure. Browser unit: warnings when admins remove their own group or revoke a grant that applies to them. Chart: the access profile binds named roles only | Revoking grants of others is by design |
| T-25 | Unit: the forms of a secret Forge knows, plain, quoted, nested, in the name of a field, cut, over several lines, and with terminal sequences or invisible characters inside; forged and endless lines; a time limit on hostile input; the byte and time limits of a read, which never shows old lines as the newest; the places for reads. Integration, with a stand-in for the kubelet: a user without the right, other namespaces, Deployments and Pods refused before the node is asked; one record for each request; no line in the gateway's log or its audit records. Browser: a planted password does not reach the page. Chart: never a ClusterRole or a ClusterRoleBinding, nothing without a binding, no `bind` | What real controllers log: checked for Beskar7 v0.17 by reading its log calls, not for the Cluster API controllers. Forms known to get through: a password of several words without quotes, one whose name stands in the line before or behind it, and unusual names such as `auth` or `pass` |

No outside party has tested Forge.

## Trust assumptions

- The API server enforces RBAC and admission correctly; Beskar7 webhooks and CEL rules are authoritative.
- The IdP is trusted to authenticate users and to assert group membership correctly. In local mode, whoever can write the local account Secret holds that trust.
- TLS is terminated by the ingress or by nginx with a trusted certificate.
- The cluster operator restricts who can read the gateway's service account token and the OIDC client secret.

## Lab and production separation

Validation uses dedicated namespaces and `forge-` prefixes on the lab management cluster, disposable VM hosts behind Redfish emulators, and a dedicated OIDC realm. Production contexts are never used.
