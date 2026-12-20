#!/usr/bin/env bash
# Prints the release notes for a version: its CHANGELOG.md section, with links
# into the repository made absolute at the tag, and how to install it.
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1:?usage: release-notes.sh X.Y.Z[-rc.N]}
tag=v$v
repo=https://github.com/beskar7/forge
blob=$repo/blob/$tag

section=$(awk -v h="## [$v]" 'index($0, h) == 1 {f = 1; next} f && /^## \[/ {exit} f && /^\[[^]]+\]: / {exit} f' CHANGELOG.md)
[[ -n ${section//[[:space:]]/} ]] || { echo "FAIL: CHANGELOG.md has no section for $v" >&2; exit 1; }
# Relative links (docs/..., LICENSE) point into the tagged tree.
printf "%s\n" "$section" | sed -e "/./,\$!d" | sed -E "s#\]\((\./)?([A-Za-z0-9_][^):]*)\)#](${blob}/\2)#g"

cat <<EOF

---

### Install

- Helm: \`helm install forge oci://ghcr.io/beskar7/charts/forge --version $v -n forge --create-namespace -f values.yaml\`
- Manifests: \`forge-$v.yaml\` below, or kustomize with \`${repo}//deploy/base?ref=$tag\` as a resource
- Without internet access: \`forge-airgap-$v.tar.gz\` below holds the images, the chart and the manifests

Images: \`ghcr.io/beskar7/forge-gateway:$v\` and \`ghcr.io/beskar7/forge-frontend:$v\` (linux/amd64). Every image, the chart and the files below carry a build provenance attestation; check one with \`gh attestation verify <file or oci://image> --repo beskar7/forge --signer-workflow beskar7/forge/.github/workflows/release.yml --source-ref refs/tags/$tag\`. See the [install guide](${blob}/docs/operations/install.md).
EOF
