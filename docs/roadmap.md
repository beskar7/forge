# Roadmap

Status as of 2026-12-28. The current release is 0.2.0, with support for Beskar7 v0.17; the [release readiness assessment](release-readiness.md) says what it was checked with and what was not. Milestones follow the implementation mandate; each lands as one or more reviewed pull requests.

| Milestone | Scope | Status |
|---|---|---|
| M0 | Discovery, capability analysis, coverage matrix, ADRs, threat model, CI foundations | Done (PR #1) |
| M1 | Angular app, design system, shell, theme, gateway, contract, containers, Helm, health | Done (PR #2, PR #3); in-cluster OIDC end to end moves to M2 |
| M2 | OIDC sessions, impersonation, allowlists, read operations, watches, security tests | Done (PR #4, PR #5, PR #6 local accounts for installs without an IdP, ADR-0011) |
| M3 | Overview, host inventory and detail, hardware, conditions, events, host registration, YAML editing | Done: overview, host list and detail (PR #2); YAML view and edit with dry-run diff (PR #7); host registration with write-only BMC credentials (PR #8, ADR-0012); lab fixes (PR #9); BMC credential rotation from the host page (PR #10); graceful gateway and frontend rollouts (PR #11). Registration and rotation emulator-validated in the lab (scenario A) over plain HTTP, and on 2026-12-20 over TLS with a CA bundle |
| M4 | PhysicalHostPool, machines, machine templates, safe mutations, field coverage | Done: host pools and pool membership (PR #13, PR #14), Beskar7Machine pages (PR #15), Beskar7MachineTemplate pages with create and clone to edit (PR #16). Pool reconciliation smoke-checked in the lab on 2026-12-11 (finalizer and `ClaimsValid` on an empty pool); claims through a pool were lab-validated in M8e |
| M5 | Cluster API inventory, topology, provisioning lifecycle views, guided provisioning | Done: M5a cluster inventory and topology, read-only (PR #17); M5b provisioning steps per machine and host (PR #18); M5c guided single-node provisioning from Beskar7's proven Kairos example, with dry run and undo (ADR-0013, PR #19); M5d guided provisioning VM-lab-validated on a disposable host, to a Ready node (validation scenario D; undo on a real cluster, multi-node and physical hardware not covered) |
| M6 | Schema-derived forms, YAML workspace, multi-document import, diff, component configuration, Helm values export | Done: M6a YAML workspace (ADR-0014, PR #23); M6b schema-derived Form tab for hosts and pools (ADR-0015, PR #24); M6c component configuration and Helm values export (ADR-0016). All lab-checked; the limits are in validation scenario E |
| M7 | Events and diagnostics, component health, metrics, dangerous-operation workflows, audit | Done: M7a Diagnostics page (problems across hosts, machines and clusters with advice; live events; PR #26); M7b component health (ADR-0017, PR #27), an idle timeout that open tabs do not defeat (R-10, PR #28), metrics from an existing Prometheus (ADR-0018, PR #29); M7c host operations (delete, retry or skip cleaning, pause, force release; ADR-0019, PR #30) and cluster operations (scale, delete a Machine, pause; ADR-0020, PR #31). M7d audit (every change and session leaves a record, matched to the API server's audit log; R-04, ADR-0021, PR #32). Diagnostic export from the Diagnostics page and from the page of a host or a machine (ADR-0026). Controller logs (ADR-0027): reading them is built; following them live and the links from a host or a machine come next, and the limits are to be compared with real logs in the lab before a release |
| M8 | Hardening and lab qualification, in five parts | Done (PR #34 to PR #38) |
| M8a | Browser suite in three engines, accessibility, visual review | Done |
| M8b | Adversarial tests and closing the threat model | Done |
| M8c | [Performance](performance.md) with 1,000 hosts, limits in total, watch streams of hidden tabs | Done |
| M8d | Helm upgrade and rollback, disconnected install | Done |
| M8e | [Host lifecycle](validation.md#lifecycle-run-m8e) in the lab through the console | Done |
| M9 | Release candidate readiness review (no tag or release), in two parts | Done |
| M9a | Final architecture, security and code reviews, and the fixes they led to | Done (PR #39) |
| M9b | Documentation, compatibility and coverage, build evidence, screenshots, readiness assessment | Done (PR #40) |
| M10 | Move the frontend to Angular 22 (Angular 20 left support on 2026-11-28; maintainer decision of 2026-12-13) | Done (PR #41) |
| M12 | User management: local accounts and access to Forge's profiles from the console, as the signed-in user (ADR-0024) | Done (PR #55); released in 0.1.0-rc.3 (PR #56) and [lab-checked](validation.md#scenario-status) (scenario K) |
| M11 | Releases: changelog and versioning (ADR-0022), API cleanup before the first release, a release workflow that publishes images and the chart to GHCR, with manifests, a kustomize base and a bundle without internet access (ADR-0023) | Done (PR #47 to PR #53); 0.1.0-rc.1 tagged without artifacts, 0.1.0-rc.2 published and installed in the lab |
| M13 | Beskar7 v0.16: safety and compatibility, inspection of an unclaimed host, `Generic` image layout in the template form, lab check | Done (PRs #60, #61 and #62; ADR-0025 for the inspection); [lab-checked](validation.md#scenario-status) (scenario L) |
| M14 | Before 0.1.0: security review of everything since 0.1.0-rc.1 and its fixes, refreshed readiness assessment and screenshots | Done (PRs #64, #65 and #66); released in 0.1.0-rc.5 (PR #67), and 0.1.0 is made from the same code |
| M15 | Beskar7 v0.17: safety and compatibility, then the inspection policy, boot holds and PCI devices in the console, then a lab check | Done: safety and compatibility (PR #75), automatic inspection and boot holds (PR #76), PCI devices (PR #77), the comparison with the final v0.17.0 (PR #78); [lab-checked](validation.md#scenario-status) (scenario M, PR #79); released in 0.2.0 |

## Discovery baseline

- Beskar7 target: v0.17, built against release v0.17.0 (`29a6641`, 2026-12-27) and checked in the lab with it; before that v0.16, checked with v0.16.1. Milestones up to M7 were built against `c3156a8` and v0.14.0. Beskar7 sources are read-only for this project.
- Lab management cluster runs Beskar7 v0.17.0 as of 2026-12-27 (v0.16.1 from 2026-12-22, v0.16.0 from 2026-12-19, v0.15.1 from 2026-12-12, v0.14.0 before that). Since 2026-12-11 the controller runs with `--enable-host-pools` and the upstream `config/host-pools` ClusterRole (installed by clusterctl, changed in place); before that no controller acted on pools.
- Design system: `beskar7/design` `b7af127`.

## Upstream dependencies (outside Forge)

| Need | Upstream state | Forge behaviour |
|---|---|---|
| Interactive console (SOL, Redfish, KVM) | Not implemented | Reported unavailable (ADR-0008) |
| Operator power actions | Proposed (beskar7#388) | Reported unavailable |
| Maintenance mode | Pause does not prevent claims | Not presented as maintenance |
| Secure erase | Only `cleaning.mode: Metadata` | Wipe workflow labelled as metadata wipe |
| Accelerator inventory | From Beskar7 v0.17 the inspector reports PCI devices by ID and class, without names, memory or health | Listed on the Hardware tab; not reported by older versions |
| Published `@beskar7/design` package | Unpublished | Vendored at a pinned commit (ADR-0007) |

## Open questions for the maintainer

- Product name "Beskar7 Forge" does not appear in the design system naming guidelines; confirm with the design maintainers.
