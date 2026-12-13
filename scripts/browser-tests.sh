#!/usr/bin/env bash
# Browser tests: the production frontend image and the gateway binary in front
# of an envtest API server, driven by Playwright in its own container. Needs
# Docker, Go, Node and helm (or Docker for helm). Arguments go to `playwright test`.
#
# With FORGE_BROWSER_SERVE=1 it starts everything and waits instead of testing.
# With FORGE_PERFORMANCE=1 it adds a large inventory, gives the gateway the
# memory limit of the chart and runs the performance tests instead.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
# Must match @playwright/test in test/browser/package.json.
PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
HELM_IMAGE=alpine/helm:3.17.2@sha256:b80eb190fca14707e94a5090235a3f1bf2f206f26761f2890d16a1e570386236
: "${KUBEBUILDER_ASSETS:?run this through make browser-test}"
: "${GATEWAY:?run this through make browser-test}"

work=$(mktemp -d)
name=forge-browser-$$
stack=
cleanup() {
  status=$?
  trap - INT TERM
  docker rm -f "$name-tests" >/dev/null 2>&1 || true
  if [[ -n $stack ]]; then
    kill "$stack" 2>/dev/null || true
    wait "$stack" 2>/dev/null || true
  fi
  # nginx's own complaints (such as running out of connections) are only in
  # its container's log, which goes with the container.
  docker logs "$name-frontend" 2>&1 | grep -E '\[(alert|crit|emerg)\]' | tail -n 20 >&2 || true
  docker rm -f "$name-frontend" >/dev/null 2>&1 || true
  # Remove the files before printing: the terminal may be gone.
  local log=
  if [[ $status -ne 0 && -f $work/gateway.log ]]; then log=$(tail -n 20 "$work/gateway.log"); fi
  rm -rf "$work"
  if [[ -n $log ]]; then printf '==> last gateway log lines\n%s\n' "$log" >&2 || true; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "==> building the frontend image"
docker build -q -t forge-frontend:browser-tests frontend >/dev/null
(cd gateway/test/integration && go build -o "$work/browser-stack" ./cmd/browser-stack)

if command -v helm >/dev/null 2>&1; then helm=(helm); else
  helm=(docker run --rm -v "$root:/apps" -w /apps "$HELM_IMAGE"); fi
"${helm[@]}" template forge charts/forge -n forge -f test/browser/values.yaml > "$work/chart.yaml"

large=${FORGE_PERFORMANCE:+1}
if [[ -n $large ]]; then
  export FORGE_MEMORY_LIMIT=$((512 << 20)) # As the chart sets it.
  set -- --config performance.config.ts "$@"
fi

echo "==> starting the API server, the gateway and the frontend"
# With host networking nginx would listen on every interface; the test stack
# is for this machine only.
sed -e 's/listen \${FORGE_LISTEN_PORT};/listen 127.0.0.1:${FORGE_LISTEN_PORT};/' -e '/FORGE_LISTEN_IPV6/d' \
  frontend/nginx/default.conf.template > "$work/nginx.template"
grep -q 'listen 127.0.0.1:' "$work/nginx.template"
chmod 0644 "$work/nginx.template"
docker run -d --name "$name-frontend" -v "$work/nginx.template:/etc/nginx/templates/default.conf.template:ro" --network host --read-only --tmpfs /tmp --tmpfs /etc/nginx/conf.d:uid=101 \
  -e FORGE_LISTEN_PORT=28454 -e FORGE_GATEWAY_UPSTREAM=127.0.0.1:28455 forge-frontend:browser-tests >/dev/null
"$work/browser-stack" -gateway "$GATEWAY" -rbac "$work/chart.yaml" -seed test/browser/seed -out "$work" \
  -crds gateway/test/integration/testdata/crds,test/browser/crds ${large:+-large} &
stack=$!
for _ in $(seq 1 900); do
  [[ -f $work/ready.json ]] && break
  kill -0 "$stack" 2>/dev/null || { echo "the test stack did not start" >&2; exit 1; }
  sleep 0.2
done
[[ -f $work/ready.json ]] || { echo "the test stack did not become ready" >&2; exit 1; }

if [[ ${FORGE_BROWSER_SERVE:-} == 1 ]]; then
  echo "==> serving; URL and accounts are in $work/ready.json. Ctrl-C ends it."
  wait "$stack"
  exit 0
fi

echo "==> browser tests"
# In the background, so that Ctrl-C reaches this script at once; cleanup then
# removes the container.
docker run --rm --name "$name-tests" --init --ipc=host --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI="${CI:-}" \
  -e FORGE_STACK=/stack/ready.json -v "$work/ready.json:/stack/ready.json:ro" \
  -v "$root/test/browser:/work" -w /work "$PLAYWRIGHT_IMAGE" npx playwright test "$@" &
wait $!

if [[ -n $large ]]; then
  # The chart's limit; the kernel would have ended the gateway above it.
  peak=$(awk '/^VmHWM/ {print int($2 / 1024)}' "/proc/$(cat "$work/gateway.pid")/status")
  echo "==> most memory the gateway used: $peak MiB"
  [[ $peak -lt 512 ]] || { echo "more than the chart allows" >&2; exit 1; }
fi

# Everything the tests did is in the log now; none of it may be a credential.
# A full run must have written a BMC password, or there was nothing to find.
echo "==> looking for passwords in the gateway log"
python3 - "$work" "$#" <<'EOF'
import base64, json, sys

work, args = sys.argv[1], int(sys.argv[2])
log = open(work + "/gateway.log", "rb").read()


def forms(secret):
    """The secret as it is, and within base64 at each of the three offsets."""
    raw = secret.encode()
    yield raw
    for offset in range(3):
        for encode in base64.b64encode, base64.urlsafe_b64encode:
            # Leave out the characters that depend on the neighbours.
            first = (offset * 8 + 5) // 6
            last = (offset + len(raw)) * 8 // 6
            yield encode(b"\0" * offset + raw + b"\0\0\0")[first:last]


# The marker is part of every BMC password the tests type.
passwords = json.load(open(work + "/ready.json"))["passwords"].values()
for name, secret in [("an account", p) for p in passwords] + [("a BMC", "leak-marker"), ("a Secret", "do-not-show")]:
    if any(f in log for f in forms(secret)):
        sys.exit(f"the gateway log contains the password of {name}")
if args == 0 and b'"action":"create-bmc-credentials"' not in log:
    sys.exit("no BMC password was written, so this check shows nothing")
EOF
