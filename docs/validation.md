# Validation

Evidence levels: unit-tested, integration-tested, browser-tested, emulator-validated, VM-lab-validated, physical-hardware-validated, not yet validated. Emulated Redfish behaviour is never reported as vendor hardware qualification. Environment-specific addresses, credentials and raw evidence are kept outside Git.

## Lab environment (sanitized)

- Management cluster: k0s v1.34, Cluster API v1.13 core with kubeadm, k0s and Kairos providers, Beskar7 v0.14.0 controller (upgraded from v0.13.0).
- Hosts: disposable libvirt VMs registered as PhysicalHosts, each behind a sushy Redfish emulator; dedicated PXE network and boot service.
- Forge validation uses dedicated `forge-` namespaces and resource prefixes and removes what it creates.

## Scenario status

| Scenario | Description | Status |
|---|---|---|
| A | Inventory and registration | Emulator-validated in the lab on 2026-12-11 against the Beskar7 v0.14.0 controller. A user with create on PhysicalHosts and create/patch on Secrets in a `forge-` namespace, and no Secret read, completed the wizard in a headless browser (Playwright) through the dev gateway. The calls ran in order: host dry run, Secret dry run, Secret create, host create. The Secret carried the expected labels and the `bmc-addresses` and `bmc-insecure-transport` annotations. Beskar7 authenticated to a sushy fake-driver Redfish BMC that requires basic auth, using the credentials Forge wrote, and reported `RedfishConnectionReady=True` and `Available`. The password appeared in no HTTP response, page or gateway log; audit records carried names only. Objects were removed afterwards. Rotation from the console was emulator-validated the same day: a host registered with a password the fake BMC refused went to `Error` (`RedfishQueryFailed`, 401); after "Rotate credentials" on the host page, driven by the same Playwright approach (Secret dry run, then rotate; the user had patch but no read on Secrets) Beskar7 reported `RedfishConnectionReady=True` and `Available` within 9 seconds. Neither password appeared in any response or page; the Secret kept its labels and annotations; audit records carried names only. Not covered: TLS BMCs and the CA bundle path |
| B | Hardware inspection | Not yet validated |
| C | Host pools | Console only, lab-checked on 2026-12-11 against Beskar7 v0.14.0: the gateway reported the pool capability degraded and the console warned that no controller acts on pools; a pool created through the form (dry run, then create) was accepted by the API server, shown with its grant and membership label, and deleted with the typed-name confirmation. On 2026-12-11 the lab controller was started with `--enable-host-pools` (and the upstream pool ClusterRole): an empty pool (`forge-lab-smoke`, no members) got the controller's finalizer and `ClaimsValid=True`, the console showed it live, and it was deleted cleanly. Members and claims through a pool are not validated |
| D | Machine provisioning | Not yet validated end to end (M5d). Guided provisioning (ADR-0013) lab-checked as a dry run only on 2026-12-11: as a user bound to the provisioner role in the host namespace, through the gateway against CAPI v1.12.2 and Beskar7 v0.14.0 webhooks, all six steps (pin, Beskar7Cluster, Cluster, Beskar7Machine, Machine, Secret) passed and nothing was written. Machine pages lab-checked only with an ownerless (inert) Beskar7Machine: list, detail, read-only YAML and delete; the lab has no Cluster API clusters |
| E | Configuration editing (form and YAML) | YAML editing of PhysicalHost implemented and unit-tested; gateway update path end-to-end tested. Beskar7MachineTemplate create and clone-to-edit forms lab-checked on 2026-12-11 (dry run, create, delete of the clone); YAML edit not yet validated in the lab |
| F | Failure and recovery | Not yet validated |
| G | Authentication and authorization | End-to-end tested on kind with Keycloak 26.7 and with local accounts (`make e2e-oidc`); lab IdP not yet validated |
| H | Terminal and console | Not applicable: no upstream console (ADR-0008) |
| I | Deprovisioning and cleaning | Not yet validated |
| J | Helm deployment lifecycle | Not yet validated |

## Automated test summary

| Component | Level | Result |
|---|---|---|
| Gateway auth (identity mapping, redirects, sessions, CSRF, origin, logout) | Unit | Passing |
| Gateway resources (diff, protected paths, redaction, allowlist) | Unit | Passing |
| Frontend (session and sign-in including local accounts, live lists, host views; YAML editor: permission check, dry-run review with diff, apply, stale edits, YAML errors; line diff; credential rotation form: Secret patch access check, validation, dry run then rotate, password cleared, refusal shown) | Unit (Vitest) | Passing. Registration and rotation were also driven in a headless browser (Playwright scripts kept outside Git) against the lab in scenario A; there is no automated browser suite in CI yet |
| Local accounts (account file parsing and name rules, Argon2id parameters, reload keeping the last good file, lockout and address limits, login CSRF, identical refusals, session ends when the account changes, open requests cancelled on reload) | Unit | Passing |
| Gateway against a real API server (envtest 1.35, Beskar7 v0.14.0 CRDs): gateway identity has no direct read access; RBAC decided under impersonation per namespace; `system:` identities refused; Secrets refused even when the user may read them; redaction on get and watch, marker restored on unrelated edits, edits of redacted values refused; protected paths (claims, finalizers, status, signed annotations, Cluster API labels) refused; stale resourceVersion aborted; dry run not persisted; watch add/modify/delete and denied namespaces; create with a claim refused; delete preconditions (uid, resourceVersion); write-only BMC credentials (create without read access, metadata-only responses, never overwrites, rotation only of Forge-labelled Secrets, RBAC, input validation, Secret write access checks only) | Integration | Passing (`make gateway-integration`, CI job `gateway-integration`) |
| Deployed chart with real OIDC (kind, Keycloak 26.7, TLS edge with a test CA, restricted Pod Security, NetworkPolicies enforced): login through the Keycloak form; unverified email refused; username and group mapping with prefixes; groups outside allowedGroups dropped; no tokens in cookies; viewer and operator RBAC profiles under impersonation; redaction in the browser; CSRF and origin checks; watch through the edge and the frontend nginx; refresh after access token expiry; disabling the user at Keycloak ends the session; logout. Then the same install upgraded to local accounts, with hashes made by the shipped image: IdP routes absent; login CSRF and refusals; identity mapping and RBAC; lockout; disabling an account in the Secret ends its session without a restart | End to end | Passing (`make e2e-oidc`, CI job `e2e-oidc`) |
