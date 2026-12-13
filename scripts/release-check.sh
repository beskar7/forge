#!/usr/bin/env bash
# Checks that the checked-out tree can be released as the given tag
# (vX.Y.Z or vX.Y.Z-rc.N): the chart, the changelog and the rendered manifests
# all carry its version. Run by the release workflow before it publishes.
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?usage: release-check.sh vX.Y.Z[-rc.N]}
fail() { echo "FAIL: $*" >&2; exit 1; }

[[ $tag =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.[1-9][0-9]*)?$ ]] ||
  fail "$tag is not vX.Y.Z or vX.Y.Z-rc.N"
v=${tag#v}

chart=$(sed -n 's/^version: //p' charts/forge/Chart.yaml)
app=$(sed -n 's/^appVersion: "\(.*\)"$/\1/p' charts/forge/Chart.yaml)
[[ $chart == "$v" ]] || fail "chart version is $chart, tag is $tag"
[[ $app == "$v" ]] || fail "chart appVersion is $app, tag is $tag"

grep -q "^## \[$v\] - [0-9]\{4\}-[0-9]\{2\}-[0-9]\{2\}$" CHANGELOG.md || fail "CHANGELOG.md has no section for $v"
grep -q "^\[$v\]: " CHANGELOG.md || fail "CHANGELOG.md has no link for $v"

grep -q "^# Beskar7 Forge $v, rendered" deploy/base/forge.yaml || fail "deploy/base/forge.yaml was not rendered for $v"
grep -q "image: ghcr.io/beskar7/forge-gateway:$v$" deploy/base/forge.yaml || fail "deploy/base/forge.yaml does not use forge-gateway:$v"
grep -q "image: ghcr.io/beskar7/forge-frontend:$v$" deploy/base/forge.yaml || fail "deploy/base/forge.yaml does not use forge-frontend:$v"

echo "ok: $tag can be released"
