# Changelog

All notable changes to Forge are recorded here. The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning 2.0](https://semver.org/). [ADR-0022](docs/adr/0022-versioning.md) says what a version promises, for releases and for the `forge.v1alpha1` API, and when a pull request adds an entry here.

## [Unreleased]

No version has been released yet. Everything below is on `main` and will make up the first release.

### Added

- Gateway with the Connect API `forge.v1alpha1`: a generic, allowlisted resource service, system information and capabilities. Every request to the API server runs as the signed-in user, through impersonation ([#1](https://github.com/beskar7/forge/pull/1)).
- Sign-in through OIDC, with sessions held in the gateway ([#1](https://github.com/beskar7/forge/pull/1), [#5](https://github.com/beskar7/forge/pull/5)). Local Forge accounts for installs without an identity provider ([#6](https://github.com/beskar7/forge/pull/6)).
- Console shell, overview and physical host pages ([#2](https://github.com/beskar7/forge/pull/2)).
- Container images, the Helm chart and its RBAC profiles ([#3](https://github.com/beskar7/forge/pull/3)).
- YAML view and edit, with a server dry run and a diff before every change ([#7](https://github.com/beskar7/forge/pull/7)).
- Host registration with write-only BMC credentials ([#8](https://github.com/beskar7/forge/pull/8)), and credential rotation from the host page ([#10](https://github.com/beskar7/forge/pull/10)).
- Host pools: pages, controller flag detection, and pool membership on the host page ([#13](https://github.com/beskar7/forge/pull/13), [#14](https://github.com/beskar7/forge/pull/14)).
- Beskar7Machine pages, with a release that knows about Cluster API ([#15](https://github.com/beskar7/forge/pull/15)). Beskar7MachineTemplate pages, with create and clone to edit ([#16](https://github.com/beskar7/forge/pull/16)).
- Cluster inventory and topology ([#17](https://github.com/beskar7/forge/pull/17)), and provisioning steps on the machine and host pages ([#18](https://github.com/beskar7/forge/pull/18)).
- Guided provisioning of a single Kairos k3s node ([#19](https://github.com/beskar7/forge/pull/19)). It replaces a provisioning pin that no machine selects any more ([#22](https://github.com/beskar7/forge/pull/22)).
- YAML workspace for reviewing and applying several documents at once ([#23](https://github.com/beskar7/forge/pull/23)).
- Form tab derived from each kind's schema, for hosts and pools ([#24](https://github.com/beskar7/forge/pull/24)).
- Beskar7 configuration page, with an export of Helm values ([#25](https://github.com/beskar7/forge/pull/25)).
- Diagnostics page with problems and live events ([#26](https://github.com/beskar7/forge/pull/26)), component health and a notice when no Beskar7 controller runs ([#27](https://github.com/beskar7/forge/pull/27)), and metrics from an existing Prometheus ([#29](https://github.com/beskar7/forge/pull/29)).
- Host operations, with checks before deleting a claimed host ([#30](https://github.com/beskar7/forge/pull/30)). Cluster operations: scale, delete a Machine, pause ([#31](https://github.com/beskar7/forge/pull/31)).
- An audit stream with one record per change and per session ([#32](https://github.com/beskar7/forge/pull/32)).
- Support for Beskar7 v0.15 as the target release ([#33](https://github.com/beskar7/forge/pull/33)).
- Limits on what one request or user can cost the gateway ([#35](https://github.com/beskar7/forge/pull/35)), and support for large inventories within the chart's memory limit ([#36](https://github.com/beskar7/forge/pull/36)).
- Install, upgrade and rollback without internet access, tested end to end ([#37](https://github.com/beskar7/forge/pull/37)).

### Changed

- The frontend runs on Angular 22, because Angular 20 left long-term support on 2026-11-28 ([#41](https://github.com/beskar7/forge/pull/41)).
- Forge is licensed Apache-2.0 ([ADR-0010](docs/adr/0010-license.md), [#43](https://github.com/beskar7/forge/pull/43)).

### Fixed

- Deep links work on first load, and the BMC TLS state is shown accurately ([#9](https://github.com/beskar7/forge/pull/9)).
- Gateway and frontend pods drain before they stop during rollouts ([#11](https://github.com/beskar7/forge/pull/11)).
- An unattended session ends although its tab stays open ([#28](https://github.com/beskar7/forge/pull/28)).
- Five defects found by the host lifecycle run in the lab ([#38](https://github.com/beskar7/forge/pull/38)).
- Findings of the final architecture, security and code reviews ([#39](https://github.com/beskar7/forge/pull/39)).

### Security

- The gateway refuses empty identity prefixes and plain-HTTP OIDC issuers ([#39](https://github.com/beskar7/forge/pull/39)).
- CI checks the licenses of the Go modules in the gateway ([#44](https://github.com/beskar7/forge/pull/44)). It already checked dependency licenses with Trivy, and scanned for vulnerabilities and secrets.

[Unreleased]: https://github.com/beskar7/forge/commits/main
