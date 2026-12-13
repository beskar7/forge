#!/usr/bin/env bash
# Builds the gateway binary and the frontend bundle twice, each time from a
# clean export of the committed tree in a different directory with build
# caches of its own (downloaded modules and packages are shared), and fails unless both builds are bit-for-bit identical. With
# --images it also builds both container images and checks that the binary and
# the bundle inside them are those same bytes. Uncommitted changes are not
# built. Prints the SHA-256 of each artefact.
set -euo pipefail
cd "$(dirname "$0")/.."
images=false
[ "${1:-}" = "--images" ] && images=true

commit=$(git rev-parse --short=7 HEAD)
version=repro
ldflags="-s -w -buildid= -X github.com/beskar7/forge/gateway/internal/version.Version=$version -X github.com/beskar7/forge/gateway/internal/version.Commit=$commit"
work=$(mktemp -d)
tag=repro-$$
cleanup() {
  if $images; then
    docker rm -f "forge-gw-$tag" "forge-fe-$tag" >/dev/null 2>&1 || true
    docker rmi -f "forge-gateway:$tag" "forge-frontend:$tag" >/dev/null 2>&1 || true
  fi
  chmod -R u+w "$work" 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT

build() { # $1: name of the copy
  local dir=$work/$1
  mkdir -p "$dir/src" "$dir/out"
  git archive HEAD | tar -x -C "$dir/src"
  (cd "$dir/src/gateway" &&
    GOCACHE=$dir/gocache CGO_ENABLED=0 GOFLAGS=-trimpath \
      go build -ldflags "$ldflags" -o "$dir/out/forge-gateway" ./cmd/forge-gateway)
  (cd "$dir/src/frontend" &&
    npm ci --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null &&
    npx ng build --configuration production >/dev/null)
  # A build that produced nothing must not pass as identical.
  [ -s "$dir/src/frontend/dist/frontend/browser/index.html" ] && [ -s "$dir/out/forge-gateway" ] ||
    { echo "FAIL: build $1 produced no frontend or no gateway" >&2; exit 1; }
  (cd "$dir/src/frontend/dist/frontend/browser" && find . -type f -print0 | sort -z |
    xargs -0 sha256sum) >"$dir/out/frontend.sha256"
}

build a
build copy-b
fail=0
gw_a=$(sha256sum <"$work/a/out/forge-gateway" | cut -d' ' -f1)
gw_b=$(sha256sum <"$work/copy-b/out/forge-gateway" | cut -d' ' -f1)
fe_a=$(sha256sum <"$work/a/out/frontend.sha256" | cut -d' ' -f1)
fe_b=$(sha256sum <"$work/copy-b/out/frontend.sha256" | cut -d' ' -f1)
echo "commit           $commit ($(cd gateway && go version | cut -d' ' -f3), node $(node --version))"
echo "gateway binary   $gw_a"
echo "frontend bundle  $fe_a ($(wc -l <"$work/a/out/frontend.sha256") files; hash of the sorted file list)"
if [ "$gw_a" != "$gw_b" ]; then echo "FAIL: the two gateway builds differ ($gw_b)" >&2; fail=1; fi
if [ "$fe_a" != "$fe_b" ]; then
  echo "FAIL: the two frontend builds differ:" >&2
  diff "$work/a/out/frontend.sha256" "$work/copy-b/out/frontend.sha256" >&2 || true
  fail=1
fi
[ $fail = 0 ] && echo "ok: both builds are identical"

if $images; then
  src=$work/a/src
  docker build -q -t "forge-gateway:$tag" --build-arg VERSION=$version --build-arg COMMIT="$commit" "$src/gateway" >/dev/null
  docker build -q -t "forge-frontend:$tag" "$src/frontend" >/dev/null
  mkdir -p "$work/img"
  cid=$(docker create --name "forge-gw-$tag" "forge-gateway:$tag")
  docker cp "$cid:/forge-gateway" "$work/img/forge-gateway" >/dev/null
  docker rm "$cid" >/dev/null
  cid=$(docker create --name "forge-fe-$tag" "forge-frontend:$tag")
  docker cp "$cid:/usr/share/nginx/html" "$work/img/html" >/dev/null
  docker rm "$cid" >/dev/null
  gw_i=$(sha256sum <"$work/img/forge-gateway" | cut -d' ' -f1)
  fe_i=$( (cd "$work/img/html" && find . -type f -print0 | sort -z | xargs -0 sha256sum) | sha256sum | cut -d' ' -f1)
  if [ "$gw_i" = "$gw_a" ]; then echo "ok: the gateway image holds the same binary"; else
    echo "FAIL: the gateway image holds a different binary ($gw_i)" >&2; fail=1; fi
  if [ "$fe_i" = "$fe_a" ]; then echo "ok: the frontend image holds the same bundle"; else
    echo "FAIL: the frontend image holds a different bundle ($fe_i)" >&2; fail=1; fi
fi
exit $fail
