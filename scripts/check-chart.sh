#!/usr/bin/env bash
# Lints and renders the Helm chart, and checks that unsafe or incomplete
# values are refused. Renders into build/chart for the misconfiguration scan.
set -euo pipefail
cd "$(dirname "$0")/.."
HELM_IMAGE=alpine/helm:3.17.2@sha256:b80eb190fca14707e94a5090235a3f1bf2f206f26761f2890d16a1e570386236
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
refuse "the accounts profile is bound without local accounts" -f "$ci" --set 'rbacProfiles.bindings.accounts[0]=x'

# Invariants of the rendered manifests.
r=build/chart/forge.yaml
# (set -e does not apply to negated commands, so each check exits itself.)
must() { grep -q -- "$1" "$r" || { echo "FAIL: rendered chart lacks: $1" >&2; exit 1; }; }
mustnot() { if grep -qi -- "$1" "$r"; then echo "FAIL: rendered chart contains: $1" >&2; exit 1; fi; }
must 'readOnlyRootFilesystem: true'
must 'resources: \[users, groups\]'
must 'httpGet: {path: /healthz, port: health}'
must 'httpGet: {path: /readyz, port: health}'
# The probe port must be the one the gateway listens on.
grep -A1 'name: FORGE_HEALTH_LISTEN' "$r" | grep -q '":8081"' && grep -A1 -- '- name: health$' "$r" | grep -q 'containerPort: 8081' ||
  { echo "FAIL: the probes do not reach the health listener" >&2; exit 1; }
# Pages and scripts of two versions do not mix for longer than a moment.
must 'rollingUpdate: {maxSurge: 100%, maxUnavailable: 0}'
mustnot 'privileged: true'
mustnot '^kind: Secret$'
mustnot 'cluster-admin'
mustnot 'hostNetwork: true'
# The Users page (ADR-0024) grants only Forge's own roles, as the user.
must 'name: FORGE_RBAC_PROFILE_PREFIX'
binds=$(grep -c 'verbs: \[bind\]' "$r")
[ "$binds" = 2 ] && [ "$(grep -A1 'verbs: \[bind\]' "$r" | grep -c 'resourceNames:')" = "$binds" ] ||
  { echo "FAIL: the access profile may bind roles that are not Forge's" >&2; exit 1; }
# The logs profile (ADR-0027) is never bound for the whole cluster, never
# grantable, and exists only while a group is bound.
[ "$(grep -c 'resources: \[pods/log\]' "$r")" = 4 ] || { echo "FAIL: the logs profile is not a Role in each namespace" >&2; exit 1; }
if awk 'BEGIN { RS = "\n---\n" } /kind: Cluster/ && /-logs|pods\/log/ { bad = 1 } /verbs: \[bind\]/ && /-logs/ { bad = 1 } END { exit !bad }' "$r"; then
  echo "FAIL: the logs profile is cluster-wide or can be granted" >&2; exit 1
fi
if helm template forge "$chart" -f "$ci" --set rbacProfiles.bindings.logs=null | grep -q 'pods/log'; then
  echo "FAIL: the logs profile exists without a binding" >&2; exit 1
fi
refuse "the gateway has more than one replica" -f "$ci" --set gateway.replicas=2
refuse "the Beskar7 namespace is empty" -f "$ci" --set gateway.beskar7Namespace=
refuse "the Prometheus token would go over http" -f "$ci" --set gateway.prometheus.url=http://prometheus.example.com
helm template forge "$chart" -f "$ci" --set gateway.prometheus=null --set rbacProfiles.create=false >/dev/null || { echo "FAIL: chart needs gateway.prometheus" >&2; exit 1; }
refuse "an unknown auth mode is set" -f "$ci" --set gateway.auth.mode=dev
refuse "local mode has no account Secret" -f "$ci" --set gateway.auth.mode=local
refuse "the grace period cannot cover the drain and shutdown" -f "$ci" --set gateway.shutdownDelaySeconds=20 --set gateway.terminationGracePeriodSeconds=30
refuse "the shutdown delay is not whole seconds" -f "$ci" --set gateway.shutdownDelaySeconds=1.5

# Local accounts: no OIDC values needed; the account Secret is mounted as a
# directory so updates are picked up.
l=build/chart/forge-local.yaml
helm template forge "$chart" -n forge -f "$ci" --set gateway.auth.mode=local \
  --set gateway.oidc.issuerUrl= --set gateway.oidc.clientId= \
  --set gateway.localAccounts.existingSecret=forge-accounts > "$l"
grep -q 'value: "local"' "$l" || { echo "FAIL: local mode not set" >&2; exit 1; }
grep -q 'secretName: "forge-accounts"' "$l" || { echo "FAIL: account Secret not mounted" >&2; exit 1; }
grep -q 'fsGroup: 65532' "$l" || { echo "FAIL: account file not readable by the gateway" >&2; exit 1; }
grep -A1 'name: FORGE_LOCAL_ACCOUNTS_SECRET' "$l" | grep -q '"forge/forge-accounts"' || { echo "FAIL: the Users page does not know the account Secret" >&2; exit 1; }
if grep -q 'FORGE_OIDC_ISSUER_URL\|subPath' "$l"; then echo "FAIL: local render has OIDC issuer or subPath" >&2; exit 1; fi
echo "ok: local mode renders without OIDC values"

# Plain manifests and the kustomize base are rendered from the chart and
# committed; they must match it, and the example overlay must build.
./scripts/render-manifests.sh >/dev/null
git diff --exit-code -- deploy/base/forge.yaml ||
  { echo "FAIL: deploy/base/forge.yaml is stale: run scripts/render-manifests.sh" >&2; exit 1; }
grep -q 'image: ghcr.io/beskar7/forge-gateway:' deploy/base/forge.yaml || { echo "FAIL: manifests do not use the published images" >&2; exit 1; }
kubectl kustomize deploy/overlays/example > build/chart/kustomize-example.yaml
for want in 'image: registry.example.com/beskar7/forge-gateway:' 'host: forge.example.org'; do
  grep -q "$want" build/chart/kustomize-example.yaml || { echo "FAIL: the example overlay does not set: $want" >&2; exit 1; }
done
echo "ok: manifests are current and the kustomize overlay builds"
echo "chart checks passed"
