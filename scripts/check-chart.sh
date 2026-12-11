#!/usr/bin/env bash
# Lints and renders the Helm chart, and checks that unsafe or incomplete
# values are refused. Renders into build/chart for the misconfiguration scan.
set -euo pipefail
cd "$(dirname "$0")/.."
HELM_IMAGE=alpine/helm:3.17.2
helm() {
  if command -v helm >/dev/null 2>&1; then command helm "$@"; else
    docker run --rm -v "$PWD:/apps" -w /apps "$HELM_IMAGE" "$@"; fi
}
chart=charts/forge
ci=$chart/ci/test-values.yaml

helm lint "$chart" -f "$ci" --strict
mkdir -p build/chart
helm template forge "$chart" -n forge -f "$ci" > build/chart/forge.yaml

refuse() {
  local why=$1; shift
  if helm template forge "$chart" "$@" >/dev/null 2>&1; then
    echo "FAIL: chart rendered although $why" >&2
    exit 1
  fi
  echo "ok: refused when $why"
}
refuse "no values are given"
refuse "publicUrl is http" -f "$ci" --set publicUrl=http://forge.example.com
refuse "the OIDC issuer is missing" -f "$ci" --set gateway.oidc.issuerUrl=
refuse "the OIDC client ID is missing" -f "$ci" --set gateway.oidc.clientId=
refuse "the username prefix is system:" -f "$ci" --set gateway.oidc.usernamePrefix=system:
refuse "the ingress has no TLS secret" -f "$ci" --set ingress.tls.secretName=
refuse "an unknown RBAC profile is bound" -f "$ci" --set 'rbacProfiles.bindings.admin[0]=x'

# Invariants of the rendered manifests.
r=build/chart/forge.yaml
# (set -e does not apply to negated commands, so each check exits itself.)
must() { grep -q -- "$1" "$r" || { echo "FAIL: rendered chart lacks: $1" >&2; exit 1; }; }
mustnot() { if grep -qi -- "$1" "$r"; then echo "FAIL: rendered chart contains: $1" >&2; exit 1; fi; }
must 'readOnlyRootFilesystem: true'
must 'resources: \[users, groups\]'
mustnot 'privileged: true'
mustnot '^kind: Secret$'
mustnot 'cluster-admin'
mustnot 'hostNetwork: true'
refuse "the gateway has more than one replica" -f "$ci" --set gateway.replicas=2
refuse "the Beskar7 namespace is empty" -f "$ci" --set gateway.beskar7Namespace=
echo "chart checks passed"
