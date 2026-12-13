# 0023: Release workflow and distribution

- Status: Accepted
- Date: 2026-12-13

## Context

The first release candidate, 0.1.0-rc.1, was only a tag: operators had to build both images from it, and the chart was installed from a checkout. The maintainer decided on 2026-12-13 that releases publish the images and the chart, built by GitHub Actions, and that Forge can be installed with Helm, kustomize or plain manifests, and without internet access.

[ADR-0022](0022-versioning.md) already fixes the version: one SemVer version for both images and the chart, tagged `vX.Y.Z` or `vX.Y.Z-rc.N` by the maintainer.

## Decision

- **Trigger.** The workflow `release` runs when a tag `vX.Y.Z` or `vX.Y.Z-rc.N` is pushed to `beskar7/forge`, and on nothing else. It first runs `scripts/release-check.sh`: the tag must equal the chart's `version` and `appVersion`, the changelog must have a section and a link for the version, and `deploy/base/forge.yaml` must have been rendered for it. It also checks that the tagged commit is on `main` and that the `ci` workflow passed on it. A tag that fails publishes nothing. Tag a commit whose CI run on `main` completed; a run cancelled by a later merge does not count.
- **Images.** The workflow builds `forge-gateway` and `forge-frontend` for `linux/amd64` from the tag, with the same Dockerfiles CI builds, and pushes them to `ghcr.io/beskar7/forge-gateway:<version>` and `ghcr.io/beskar7/forge-frontend:<version>`. The gateway reports the version and commit it was built from. The images carry the OCI labels `source`, `version` and `revision`; the source label links the packages to this repository.
- **Chart.** The chart's `global.imageRegistry` defaults to `ghcr.io/beskar7`, so a chart of one release installs that release's images. The workflow packages the chart and pushes it to `oci://ghcr.io/beskar7/charts/forge`.
- **Plain manifests and kustomize.** `deploy/base/forge.yaml` is the chart rendered with the placeholder values in `deploy/values.yaml`, plus the namespace `forge` with the `restricted` Pod Security level. It is committed, so `deploy/base` works as a remote kustomize base at a tag, and CI fails when it differs from what the chart renders (`scripts/check-chart.sh`). `deploy/overlays/example` shows how to set the registry, host and identity provider. Both use the namespace `forge`: the chart writes the release namespace into every namespaced object, and kustomize's `namespace:` would also move the Roles that belong in the Beskar7 namespace.
- **Without internet access.** `forge-airgap-<version>.tar.gz` holds both images as `docker save` archives, the chart package, the manifests, the kustomize layout, a README and `SHA256SUMS`.
- **Re-runs.** A version already on GHCR is never rebuilt: a re-run reuses the published images, so their tags and attestations stay valid. The same holds for the chart, which is pulled instead of packaged again (`helm package` writes timestamps). If a step fails after the push, the images and chart stay published without a release until the run is repeated.
- **Release files.** The GitHub release gets the chart package, the manifests, the bundle and a `SHA256SUMS` of them. Its notes are the changelog section of the version (`scripts/release-notes.sh`). A version with a pre-release part is marked as a pre-release and not as the latest release. A release created by hand before the workflow ran keeps its notes and gets the files.
- **Provenance.** Each image, the chart and each release file gets a build provenance attestation from `actions/attest`, stored with GitHub and, for images and the chart, pushed to the registry. `gh attestation verify` checks them.
- **Permissions.** Only the release job has write permissions: `contents` for the release, `packages` for GHCR, and `id-token`, `attestations` and `artifact-metadata` for the attestations. It uses the workflow's `GITHUB_TOKEN`, no stored secret. It may also read Actions runs, to check CI. Third-party actions are not used; `actions/checkout` and `actions/attest` are pinned by commit, and Helm 3.17.2 is installed from its release with a checked SHA-256, the version that also renders `deploy/base/forge.yaml`.
- **Who can publish.** Anyone who may push tags can start a release; the checks above limit it to commits on `main` that passed CI. A tag ruleset that allows only the maintainer to create `v*` tags would limit it further, and is a repository setting for the maintainer.
- **Visibility.** The packages are created by the workflow. Whether they are public is the maintainer's decision in the package settings; until they are, pulling them needs credentials.

## Consequences

- Installing a release needs no checkout and no build. The install guide describes Helm, plain manifests, kustomize and the bundle.
- Every chart change must be followed by `scripts/render-manifests.sh`, and a release preparation renders the manifests for the new version.
- Only `linux/amd64` images are published. Building for `arm64` needs cross-compilation in the Dockerfiles or emulation, and is left for later.
- The bundle's image archives are not byte-for-byte reproducible (`docker save` writes timestamps); the bundle is checked through `SHA256SUMS` and its attestation instead.
- The tag `v0.1.0-rc.1` predates the workflow and has no published artifacts. The next release candidate is the first one published.
