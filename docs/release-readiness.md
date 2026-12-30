# Release readiness

Date: 2026-12-28, for 0.2.0. First written on 2026-12-13, at the end of milestone M9. Revision: see the commit that last changed this file. This assessment does not tag, publish or release anything; the decision is the maintainer's.

## Verdict

**No known finding blocks 0.2.0.** It adds support for Beskar7 v0.17 to 0.1.1. The [known limitations](#known-limitations) apply.

- **What changed.** The console, and in the gateway: guided provisioning accepts `by-id` and `by-path` disk links and refuses a host that no machine can claim yet, the configuration page knows v0.17's new setting, and the gateway reports whether Beskar7 inspects hosts by itself. The chart, the permissions it grants, the dependencies, both Dockerfiles and the release workflow are those of 0.1.1. The API only gained wording in a comment.
- **How it was reviewed.** Each pull request ([#75](https://github.com/beskar7/forge/pull/75) to [#79](https://github.com/beskar7/forge/pull/79)) had an independent review, and its medium findings were fixed before the merge. There was no separate security review like the [one before 0.1.0](#security-review-before-010).
- **What the lab check covered.** On 2026-12-27 the main new functions ran against Beskar7 v0.17.0 on VMs behind emulated BMCs ([scenario M](validation.md#scenario-status)). That was a local build of the console and the gateway with development sign-in, before this version was set. A template that asks for PCI devices was created, but no machine was made from it. What else the check did not cover is under [known limitations](#known-limitations).
- **The published version.** On 2026-12-28 the published 0.2.0 was installed in the lab, where an administrator signed in and read pages ([scenario J](validation.md#scenario-status)); the new functions were not tried again on it.

### 0.1.0

The fixes of the [security review before 0.1.0](#security-review-before-010) were released in 0.1.0-rc.5, and 0.1.0 was made from the same code. 0.1.0-rc.5 was installed in the lab, where an administrator signed in and read pages, the Users page among them. No account or grant was changed there, so the account management as changed by those fixes is covered by unit, integration and browser tests only.

Five release candidates came before 0.1.0: 0.1.0-rc.1 (a tag without published images), 0.1.0-rc.2, the first published to GHCR ([ADR-0023](adr/0023-release-distribution.md)), 0.1.0-rc.3 with user management ([ADR-0024](adr/0024-user-management.md)), 0.1.0-rc.4 with support for Beskar7 v0.16, and 0.1.0-rc.5 with the fixes of the security review.

Two items blocked the first release candidate, and both were resolved on 2026-12-13: Angular 20 was out of support (the frontend moved to Angular 22.3, supported until 2028-06; ADR-0002, risk R-09), and the license was not decided (Apache-2.0, ADR-0010; the licenses of all Go modules and npm packages in the product were checked).

### 0.1.1

0.1.1 fixes one defect of 0.1.0: the frontend reused connections to the gateway, so while an upgrade or rollback replaced the gateway, people could be signed out again right after signing in ([#73](https://github.com/beskar7/forge/pull/73)). CI now checks the frontend image for this. Apart from that nginx setting, the gateway's flag definitions moved within its source without changing, and the rest is documentation, tests and CI. The loop itself was seen in the logs of the install test, not reproduced on purpose in a cluster.

### For the maintainer

These are repository or product decisions that Forge's code cannot make:

- A ruleset that lets only the maintainer create `v*` tags is recommended for every release. Whoever can push a tag can publish a release ([ADR-0023](adr/0023-release-distribution.md)). Not set as of 2026-12-28.
- The [open decision](#open-decision-for-the-maintainer) on the product name.

Decided on 2026-12-13: `ForceRelease` and `DeleteRequest.allow_claimed` moved out of the generic `ResourceService` into `HostOperationsService` ([ADR-0019](adr/0019-host-operations.md)). The old parts were removed before the first release, as a one-off exception recorded in [ADR-0022](adr/0022-versioning.md).

## Security review before 0.1.0

Two independent reviews read what changed since 0.1.0-rc.1, at 0.1.0-rc.4 (c2eb126): one the gateway and user management, the other the frontend, the release workflow and the deployment files. Neither found anything critical or high.

| Review | Medium | Low | Outcome |
|---|---|---|---|
| Gateway and user management | 3: an admin who had just been disabled could undo that from an open session; audit records did not say which groups an account gained; a grant in a namespace that had left the settings could be neither seen nor revoked | 9 | The medium findings and seven of the low ones fixed, with a test for each medium one. Changes made on the Users page now apply at once. Documented rather than changed: in local mode `access` leads to `accounts`, and grants outlive a deleted account. What remains while the mounted account file lags is under [known limitations](#known-limitations) |
| Frontend, release and deployment | 3: whoever can push a tag can publish a release; a package that already existed was attested as if the release had built it; a stale account form could overwrite a change | 6 | Fixed in the console: the stale form, a grant that could differ from its preview, Inspect suggesting images of other namespaces, and resuming a host without asking for its name. Fixed in the release: only what the workflow itself built is attested or reused, published images are scanned, and the guide checks attestations by workflow and tag. Every finding is fixed or documented except one, left to a repository setting: who may push `v*` tags |

## Final reviews

Three independent reviews read `main` at the end of M8 (0e14613). Their findings, and what became of them (fixes merged in PR #39):

| Review | Critical or high | Medium | Low | Outcome |
|---|---|---|---|---|
| Architecture | Six findings: license ADR open; Angular 20 out of support; architecture docs stale; compatibility doc overstated degradation; ADR-0004 outdated; feature coverage outdated | 6 | 6 | The license was accepted on 2026-12-13, and Angular was resolved in M10. The docs were rewritten in M9b, and ADR-0002, ADR-0004 and ADR-0013 corrected. The navigation now leaves out pages of kinds that are not served (M9a). Configuration reference, API policy and the layering findings are listed under [known limitations](#known-limitations) |
| Security | None | 1: empty identity prefixes accepted by the gateway | 5 | The gateway refuses empty prefixes and plain-HTTP issuers (M9a). Register and threat-model entries that claimed more than the code (R-01, T-04, T-11, T-20) corrected. Accepted: every signed-in user sees the controller's version and whether host pools are on; schema documents are fetched per request without a cache |
| Code | None | 1: a provisioning create whose answer was lost was not undone | 2 | Fixed and tested in unit and integration tests (M9a). Quick actions no longer send status or rounded integers; a list that loses access drops its objects (M9a) |

The security review confirmed the main controls in the code: all tenant access is impersonated, inbound identity headers are stripped, the CSRF header and origin check run on every call, cookies are `__Host-` and HttpOnly, no Secret is readable, PromQL is fixed, the CSP has no `unsafe-inline`, and every CI action and base image is pinned by digest.

## Evidence

| Area | Evidence | Where |
|---|---|---|
| Unit tests | 684 frontend tests; Go unit tests for every gateway package | `make verify`, CI |
| Integration | Gateway against a real API server (envtest 1.35, Beskar7 v0.17.0 CRDs): impersonation, RBAC, every write path, watches, audit, provisioning undo | `make gateway-integration`, CI |
| Browser | 240 tests in Chromium, Firefox and WebKit: every page and tab in both themes at three widths, with no WCAG 2.2 A or AA violations found by axe | `make browser-test`, CI |
| Security | Adversarial tests of every RPC (no session, no CSRF, foreign origin and host, forged tokens, oversized and slow bodies, protected fields) | [threat model](security/threat-model.md) |
| Performance | 1,000 hosts, 1,000 machines, 100 pools, 100 clusters, 15 users | [performance.md](performance.md) |
| Install | Install, upgrade, failed upgrade, rollback and uninstall on kind without internet access; real OIDC with Keycloak | `make e2e-install`, `make e2e-oidc`; [validation.md](validation.md) |
| Lab | Registration, guided provisioning to a Ready node, configuration, the whole host lifecycle, and the main functions for Beskar7 v0.17 (scenario M), through the console, on VMs with emulated BMCs. Most of it ran with earlier builds and Beskar7 versions; each scenario names its own | [validation.md](validation.md) |
| Dependency licenses | Every Go module in the gateway binary and every production npm package has a license ADR-0010 allows; no copyleft | `make gateway-licenses` (CI job `gateway`), Trivy (CI job `trivy-fs`) |
| Published release | 0.2.0: checksums, attestations of both images, the chart, the manifests and the bundle, and pulls without credentials checked after publishing; installed in the lab with Helm as an upgrade of 0.1.1 | [releases](https://github.com/beskar7/forge/releases), [validation.md](validation.md) (scenario J) |
| Reproducible build | See below | `make reproducible-check`, CI job `reproducible-build` |
| Screenshots | A selection of pages from seeded example data, taken before the support for Beskar7 v0.17 | [screenshots](screenshots/README.md) |

### Reproducible build

`scripts/check-reproducible.sh` exports the committed tree twice into different directories. It builds the gateway binary and the frontend bundle in each with build caches of their own (the Go module and npm download caches are shared), and fails unless the two builds are byte-identical. With `--images` it also builds both container images and checks that the binary and the bundle inside them are those same bytes. CI runs it on every change.

Result in CI at 06c11ea, the last change before this version was set: both builds identical; the gateway image held the same binary, and the frontend image the same bundle (90 files).

The images themselves are not byte-reproducible. Layer timestamps differ, and the frontend image applies the Alpine security updates available on the day it is built. Their base images are pinned by digest.

## Known limitations

Not supported, because Beskar7 does not offer it: power actions, remote console, secure erase, maintenance mode, and firmware and RAID settings. PCI devices, GPUs among them, are listed only from Beskar7 v0.17, by ID and class ([feature coverage](feature-coverage.md#capability-classification)).

Not validated:
- Physical hardware. All lab runs used VMs behind emulated BMCs.
- Draining a node, BMC outages, inspection timeouts and hardware that does not meet the requirements (validation scenarios F and I).
- An inspection before a claim of a server that is on, or one that times out, and a `Generic` image whose node joins a cluster (scenario L).
- With Beskar7 v0.17 (scenario M): whether the installed node becomes Ready, a machine that requires PCI devices, on a host that has them or lacks them, also with `matchAt: Claim`, a hook that holds a claim's boot, a wipe or the first boot, automatic inspection set at registration, after a wipe or when it fails, the limit on inspections at once, the forced power-off after an install, a first boot that waits for the BMC, and `by-id` disk links.
- Cluster API v1.13 (the lab runs v1.12, same contract), multi-node provisioning, and a real cluster's undo of guided provisioning.
- An identity provider other than Keycloak, and `helm upgrade` of a Beskar7 release with the exported values.

Product limits:
- One gateway replica. A restart signs everybody out (R-02, ADR-0005).
- Local accounts: a change made with kubectl or GitOps takes one to two minutes to reach the gateway. Until then, someone it disabled who holds `access` but not `accounts` can still grant access. A gateway restart within that time after a change on the Users page puts the previous accounts in force until the file arrives, and putting the Secret back to exactly its previous content takes up to three minutes (T-24 in the [threat model](security/threat-model.md)).
- The daily scan covers the dependencies on `main` (without npm development dependencies) and the images of the latest release only. It reports high and critical vulnerabilities, from Trivy only those with a fix, and any that the gateway's Go code can reach. Older releases are not scanned or patched.
- Inspecting a host before a claim (Beskar7 v0.16) is offered for one host at a time, and Forge cannot cancel a run ([ADR-0025](adr/0025-inspect-before-a-claim.md)).
- Groups are read again only when the identity provider returns a new ID token on refresh (T-20).
- The audit `client` field can be trusted only at its end ([install guide](operations/install.md#audit-records)).
- The API is alpha. [CHANGELOG.md](../CHANGELOG.md) records what each version contains, and [ADR-0022](adr/0022-versioning.md) says what its version number and the `forge.v1alpha1` API promise.

Optional items of the mandate, added after 0.2.0: the diagnostic export with secret redaction ([ADR-0026](adr/0026-diagnostic-export.md)), and controller logs ([ADR-0027](adr/0027-controller-logs.md)), which cannot be followed live yet and have not been tried on a real cluster.

## Compatibility

[compatibility.md](compatibility.md): Beskar7 v0.17.x (target), v0.16.x, v0.15.x and v0.14.x; v0.13 without host pools. Cluster API v1.13 contract `v1beta2`. Kubernetes management clusters supported by that Cluster API release. Current Chromium, Firefox and WebKit.

## Open decision for the maintainer

- Product name "Beskar7 Forge", not yet in the design system's naming guidelines.

Settled since the first version of this document: the Angular upgrade, the license, the required checks on `main` (all 12 CI jobs), and the shape of the API. 0.1.0 shipped `forge.v1alpha1` as it was, with the operations on hosts in their own service (ADR-0019); later breaking changes go into a new API version ([ADR-0022](adr/0022-versioning.md)).
