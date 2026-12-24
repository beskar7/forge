#!/usr/bin/env bash
# Fails if the frontend image reuses connections to the gateway. A reused
# connection stays with one gateway pod: while an upgrade replaces the gateway,
# sign-in and data requests would then keep reaching different pods.
#
# The container has no network. A second server in the same nginx stands in for
# the gateway and answers with the number of the connection it was asked on.
#
# Usage: scripts/check-frontend-proxy.sh <frontend image>
set -euo pipefail
image="${1:?usage: check-frontend-proxy.sh <frontend image>}"
requests=100 # per location: connections are reused per worker process
cid=
trap '[[ -z $cid ]] || docker rm -f "$cid" >/dev/null' EXIT

cid=$(docker run -d --network none -e FORGE_GATEWAY_UPSTREAM=127.0.0.1:9000 --entrypoint sh "$image" -c '
  echo "server { listen 127.0.0.1:9000; location / { return 200 \"\$connection\\n\"; } }" >/etc/nginx/conf.d/stand-in.conf
  exec /docker-entrypoint.sh nginx -g "daemon off;"')

ready=false
for _ in $(seq 50); do
  if docker exec "$cid" wget -q -T 2 -O /dev/null http://127.0.0.1:8080/auth/session 2>/dev/null; then ready=true; break; fi
  sleep 0.2
done
if [[ $ready != true ]]; then
  echo "the frontend does not answer:" >&2
  docker logs "$cid" >&2
  exit 1
fi

for path in /auth/session /forge.v1alpha1.SystemService/GetInfo; do
  # shellcheck disable=SC2016 # expanded in the container
  answers=$(docker exec "$cid" sh -ec 'for _ in $(seq "$1"); do wget -q -T 5 -O - "http://127.0.0.1:8080$2"; done' sh "$requests" "$path")
  if [[ $(grep -cxE '[0-9]+' <<<"$answers") -ne $requests ]]; then
    echo "$path: unexpected answers from the stand-in gateway" >&2
    exit 1
  fi
  connections=$(sort -u <<<"$answers" | wc -l)
  if [[ $connections -ne $requests ]]; then
    echo "$path: $requests requests used only $connections connections to the gateway; is \"keepalive 0\" missing?" >&2
    exit 1
  fi
done
echo "frontend proxy check passed: every request opens its own connection to the gateway"
