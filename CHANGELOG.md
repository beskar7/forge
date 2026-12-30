# Changelog

All notable changes to Forge are recorded here. The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning 2.0](https://semver.org/). [ADR-0022](docs/adr/0022-versioning.md) says what a version promises, for releases and for the `forge.v1alpha1` API, and when a pull request adds an entry here.

## [Unreleased]

### Added

- Diagnostic export: Diagnostics can put versions, problems, objects, conditions, events and controller health in one JSON file for somebody who helps. The browser makes it from what the user may read, shows it in full first, and sends it nowhere. Only fields on a list get into it, known secrets are removed, and names, addresses and serial numbers are replaced by placeholders unless the user turns that off. Messages can still hold something Forge does not recognise: read the file before you share it. The same is on the page of a host and of a Beskar7 machine, with only that object and what belongs to it ([ADR-0026](docs/adr/0026-diagnostic-export.md)).

- Controller logs: Diagnostics shows the newest lines that a Beskar7 or Cluster API controller logged, up to 2,000, also those from before the last restart, with a text filter. It needs the new profile `logs`, which is off by default and set in the chart's values (`rbacProfiles.bindings.logs`), or the same right from elsewhere in Kubernetes. Give it to operators of the management cluster only: the logs name objects of all namespaces, and although Forge removes the forms of secrets it knows, a log can hold others. Each opened log leaves an audit record ([ADR-0027](docs/adr/0027-controller-logs.md)).

### Security

- Credentials (user names and passwords in URLs, bearer tokens, basic authorization) are now removed from more messages: the failure message and conditions that Cluster API objects keep for another API version, the reason a host's inspection report gives for having no PCI devices, and the reasons of a failed install or wipe in a host's annotations. They were shown as the controllers and the inspector wrote them. So were those in URLs whose slashes a JSON encoder had written as `\/`, and the rest of an authorization value after such a slash.

## [0.2.0] - 2026-12-28

Support for Beskar7 v0.17, compared with the final v0.17.0 and [checked in the lab](docs/validation.md#scenario-status) against it. Beskar7 v0.14 to v0.16 stay supported.

Upgrading from 0.1.1 needs nothing beyond the upgrade: the chart's values, its templates and the permissions it grants are the same. Forge does not upgrade Beskar7. Before you move Beskar7 to v0.17, read the notes in [compatibility](docs/compatibility.md#beskar7).

### Added

- Warnings before an edit that makes Beskar7 v0.17 boot a server: the inspection policy `OnRegistration` on a free host, and the removal of the last pre-boot hook while a wipe, an inspection or the first boot waits for it.
- The host page says when a wipe or an inspection before a claim waits for a pre-boot hook, and when that inspection waits for a free slot. The machine page says when the inspection of a claimed host waits for a hook. Both show the first boot that Beskar7 v0.17 starts as a step of its own. Diagnostics reports boots that are held or do not happen.
- Automatic inspection, with Beskar7 v0.17: an operation on the host page turns it on or off (the policy `OnRegistration`), and the registration form can set it for a new host. Forge says what that does to the host as it is now, and asks for its name when a server that may be on is restarted.
- The host page lists who holds back the boots of a host, and whether Beskar7 waits for them now. For a claimed host that has not been inspected yet, its machine page says that.
- The configuration page has Beskar7 v0.17's limit on how many hosts are inspected at once.
- PCI devices, such as GPUs, with Beskar7 v0.17 and inspector v0.9.0: the form for a machine template asks for them by vendor, device and class, machines and templates show what they require, and the Hardware tab of a host lists the devices in its inspection report, or says why there are none.
- The install disk can be a `/dev/disk/by-id` or `/dev/disk/by-path` link, in guided provisioning too, which refused them before. Such a link does not move to another disk between boots. It needs inspector v0.9.0. Links of a partition or in another directory are refused. A by-id link names one drive, so in a machine template it fits only one host.
- Diagnostics explains a first boot that waits because the BMC did not answer when Beskar7 cleared the network boot, or refused the credentials, and names a kernel command line that is too long as a cause of an inspection timeout.

### Changed

- Guided provisioning no longer offers a host with the policy `OnRegistration` before an inspection has reported, because no machine can claim it. The pool page marks such hosts.
- Host and machine pages show addresses only when there are some. Beskar7 v0.17 no longer reads them from the BMC, whose values were mostly placeholders.

### Fixed

- A clone of a machine template keeps hardware requirements that the form does not know. The PCI devices of Beskar7 v0.17 were dropped without a word, and machines from the clone could have taken hosts without that hardware.

## [0.1.1] - 2026-12-26

Fixes sign-in while an upgrade or rollback replaces the gateway. The chart's values and the API are those of 0.1.0, and nothing is needed beyond the upgrade.

### Added

- A [settings reference](docs/operations/settings.md) with every chart value, gateway flag and environment variable ([#72](https://github.com/beskar7/forge/pull/72)).

### Fixed

- While an upgrade or rollback replaces the gateway, people who sign in are no longer signed out again at once, over and over, until the old gateway stops. The frontend kept connections to the gateway open, and could send sign-in and data requests to different gateways. The upgrade from 0.1.0, or a rollback to it, can still show this for a few seconds ([#73](https://github.com/beskar7/forge/pull/73)).

## [0.1.0] - 2026-12-22

The first final release of Forge, a web console for [Beskar7](https://github.com/beskar7/beskar7). It has the same code as 0.1.0-rc.5, so nothing changes for installs of that release candidate. The sections of the release candidates in the [changelog](CHANGELOG.md) list everything in it, with the pull requests.

### Added

- Hosts: inventory, registration with write-only BMC credentials, credential rotation, inspection before a claim (with Beskar7 v0.16), host pools, and the release, metadata wipe and deletion of hosts with checks before each step.
- Machines and clusters: machines, machine templates, cluster topology, provisioning progress, and guided provisioning of a single Kairos k3s node.
- Editing: hosts and host pools in a form made from their schema or as YAML, and a workspace for several YAML documents, each with a server dry run and a diff before a change is applied.
- Operations: diagnostics with live events, component health, metrics from an existing Prometheus, and Beskar7's configuration with an export of Helm values.
- Access: sign-in through OIDC or local accounts, resources read and changed as the signed-in user under Kubernetes RBAC, a page for accounts and access, and an audit stream.
- Installation: images and a Helm chart on GHCR with build provenance attestations, plain manifests, a kustomize base, and a bundle for installs without internet access.

Forge supports Beskar7 v0.16, v0.15 and v0.14 ([compatibility](docs/compatibility.md)). Read the [known limitations](docs/release-readiness.md#known-limitations) before installing Forge: among others, it runs as one gateway replica, and it has been tried on virtual machines with emulated BMCs, not on physical servers. The `forge.v1alpha1` API is alpha, for Forge's own console only ([ADR-0022](docs/adr/0022-versioning.md)).

## [0.1.0-rc.5] - 2026-12-21

The fifth release candidate of 0.1.0: the fixes of the security review before 0.1.0.

### Fixed

- Saving an account form no longer undoes a change that another administrator made while the form was open, if the list had been read again in between ([#65](https://github.com/beskar7/forge/pull/65)).
- A grant is made only as it was reviewed. Before, a field edited while the check was running could change it after the preview ([#65](https://github.com/beskar7/forge/pull/65)).
- The Users page names its password buttons as they read, and no longer scrolls sideways on narrow screens ([#65](https://github.com/beskar7/forge/pull/65)).
- Revoking a grant also removes its bindings in namespaces that are no longer in `gateway.componentNamespaces`, and goes on when one of them cannot be deleted ([#65](https://github.com/beskar7/forge/pull/65)).
- The minimum password length counts characters, not bytes ([#65](https://github.com/beskar7/forge/pull/65)).

### Changed

- Account changes made on the Users page apply to sign-in and open sessions at once, not only after Kubernetes has updated the mounted file ([#65](https://github.com/beskar7/forge/pull/65)).
- The Access tab also lists ServiceAccounts, and bindings of Forge's roles in scopes Forge does not grant them in ([#65](https://github.com/beskar7/forge/pull/65)).

### Security

- Inspect now suggests only inspectors from machine templates in the host's own namespace ([#65](https://github.com/beskar7/forge/pull/65)).
- Resuming a paused host asks for its name when Beskar7 then wipes it, or boots a server that may be on ([#65](https://github.com/beskar7/forge/pull/65)).
- Account changes are refused when the caller's own account was disabled, removed, regrouped or given another password in the meantime. Before, an admin who had just been disabled could enable the account again from an open session. Granting and revoking access is refused in the same way for callers who may read the account Secret ([#65](https://github.com/beskar7/forge/pull/65)).
- Audit records of account changes name the groups added and removed and whether the account is disabled; those of a revoke name the profile, the subject and the namespace ([#65](https://github.com/beskar7/forge/pull/65)).
- Errors about the account file no longer repeat its text, such as a password hash in the wrong place, also in the gateway's log. They name at most a valid username ([#65](https://github.com/beskar7/forge/pull/65)).
- Credentials in a URL are hidden in a host's inspection message too ([#65](https://github.com/beskar7/forge/pull/65)).
- The release workflow scans the images it is about to publish, and reuses or attests only artifacts that it made itself for the same tag and commit. The install guide checks attestations by workflow and tag, not only by repository ([#64](https://github.com/beskar7/forge/pull/64)).
- The install guide asks for a redirect to HTTPS and `Strict-Transport-Security` at the ingress ([#64](https://github.com/beskar7/forge/pull/64)).

## [0.1.0-rc.4] - 2026-12-20

The fourth release candidate of 0.1.0: support for Beskar7 v0.16.

### Added

- Inspect now on the host page: inspects a free host before any machine claims it, with Beskar7 v0.16 or later ([ADR-0025](docs/adr/0025-inspect-before-a-claim.md), [#61](https://github.com/beskar7/forge/pull/61)).
- The template form can set the `Generic` image layout of Beskar7 v0.16, for cloud images other than Kairos, and lists what it needs. Template and machine pages show the layout ([#62](https://github.com/beskar7/forge/pull/62)).
- Support for Beskar7 v0.16: advice for its new failure reasons, the onboarding timeout on the configuration page, and a warning before an edit of `spec.inspection` makes Beskar7 boot a server ([#60](https://github.com/beskar7/forge/pull/60)).

### Fixed

- Cloning a machine template keeps spec fields the form does not know, and names them. Before, a clone of a Beskar7 v0.16 template with `targetImageLayout: Generic` silently became `Kairos`, so its machines would have been installed the wrong way ([#60](https://github.com/beskar7/forge/pull/60)).
- Diagnostics no longer suggests checking the password when Beskar7 refused the BMC's certificate, and says to rotate the credentials when the BMC answers 401 ([#58](https://github.com/beskar7/forge/pull/58)).

## [0.1.0-rc.3] - 2026-12-14

The third release candidate of 0.1.0: user management in the console.

### Added

- A Users page under Administration manages local accounts and who has which Forge profile, as the signed-in user, with new chart profiles `access` and `accounts` ([ADR-0024](docs/adr/0024-user-management.md), [#55](https://github.com/beskar7/forge/pull/55)). `rbacProfiles.bindings` also takes `provisioner`.

## [0.1.0-rc.2] - 2026-12-13

The second release candidate of 0.1.0, and the first published: images and the chart on GHCR, with manifests, a kustomize base and a bundle for installs without internet access.

### Added

- Releases publish the images to `ghcr.io/beskar7/forge-gateway` and `ghcr.io/beskar7/forge-frontend`, and the chart to `oci://ghcr.io/beskar7/charts/forge`, with build provenance attestations. The release page has the chart package, plain manifests and a bundle for installs without internet access. `deploy/base` is a kustomize base, with an example overlay ([ADR-0023](docs/adr/0023-release-distribution.md), [#52](https://github.com/beskar7/forge/pull/52)).

### Changed

- The chart's `global.imageRegistry` defaults to `ghcr.io/beskar7` ([#52](https://github.com/beskar7/forge/pull/52)). Installs with their own registry in `global.imageRegistry` are not affected. If you put the full image path into `gateway.image.repository` and `frontend.image.repository`, or use images without a registry, set `global.imageRegistry: ""` before upgrading. Namespaced objects of the chart now carry the release namespace.

## [0.1.0-rc.1] - 2026-12-13

The first release candidate of 0.1.0.

### Added

- Gateway with the Connect API `forge.v1alpha1`: a generic, allowlisted resource service, system information and capabilities. Every request to the API server runs as the signed-in user, through impersonation ([#1](https://github.com/beskar7/forge/pull/1)).
- Sign-in through OIDC, with sessions held in the gateway ([#1](https://github.com/beskar7/forge/pull/1)). The identity provider's CA can be given (`--oidc-ca-file`, chart value `caBundle`), and so can its token endpoint's authentication method (`--oidc-token-auth-method`) ([#5](https://github.com/beskar7/forge/pull/5)). Local Forge accounts for installs without an identity provider ([#6](https://github.com/beskar7/forge/pull/6)).
- Console shell, overview and physical host pages ([#2](https://github.com/beskar7/forge/pull/2)).
- Container images: a distroless gateway, and an unprivileged nginx frontend with a new CSP nonce on every response. A Helm chart that fails closed, with minimal gateway RBAC, NetworkPolicies and optional RBAC profiles ([#3](https://github.com/beskar7/forge/pull/3)).
- YAML view and edit, with a server dry run and a diff before every change ([#7](https://github.com/beskar7/forge/pull/7)).
- Host registration with write-only BMC credentials ([#8](https://github.com/beskar7/forge/pull/8)), and credential rotation from the host page ([#10](https://github.com/beskar7/forge/pull/10)).
- Host pools: pages, controller flag detection, and pool membership on the host page ([#13](https://github.com/beskar7/forge/pull/13), [#14](https://github.com/beskar7/forge/pull/14)).
- Beskar7Machine pages, with a release that knows about Cluster API ([#15](https://github.com/beskar7/forge/pull/15)). Beskar7MachineTemplate pages, with create and clone to edit ([#16](https://github.com/beskar7/forge/pull/16)).
- Cluster inventory and topology ([#17](https://github.com/beskar7/forge/pull/17)), and provisioning steps on the machine and host pages ([#18](https://github.com/beskar7/forge/pull/18)).
- Guided provisioning of a single Kairos k3s node ([#19](https://github.com/beskar7/forge/pull/19)). It can use a host whose earlier pin no machine selects any more, and replaces that pin ([#22](https://github.com/beskar7/forge/pull/22)).
- YAML workspace for reviewing and applying several documents at once ([#23](https://github.com/beskar7/forge/pull/23)).
- Form tab derived from each kind's schema, for hosts and pools ([#24](https://github.com/beskar7/forge/pull/24)).
- Beskar7 configuration page, with an export of Helm values ([#25](https://github.com/beskar7/forge/pull/25)).
- Diagnostics page with problems and live events ([#26](https://github.com/beskar7/forge/pull/26)), component health and a notice when no Beskar7 controller runs ([#27](https://github.com/beskar7/forge/pull/27)), and metrics from an existing Prometheus ([#29](https://github.com/beskar7/forge/pull/29)).
- Host operations, with checks before deleting a claimed host ([#30](https://github.com/beskar7/forge/pull/30)). Cluster operations: scale, delete a Machine, pause ([#31](https://github.com/beskar7/forge/pull/31)).
- An audit stream with one record per change and per session ([#32](https://github.com/beskar7/forge/pull/32)).
- Support for Beskar7 v0.15 as the target release ([#33](https://github.com/beskar7/forge/pull/33)).
- Limits on what one request or user can cost the gateway ([#35](https://github.com/beskar7/forge/pull/35)), and support for large inventories within the chart's memory limit ([#36](https://github.com/beskar7/forge/pull/36)).
- Install, upgrade and rollback without internet access, tested end to end ([#37](https://github.com/beskar7/forge/pull/37)).
- `HostOperationsService` in the API, with `DeleteClaimedHost` and `ForceReleaseHost`. They are recorded in the audit stream as `delete-claimed-host` and `force-release-host`. The console uses them for deleting a claimed host and for force release ([ADR-0019](docs/adr/0019-host-operations.md), [#48](https://github.com/beskar7/forge/pull/48), [#49](https://github.com/beskar7/forge/pull/49)).

### Changed

- The frontend runs on Angular 22, because Angular 20 left long-term support on 2026-11-28 ([#41](https://github.com/beskar7/forge/pull/41)).
- Forge is licensed Apache-2.0 ([ADR-0010](docs/adr/0010-license.md), [#43](https://github.com/beskar7/forge/pull/43)).

### Fixed

- Deep links work on first load, and the BMC TLS state is shown accurately ([#9](https://github.com/beskar7/forge/pull/9)).
- Gateway and frontend pods drain before they stop during rollouts ([#11](https://github.com/beskar7/forge/pull/11)).
- An unattended session ends although its tab stays open ([#28](https://github.com/beskar7/forge/pull/28)).
- The token exchange with the identity provider no longer sends codes and secrets twice ([#5](https://github.com/beskar7/forge/pull/5)).
- Found in the host lifecycle run in the lab ([#38](https://github.com/beskar7/forge/pull/38)):
  - Every edit of a host that makes Beskar7 wipe it now warns first: in "Add to pool", the Form tab, the YAML tab and the workspace.
  - Free pool members that were not wiped are marked.
  - Pool members can be read with rights in the pool's only host namespace.
  - Force release says when it does not know the host's cleaning setting.
  - After a failed install, the advice no longer leads back to the old template.
- Found in the final reviews ([#39](https://github.com/beskar7/forge/pull/39)):
  - Guided provisioning undoes a create whose answer was lost.
  - Quick actions send no status and refuse numbers the browser may have rounded.
  - A live list drops its objects when it stops on an error it cannot retry, such as losing access.
  - The navigation leaves out pages of kinds the cluster does not serve.

### Security

- The gateway refuses empty identity prefixes and plain-HTTP OIDC issuers ([#39](https://github.com/beskar7/forge/pull/39)).
- CI checks the licenses of the Go modules in the gateway ([#44](https://github.com/beskar7/forge/pull/44)). It already checked dependency licenses with Trivy, and scanned for vulnerabilities and secrets.

[Unreleased]: https://github.com/beskar7/forge/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/beskar7/forge/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/beskar7/forge/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/beskar7/forge/compare/v0.1.0-rc.5...v0.1.0
[0.1.0-rc.5]: https://github.com/beskar7/forge/compare/v0.1.0-rc.4...v0.1.0-rc.5
[0.1.0-rc.4]: https://github.com/beskar7/forge/compare/v0.1.0-rc.3...v0.1.0-rc.4
[0.1.0-rc.3]: https://github.com/beskar7/forge/compare/v0.1.0-rc.2...v0.1.0-rc.3
[0.1.0-rc.2]: https://github.com/beskar7/forge/compare/v0.1.0-rc.1...v0.1.0-rc.2
[0.1.0-rc.1]: https://github.com/beskar7/forge/releases/tag/v0.1.0-rc.1
