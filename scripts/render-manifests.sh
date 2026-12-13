#!/usr/bin/env bash
# Renders the chart with deploy/values.yaml into deploy/base/forge.yaml: plain
# manifests for kubectl apply, and the base of the kustomize layout in deploy/.
# Run it after every change to the chart; CI fails when forge.yaml is stale.
set -euo pipefail
cd "$(dirname "$0")/.."
HELM_IMAGE=alpine/helm:3.17.2@sha256:b80eb190fca14707e94a5090235a3f1bf2f206f26761f2890d16a1e570386236
# Always the pinned Helm: versions differ in whitespace (Helm 4 adds blank
# lines), and CI compares the output byte for byte.
helm() { docker run --rm -v "$PWD:/apps" -w /apps "$HELM_IMAGE" "$@"; }
ns=forge
out=deploy/base/forge.yaml
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
{
  cat <<EOF
# Beskar7 Forge $(sed -n 's/^appVersion: "\(.*\)"$/\1/p' charts/forge/Chart.yaml), rendered from charts/forge with deploy/values.yaml by
# scripts/render-manifests.sh. Do not edit: change the chart or the values and
# render again. The objects use the namespace "$ns", and Roles in the Beskar7
# namespace capb7-system; to use other namespaces, install the chart instead.
---
apiVersion: v1
kind: Namespace
metadata:
  name: $ns
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: latest
EOF
  helm template forge charts/forge -n "$ns" -f deploy/values.yaml
} > "$tmp"
mv "$tmp" "$out"
trap - EXIT
echo "rendered $out"
