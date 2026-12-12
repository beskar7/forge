#!/usr/bin/env bash
# OIDC end-to-end test: a disposable kind cluster with a dedicated Keycloak,
# a TLS edge (test CA), the Beskar7 CRDs and Forge installed from the Helm
# chart with locally built images. Drives real logins through Keycloak and
# checks sessions, impersonated RBAC, CSRF, watches, refresh, revocation and
# logout (gateway/test/e2e).
#
# Uses its own kubeconfig file and never reads or changes your kube contexts.
# Credentials are generated per run and deleted with the cluster.
#
# Usage: scripts/e2e-oidc.sh [--keep]   (--keep leaves the cluster running)
set -euo pipefail

cd "$(dirname "$0")/.."
root=$(pwd)
cluster=forge-e2e
keep=false
[[ "${1:-}" == "--keep" ]] && keep=true

for tool in kind kubectl helm docker openssl go python3; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
command -v flock >/dev/null || { echo "missing tool: flock" >&2; exit 1; }

mkdir -p "$root/build"
# One run at a time on this machine, across checkouts: runs share the kind
# cluster name and the e2e image tags.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/forge-e2e-oidc.lock"
flock -n 9 || { echo "another e2e-oidc run is in progress" >&2; exit 1; }

if kind get clusters 2>/dev/null | grep -qx "$cluster"; then
  echo "kind cluster $cluster already exists; delete it first (kind delete cluster --name $cluster)" >&2
  exit 1
fi

work="$root/build/e2e-oidc"
mkdir -p "$work"
chmod 700 "$work"
export KUBECONFIG="$work/kubeconfig"
created=false

cleanup() {
  if [[ "$keep" == true ]]; then
    echo "kept cluster $cluster; KUBECONFIG=$KUBECONFIG; credentials in $work"
    return
  fi
  if [[ "$created" == true ]]; then
    kind delete cluster --name "$cluster" --kubeconfig "$KUBECONFIG" >/dev/null 2>&1 || true
    docker image rm forge-gateway:e2e forge-frontend:e2e >/dev/null 2>&1 || true
  fi
  find "$work" -mindepth 1 -delete
}
trap cleanup EXIT

echo "==> test CA and edge certificate"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=forge-e2e test CA" \
  -keyout "$work/ca.key" -out "$work/ca.crt" -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=forge.forge.test" \
  -keyout "$work/tls.key" -out "$work/tls.csr" 2>/dev/null
printf 'subjectAltName=DNS:forge.forge.test,DNS:keycloak.forge.test\nextendedKeyUsage=serverAuth\n' >"$work/ext.cnf"
openssl x509 -req -in "$work/tls.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
  -days 1 -extfile "$work/ext.cnf" -out "$work/tls.crt" 2>/dev/null

echo "==> per-run credentials"
python3 - "$work" "$root/test/e2e/oidc/realm.json.tmpl" <<'PY'
import json, os, secrets, sys
work, tmpl = sys.argv[1], sys.argv[2]
creds = {"users": {u: secrets.token_urlsafe(18) for u in ("alice", "olivia", "eve", "uma")},
         "admin": {"username": "e2e-admin", "password": secrets.token_urlsafe(18)},
         "clientSecret": secrets.token_urlsafe(32)}
realm = open(tmpl).read().replace("__CLIENT_SECRET__", creds["clientSecret"])
for u, p in creds["users"].items():
    realm = realm.replace(f"__{u.upper()}_PASSWORD__", p)
json.loads(realm)
for name, content in (("credentials.json", json.dumps(creds)), ("realm.json", realm)):
    path = os.path.join(work, name)
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(content)
PY

echo "==> kind cluster $cluster"
kind create cluster --name "$cluster" --config test/e2e/oidc/kind.yaml --kubeconfig "$KUBECONFIG" --wait 120s >/dev/null
created=true

echo "==> images"
version=$(git describe --tags --always --dirty 2>/dev/null || echo dev)
docker build -q -t forge-gateway:e2e --build-arg VERSION="$version" gateway >/dev/null
docker build -q -t forge-frontend:e2e frontend >/dev/null
kind load docker-image --name "$cluster" forge-gateway:e2e forge-frontend:e2e >/dev/null

echo "==> DNS: *.forge.test -> edge"
kubectl -n kube-system get configmap coredns -o json | python3 -c '
import json, sys
cm = json.load(sys.stdin)
rules = "".join(f"    rewrite name {h}.forge.test edge.forge-e2e-edge.svc.cluster.local\n" for h in ("forge", "keycloak"))
cm["data"]["Corefile"] = cm["data"]["Corefile"].replace("    ready\n", "    ready\n" + rules, 1)
assert "rewrite name keycloak.forge.test" in cm["data"]["Corefile"]
for k in ("resourceVersion", "uid", "creationTimestamp", "managedFields"):
    cm["metadata"].pop(k, None)
json.dump(cm, sys.stdout)
' | kubectl apply -f - >/dev/null
kubectl -n kube-system rollout restart deployment coredns >/dev/null
kubectl -n kube-system rollout status deployment coredns --timeout=120s >/dev/null

echo "==> Beskar7 CRDs and fixtures"
kubectl apply --server-side -f gateway/test/integration/testdata/crds/ >/dev/null
kubectl wait --for=condition=Established crd --all --timeout=60s >/dev/null
kubectl apply -f test/e2e/oidc/fixtures.yaml >/dev/null

echo "==> edge and Keycloak"
for ns in forge-e2e-edge forge-e2e-idp forge-e2e; do
  kubectl create namespace "$ns" >/dev/null
done
kubectl label namespace forge-e2e pod-security.kubernetes.io/enforce=restricted >/dev/null
kubectl -n forge-e2e-edge create secret tls edge-tls --cert="$work/tls.crt" --key="$work/tls.key" >/dev/null
python3 - "$work" <<'PY' | kubectl apply -f - >/dev/null
import json, sys
creds = json.load(open(sys.argv[1] + "/credentials.json"))
docs = [
  {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "keycloak-admin", "namespace": "forge-e2e-idp"},
   "stringData": {"username": creds["admin"]["username"], "password": creds["admin"]["password"]}},
  {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "keycloak-realm", "namespace": "forge-e2e-idp"},
   "stringData": {"forge-realm.json": open(sys.argv[1] + "/realm.json").read()}},
  {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "forge-oidc", "namespace": "forge-e2e"},
   "stringData": {"client-secret": creds["clientSecret"]}},
  {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "forge-e2e-ca", "namespace": "forge-e2e"},
   "data": {"ca.crt": open(sys.argv[1] + "/ca.crt").read()}},
]
print(json.dumps({"apiVersion": "v1", "kind": "List", "items": docs}))
PY
kubectl apply -f test/e2e/oidc/edge.yaml -f test/e2e/oidc/keycloak.yaml >/dev/null
kubectl -n forge-e2e-edge rollout status deployment edge --timeout=120s >/dev/null
kubectl -n forge-e2e-idp rollout status deployment keycloak --timeout=600s >/dev/null

echo "==> Forge"
helm install forge charts/forge -n forge-e2e -f test/e2e/oidc/values.yaml --wait --timeout 5m >/dev/null
kubectl -n forge-e2e get pods

echo "==> e2e tests: OIDC"
status=0
(cd gateway && FORGE_E2E_DIR="$work" go test -tags e2e -count=1 -v -timeout 10m -run TestOIDC ./test/e2e/...) || status=$?

if [[ $status -eq 0 ]]; then
  echo "==> Forge with local accounts"
  # Hashes come from the shipped image, as docs/install.md describes.
  python3 - "$work" <<'PY'
import json, os, secrets, subprocess, sys
work = sys.argv[1]
users = {"lena": "viewers", "oscar": "operators", "lockme": "viewers"}
pw = {u: secrets.token_urlsafe(18) for u in users}
hashes = {}
for u in users:
    out = subprocess.run(["docker", "run", "--rm", "-i", "forge-gateway:e2e", "hash-password"],
                         input=pw[u] + "\n", capture_output=True, text=True, check=True)
    hashes[u] = out.stdout.strip()
    assert hashes[u].startswith("$argon2id$"), "unexpected hash output"
doc = "accounts:\n" + "".join(
    f'  - username: {u}\n    passwordHash: "{hashes[u]}"\n    groups: [{g}]\n' for u, g in users.items())
for name, content in (("local-credentials.json", json.dumps({"users": pw, "hashes": hashes})), ("accounts.yaml", doc)):
    path = os.path.join(work, name)
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(content)
PY
  kubectl -n forge-e2e create secret generic forge-local-accounts --from-file=accounts.yaml="$work/accounts.yaml" >/dev/null
  helm upgrade forge charts/forge -n forge-e2e -f test/e2e/oidc/values.yaml \
    --set gateway.auth.mode=local --set gateway.localAccounts.existingSecret=forge-local-accounts \
    --set gateway.oidc.issuerUrl= --set gateway.oidc.clientId= --wait --timeout 5m >/dev/null
  kubectl -n forge-e2e rollout status deployment forge-gateway --timeout=120s >/dev/null
  # rollout status returns once the new pod is ready; the old one still
  # drains (gateway.shutdownDelaySeconds) and answers in OIDC mode. Wait
  # until it is gone so the tests only reach the local-accounts gateway.
  gateway_pods() { kubectl -n forge-e2e get pods -l app.kubernetes.io/component=gateway --no-headers | wc -l; }
  for _ in $(seq 1 90); do
    [[ $(gateway_pods) -eq 1 ]] && break
    sleep 1
  done
  [[ $(gateway_pods) -eq 1 ]] || echo "warning: old gateway pod still present after 90s" >&2
  echo "==> e2e tests: local accounts"
  (cd gateway && FORGE_E2E_DIR="$work" FORGE_E2E_PHASE=local go test -tags e2e -count=1 -v -timeout 10m -run TestLocalAccounts ./test/e2e/...) || status=$?
fi
if [[ $status -eq 0 ]]; then
  echo "==> audit records on standard output"
  # The node tags each line with its stream, which kubectl logs does not show.
  for want in session-start session-end sign-in; do
    docker exec "$cluster-control-plane" sh -c 'cat /var/log/pods/forge-e2e_forge-gateway-*/*/*.log' |
      grep -E "^[^ ]+ stdout F .*\"audit\":true.*\"action\":\"$want\"" >/dev/null ||
      { echo "no $want record on standard output" >&2; status=1; }
  done
fi
if [[ $status -ne 0 ]]; then
  echo "==> gateway logs (last 60 lines)"
  kubectl -n forge-e2e logs deployment/forge-gateway --tail=60 || true
fi
exit $status
