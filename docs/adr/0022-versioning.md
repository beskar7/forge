# 0022: Versioning of Forge releases and of the forge API

- Status: Accepted
- Date: 2026-12-13

## Context

When this was decided, Forge had had no release yet: the chart said 0.1.0, and no version had been tagged. Before the first release, three questions need a written answer:

- What a version number promises to someone who installs Forge.
- What the Connect API (`forge.v1alpha1`, ADR-0003) promises to its clients.
- Where the changes between versions are written down.

The API's only client is the Forge frontend, which ships in the same release as the gateway. During an upgrade, however, the old and the new pods answer at the same time for a second or two, and a tab opened before the upgrade keeps running the old frontend until it reloads ([install guide](../operations/install.md#upgrading)). So a gateway does meet a frontend of the previous release. CI already refuses wire-incompatible changes to the contract: `buf breaking` with the `FILE` rules runs against `main` on every pull request (job `proto`).

Beskar7's own API (`infrastructure.cluster.x-k8s.io/v1beta2`) is not Forge's to version; which Beskar7 releases Forge supports is in [compatibility.md](../compatibility.md).

## Decision

### Releases

- A Forge release has one version, following [Semantic Versioning 2.0](https://semver.org/). The gateway image, the frontend image, and the chart's `version` and `appVersion` all carry it.
- Before 1.0.0, a minor release (0.x.0) may change behaviour, chart values or the API, within the API rules below. A patch release (0.x.y) only fixes defects. It changes no chart value and no API, and needs nothing from the operator beyond the upgrade.
- From 1.0.0, a change that needs action from an operator or breaks a supported API client needs a new major version. While the API is alpha, the only supported client is the Forge frontend of the same release, so an alpha package version may still be replaced in a minor release.
- A change to the chart's values that needs action on upgrade, such as a renamed or removed value or a changed default, is listed in the changelog under "Changed", with what to do.
- Only the maintainer tags releases (tag `vX.Y.Z`). The release workflow then publishes them ([ADR-0023](0023-release-distribution.md)).
- A release candidate has a pre-release version, `X.Y.Z-rc.N` (tag `vX.Y.Z-rc.N`), and gets its own changelog section. Release candidates count as releases for every rule here, so the first release candidate is the first release.

### The forge API

- **Wire compatibility.** Within a package version, the contract changes only in ways that keep the wire format and generated code compatible: new messages, fields, RPCs, services or enum values. CI enforces this with `buf breaking` (`FILE` rules), and being alpha is no exception; the one exception made before the first release is described below. Old and new releases answer side by side during every upgrade.
- **Behaviour.** Changes that `buf` cannot see, such as validation, error codes or what a field means, are allowed only if the frontend of the previous minor release keeps working against the new gateway. Otherwise they count as breaking.
- **Breaking changes.** A breaking change goes into a new package version (`forge.v1alpha2`, `forge.v1beta1` and so on). The gateway serves the old and the new version for at least one minor release, and the frontend of that release moves to the new one. The old version is removed in a later minor release. The changelog records both steps.
- **Removing a replaced version.** This is the one change the breaking check must let through from the first release on. In `buf`, only switching off the `FILE_NO_DELETE` rule allows a file to be deleted (`ignore` does not cover deleted files). So the pull request that removes the old package adds `except: [FILE_NO_DELETE]` to the `breaking` section of `buf.yaml`, and the next pull request, before any other change to `proto/`, takes it out again. Every other breaking rule stays on. Reviewers check that the removal is the only change the exception lets through, and it is listed under "Removed" in the changelog.
- **One exception, before the first release (2026-12-13).** `ResourceService.ForceRelease` and `DeleteRequest.allow_claimed` were removed from `forge.v1alpha1` itself, rather than kept until a new package version. No release had shipped them, so no supported client used them; the console had moved to `HostOperationsService`. The removal excepted `FIELD_NO_DELETE`, `MESSAGE_NO_DELETE` and `RPC_NO_DELETE` in `buf.yaml` for that one pull request ([#49](https://github.com/beskar7/forge/pull/49)), and the next pull request ([#50](https://github.com/beskar7/forge/pull/50)) restored the full check. The field's number and name are reserved. From the first release on, the rules above apply without exception.
- **Deprecation.** A deprecated RPC or field is marked `deprecated = true` in the proto file and listed under "Deprecated" in the changelog.
- **Stability levels.**
  - Alpha, the current level: a new package version may come in any minor release, and clients other than the Forge frontend are not supported.
  - Beta: deprecated parts stay for at least two minor releases. The first beta package leaves out whatever alpha has deprecated by then.
  - v1: breaking changes only in a new major release of Forge.

### Changelog

- [CHANGELOG.md](../../CHANGELOG.md) follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/).
- Every pull request that changes what users, operators or API clients see adds an entry under "Unreleased", in one of the sections Added, Changed, Deprecated, Removed, Fixed and Security.
- Pull requests that change only tests, CI or internal documentation need no entry.
- At a release, the maintainer turns "Unreleased" into the version and date.

## Consequences

- Upgrades never pair a gateway with a frontend it cannot talk to, for as long as no package version is removed in the same release as it is replaced.
- Even in alpha, a breaking API cleanup costs a new package version and a release of overlap. Deciding the shape of `ResourceService` before the first release is cheaper than after it.
- The changelog becomes part of every user-visible change, and reviews check it.
