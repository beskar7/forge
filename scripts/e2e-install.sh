#!/usr/bin/env bash
# Install, upgrade, rollback and uninstall of the Helm chart on a site without
# internet access: a disposable kind cluster that can reach nothing but an
# image mirror. The images get there as files, as docs/operations/install.md
# describes. Requests go on during every change and have to be answered.
#
# Uses its own kubeconfig file and never reads or changes your kube contexts.
#
# Usage: scripts/e2e-install.sh [--keep]   (--keep leaves everything running)
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
keep=false
[[ "${1:-}" == "--keep" ]] && keep=true
# The version to upgrade from, until there are releases: the first with
# draining pods, before which an upgrade interrupts requests.
PREVIOUS=${FORGE_PREVIOUS:-f2504a3}
REGISTRY_IMAGE=registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373
name=forge-install
node=$name-control-plane
push=127.0.0.1:28481/beskar7

for tool in kind kubectl helm docker python3 git flock; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
git cat-file -e "$PREVIOUS^{commit}" 2>/dev/null || { echo "commit $PREVIOUS is not in this clone" >&2; exit 1; }
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/forge-e2e-install.lock"
flock -n 9 || { echo "another e2e-install run is in progress" >&2; exit 1; }
remove="kind delete cluster --name $name; docker rm -f $name-mirror; docker network rm $name; rm -r build/e2e-install"
if kind get clusters 2>/dev/null | grep -qx "$name" || docker container inspect "$name-mirror" >/dev/null 2>&1 ||
  docker network inspect "$name" >/dev/null 2>&1; then
  echo "a cluster, container or network named $name already exists; if it is from this test, remove it first:" >&2
  echo "  $remove" >&2
  exit 1
fi

work=$root/build/e2e-install
mkdir -p "$work"
chmod 700 "$work"
find "$work" -mindepth 1 -delete
export KUBECONFIG=$work/kubeconfig FORGE_E2E_DIR=$work
poller=
cleanup() {
  status=$?
  trap - INT TERM
  echo stop >"$work/step" 2>/dev/null || true
  if [[ -n $poller ]]; then wait "$poller" 2>/dev/null || true; fi
  if [[ $status -ne 0 && -s $KUBECONFIG ]]; then
    echo "==> pods and gateway logs" >&2
    kubectl -n forge-e2e get pods -o wide >&2 || true
    kubectl -n forge-e2e get events --sort-by=.lastTimestamp 2>/dev/null | tail -n 15 >&2 || true
    kubectl -n forge-e2e logs -l app.kubernetes.io/component=gateway --tail=20 --prefix >&2 || true
  fi
  if [[ $keep == true ]]; then
    echo "kept cluster $name; KUBECONFIG=$KUBECONFIG"
    echo "to remove it: $remove"
    exit "$status"
  fi
  kind delete cluster --name "$name" --kubeconfig "$KUBECONFIG" >/dev/null 2>&1 || true
  docker rm -f "$name-mirror" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  # By repository: a pushed image also keeps a name by digest.
  for repo in "$push/forge-gateway" "$push/forge-frontend"; do
    docker image ls --format '{{.Repository}}:{{.Tag}} {{.Repository}}@{{.Digest}}' --digests "$repo" |
      tr ' ' '\n' | grep -v '<none>' | xargs -r docker image rm >/dev/null 2>&1 || true
  done
  find "$work" -mindepth 1 -delete
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
step() { # shown, and noted for the requests that go on meanwhile
  echo "==> $1"
  echo "$1" >"$work/step.new"
  mv "$work/step.new" "$work/step"
}
fail() { echo "FAIL: $*" >&2; exit 1; }

echo "==> connected side: images and charts as files"
mkdir "$work/previous" "$work/carry"
git archive "$PREVIOUS" gateway frontend charts | tar -x -C "$work/previous"
build() { # tag, source
  docker build -q -t "$push/forge-gateway:$1" --build-arg VERSION="$1" "$2/gateway" >/dev/null
  docker build -q -t "$push/forge-frontend:$1" "$2/frontend" >/dev/null
  docker save -o "$work/carry/images-$1.tar" "$push/forge-gateway:$1" "$push/forge-frontend:$1"
}
build old "$work/previous"
build new "$root"
helm package "$work/previous/charts/forge" --version 0.0.1 --app-version old -d "$work/carry" >/dev/null
helm package charts/forge --version 0.0.2 --app-version new -d "$work/carry" >/dev/null
(cd "$work/carry" && ls -sh1)

echo "==> disconnected side: cluster and mirror"
docker network create "$name" >/dev/null
KIND_EXPERIMENTAL_DOCKER_NETWORK=$name kind create cluster -q --name "$name" \
  --config test/e2e/install/kind.yaml --kubeconfig "$KUBECONFIG" --wait 120s >/dev/null
docker run -d --name "$name-mirror" --network "$name" --network-alias mirror.example.test \
  -p 127.0.0.1:28481:5000 "$REGISTRY_IMAGE" >/dev/null
docker exec -i "$node" sh -c 'd=/etc/containerd/certs.d/mirror.example.test:5000; mkdir -p $d; cat >$d/hosts.toml' <<'TOML'
server = "http://mirror.example.test:5000"
TOML
# Everything outside the node's own network now goes to an interface that
# leads nowhere.
docker exec "$node" sh -c 'ip link add nowhere type dummy && ip link set nowhere up && ip route replace default dev nowhere'
docker exec "$node" curl -s -m 5 -o /dev/null http://mirror.example.test:5000/v2/ || fail "the node does not reach the mirror"
for url in https://registry.k8s.io/v2/ https://registry-1.docker.io/v2/ https://1.1.1.1/; do
  if docker exec "$node" curl -sk -m 5 -o /dev/null "$url"; then fail "the node reaches $url"; fi
done
for v in old new; do
  docker image rm "$push/forge-gateway:$v" "$push/forge-frontend:$v" >/dev/null
  docker load -q -i "$work/carry/images-$v.tar" >/dev/null
  docker push -q "$push/forge-gateway:$v" >/dev/null
  docker push -q "$push/forge-frontend:$v" >/dev/null
done
digest() { docker inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$push/$1:new" | sed -n "s#^$push/$1@##p"; }

kubectl apply --server-side -f gateway/test/integration/testdata/crds/ >/dev/null 2>&1
kubectl wait --for=condition=Established crd --all --timeout=60s >/dev/null
kubectl apply -f test/e2e/oidc/fixtures.yaml >/dev/null
kubectl create namespace forge-e2e >/dev/null
kubectl label namespace forge-e2e pod-security.kubernetes.io/enforce=restricted >/dev/null
kubectl apply -f test/e2e/install/nodeport.yaml >/dev/null
python3 - "$work" "$push/forge-gateway:new" <<'PY'
import json, os, secrets, subprocess, sys
work, image = sys.argv[1:]
password = secrets.token_urlsafe(18)
hashed = subprocess.run(["docker", "run", "--rm", "-i", "--network", "none", image, "hash-password"],
                        input=password + "\n", capture_output=True, text=True, check=True).stdout.strip()
for name, content in (
    ("credentials.json", json.dumps({"lena": password})),
    ("accounts.yaml", f'accounts:\n  - username: lena\n    passwordHash: "{hashed}"\n    groups: [viewers]\n')):
    with open(os.open(os.path.join(work, name), os.O_WRONLY | os.O_CREAT, 0o600), "w") as f:
        f.write(content)
PY
kubectl -n forge-e2e create secret generic forge-local-accounts --from-file="$work/accounts.yaml" >/dev/null

old=$work/carry/forge-0.0.1.tgz
new=$work/carry/forge-0.0.2.tgz
values=(-n forge-e2e -f test/e2e/install/values.yaml)
pinned=(--set "gateway.image.digest=$(digest forge-gateway)" --set "frontend.image.digest=$(digest forge-frontend)")
check() {
  # An old gateway answers until it has drained.
  local pods=0
  for _ in $(seq 90); do
    pods=$(kubectl -n forge-e2e get pods -l app.kubernetes.io/instance=forge --no-headers | wc -l)
    [[ $pods -eq 3 ]] && break
    sleep 1
  done
  [[ $pods -eq 3 ]] || fail "$pods pods instead of 3"
  python3 test/e2e/install/console.py check "$1"
  # The Service of the chart, which an ingress names. It has to keep its name.
  local address
  address=$(kubectl -n forge-e2e get service forge -o jsonpath='{.spec.clusterIP}:{.spec.ports[0].port}')
  docker exec "$node" curl -fsS -m 10 "http://$address/" | grep -q '<app-root' || fail "no page through the Service of the chart"
}
# Everything in the cluster, by kind and name, except what comes and goes.
objects() {
  local kinds kind
  kinds=$(kubectl api-resources --verbs=list -o name | grep -vE '^(events|leases|pods|endpoints|endpointslices|componentstatuses|certificatesigningrequests)(\.|$)|metrics.k8s.io')
  for kind in $kinds; do
    kubectl get "$kind" -A -o go-template='{{range .items}}{{.kind}} {{.metadata.namespace}} {{.metadata.name}}{{"\n"}}{{end}}' || return 1
  done | sort -u
}
node_images() { docker exec "$node" crictl images -o json | python3 -c '
import json, sys
print("\n".join(sorted(t for i in json.load(sys.stdin)["images"] for t in i["repoTags"] + i["repoDigests"])))'; }
limit() { kubectl -n forge-e2e get deployment forge-gateway -o jsonpath='{.spec.template.spec.containers[0].resources.limits.memory}'; }

objects >"$work/objects-before"
node_images >"$work/images-before"
step "install"
helm install forge "$old" "${values[@]}" --wait --timeout 3m >/dev/null
python3 test/e2e/install/console.py wait
check old
python3 test/e2e/install/console.py poll "$work/answers.json" "$work/step" &
poller=$!

step "upgrade"
helm upgrade forge "$new" "${values[@]}" "${pinned[@]}" --wait --timeout 3m >/dev/null
check new

step "an upgrade to an image the mirror does not have"
if helm upgrade forge "$new" "${values[@]}" "${pinned[@]}" --wait --timeout 30s \
  --set gateway.image.digest= --set gateway.image.tag=missing --set frontend.image.digest= --set frontend.image.tag=missing >/dev/null 2>&1; then
  fail "helm reported success"
fi
python3 test/e2e/install/console.py check new

step "rollback to the last good version"
helm rollback forge -n forge-e2e --wait --timeout 3m >/dev/null
check new

step "rollback to the version before"
helm rollback forge 1 -n forge-e2e --wait --timeout 3m >/dev/null
check old

step "upgrade that keeps the release's own values"
helm upgrade forge "$new" -n forge-e2e --reset-then-reuse-values "${pinned[@]}" --wait --timeout 3m >/dev/null
check new
want=$(helm show values "$new" | python3 -c 'import sys, yaml; print(yaml.safe_load(sys.stdin)["gateway"]["resources"]["limits"]["memory"])')
[[ $(limit) == "$want" ]] || fail "the gateway kept an old memory limit: $(limit), not $want"

echo "==> answers during all of this"
echo stop >"$work/step"
wait "$poller"
poller=
python3 - "$work/answers.json" <<'PY' || { cat "$work/answers.json.bad" >&2; exit 1; }
import collections, json, sys
steps = json.load(open(sys.argv[1]))
total = collections.Counter()
for step, seen in steps.items():
    print(f"    {step}: " + ", ".join(f"{k}: {v}" for k, v in sorted(seen.items())))
    total.update(seen)
# Sessions end with their gateway, and while both versions answer, a page may
# ask the other one for its script.
bad = {k for k in total if not k.endswith("200")} - {"data 401", "script 404", "sign-in lost between two gateways"}
assert not bad, f"interrupted: {bad}"
assert total["page 200"] > 300 and total["data 200"] > 300, "too few requests to say anything"
PY

echo "==> nothing came from elsewhere"
pulled=$(node_images | comm -13 "$work/images-before" -)
[[ -n $pulled ]] || fail "no new images on the node"
if grep -v '^mirror.example.test:5000/beskar7/' <<<"$pulled"; then fail "images from another registry"; fi

echo "==> uninstall"
helm uninstall forge -n forge-e2e --wait --timeout 2m >/dev/null
left=unknown
for _ in $(seq 30); do # the garbage collector removes dependents
  objects >"$work/objects-after" || fail "could not list what is left"
  left=$(comm -13 "$work/objects-before" "$work/objects-after")
  [[ -z $left ]] && break
  sleep 1
done
[[ -z $left ]] || fail "left behind: $left"
gone=$(comm -23 "$work/objects-before" "$work/objects-after")
[[ -z $gone ]] || fail "removed, but not made by the chart: $gone"
kubectl -n forge-e2e get secret forge-local-accounts >/dev/null
kubectl -n forge-e2e-hosts get physicalhost e2e-host-1 >/dev/null
echo "install, upgrade, rollback and uninstall passed"
