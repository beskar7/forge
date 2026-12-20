# Release candidate readiness

Date: 2026-12-13, at the end of milestone M9. Revision: see the commit that last changed this file. This assessment does not tag, publish or release anything; the decision is the maintainer's.

## Verdict

**No finding blocks a release candidate any more.** Two items blocked one at the end of M9; both are resolved. The first release candidate is 0.1.0-rc.1, tagged `v0.1.0-rc.1` on 2026-12-13, without published images. 0.1.0-rc.2 is the first release published to GHCR ([ADR-0023](adr/0023-release-distribution.md)); 0.1.0-rc.3 adds user management ([ADR-0024](adr/0024-user-management.md)), and 0.1.0-rc.4 support for Beskar7 v0.16. The [known limitations](#known-limitations) below still apply. The [changelog](../CHANGELOG.md) and the [versioning policy](adr/0022-versioning.md) are in place.

1. **Angular 20 left long-term support on 2026-11-28** and receives no security fixes (risk R-09, [Angular releases](https://angular.dev/reference/releases)). The implementation mandate asked for Angular 20; on 2026-12-13 the maintainer decided to move to Angular 22 (supported until 2028-06) once M9 is merged. **Resolved in M10:** the frontend now runs on Angular 22.3 (ADR-0002 amended, risk R-09 mitigated), with every unit, browser and accessibility test rerun.
2. **The license was not decided.** ADR-0010 (Apache-2.0) was still "Proposed", although the repository was public and the root `LICENSE` file and the headers of most Go sources already said Apache-2.0. **Resolved on 2026-12-13:** the maintainer accepted ADR-0010. The licenses of the Go modules in the gateway and of the npm packages in the frontend bundle were checked at the same time: all permissive.

Everything else needed for a release candidate is in place, or is a documented limitation that does not block one. No finding rated high is open.

Decided on 2026-12-13: `ForceRelease` and `DeleteRequest.allow_claimed` moved out of the generic `ResourceService` into `HostOperationsService` ([ADR-0019](adr/0019-host-operations.md)). The old parts were removed before the first release, as a one-off exception recorded in [ADR-0022](adr/0022-versioning.md).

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
| Unit tests | 557 frontend tests (before M10 the runner counted 17 of them twice, as 574); Go unit tests for every gateway package | `make verify`, CI |
| Integration | Gateway against a real API server (envtest 1.35, Beskar7 v0.16.0 CRDs): impersonation, RBAC, every write path, watches, audit, provisioning undo | `make gateway-integration`, CI |
| Browser | 213 tests in Chromium, Firefox and WebKit: every page and tab in both themes at three widths, with no WCAG 2.2 A or AA violations found by axe | `make browser-test`, CI |
| Security | Adversarial tests of every RPC (no session, no CSRF, foreign origin and host, forged tokens, oversized and slow bodies, protected fields) | [threat model](security/threat-model.md) |
| Performance | 1,000 hosts, 1,000 machines, 100 pools, 100 clusters, 15 users | [performance.md](performance.md) |
| Install | Install, upgrade, failed upgrade, rollback and uninstall on kind without internet access; real OIDC with Keycloak | `make e2e-install`, `make e2e-oidc`; [validation.md](validation.md) |
| Lab | Registration, guided provisioning to a Ready node, configuration, and the whole host lifecycle through the console, on VMs with emulated BMCs | [validation.md](validation.md) |
| Dependency licenses | Every Go module in the gateway binary and every production npm package has a license ADR-0010 allows; no copyleft | `make gateway-licenses` (CI job `gateway`), Trivy (CI job `trivy-fs`) |
| Reproducible build | See below | `make reproducible-check`, CI job `reproducible-build` |
| Screenshots | Every page, light and dark, from seeded example data | [screenshots](screenshots/README.md) |

### Reproducible build

`scripts/check-reproducible.sh` exports the committed tree twice into different directories. It builds the gateway binary and the frontend bundle in each with build caches of their own (the Go module and npm download caches are shared), and fails unless the two builds are byte-identical. With `--images` it also builds both container images and checks that the binary and the bundle inside them are those same bytes. CI runs it on every change.

Result after M9a (899df3b, Go 1.27.5; locally with Node 24.24, in CI with Node 24.22): both builds identical; the gateway image held the same binary, and the frontend image the same bundle (90 files). The same held at the end of M8 (0e14613).

The images themselves are not byte-reproducible. Layer timestamps differ, and the frontend image applies the Alpine security updates available on the day it is built. Their base images are pinned by digest.

## Known limitations

Not supported, because Beskar7 does not offer it: power actions, remote console, secure erase, maintenance mode, firmware and RAID settings, and accelerator inventory ([feature coverage](feature-coverage.md#capability-classification)).

Not validated:
- Physical hardware. All lab runs used VMs behind emulated BMCs.
- Draining a node, BMC outages, inspection timeouts and hardware that does not meet the requirements (validation scenarios F and I).
- An inspection before a claim of a server that is on, or one that times out, and a `Generic` image whose node joins a cluster (scenario L).
- Cluster API v1.13 (the lab runs v1.12, same contract), multi-node provisioning, and a real cluster's undo of guided provisioning.
- An identity provider other than Keycloak, and `helm upgrade` of a Beskar7 release with the exported values.

Product limits:
- One gateway replica. A restart signs everybody out (R-02, ADR-0005).
- Inspecting a host before a claim (Beskar7 v0.16) is offered for one host at a time, and Forge cannot cancel a run ([ADR-0025](adr/0025-inspect-before-a-claim.md)).
- Groups are read again only when the identity provider returns a new ID token on refresh (T-20).
- The audit `client` field can be trusted only at its end ([install guide](operations/install.md#audit-records)).
- There is no reference table of every chart value and gateway flag; `values.yaml` and `forge-gateway --help` are the reference.
- 0.1.0-rc.4 is a release candidate; 0.1.0 has not been released yet. [CHANGELOG.md](../CHANGELOG.md) records what each version contains, and [ADR-0022](adr/0022-versioning.md) says what its version number and the `forge.v1alpha1` API promise.

Optional items of the mandate that were not built: controller logs in the console, and a diagnostic export with secret redaction.

## Compatibility

[compatibility.md](compatibility.md): Beskar7 v0.16.x (target), v0.15.x and v0.14.x; v0.13 without host pools. Cluster API v1.13 contract `v1beta2`. Kubernetes management clusters supported by that Cluster API release. Current Chromium, Firefox and WebKit.

## Open decisions for the maintainer

- Angular upgrade: done in M10 (Angular 22).
- License: done, ADR-0010 accepted (Apache-2.0).
- API shape of host and machine operations, before the API is called stable.
- Product name "Beskar7 Forge", not yet in the design system's naming guidelines.
- Required checks on `main`: done on 2026-12-13. Every CI job is required: `browser-tests`, `e2e-install` and `reproducible-build` joined the nine checks that already were.
