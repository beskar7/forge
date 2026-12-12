#!/usr/bin/env bash
# Runs the gateway's PromQL against scripted series with promtool: first
# events, restarts, and a collection that begins late (ADR-0018).
set -euo pipefail
cd "$(dirname "$0")/.."
# v3.5.0
IMAGE=prom/prometheus@sha256:63805ebb8d2b3920190daf1cb14a60871b16fd38bed42b857a3182bc621f4996
out=$PWD/build/promql
mkdir -p "$out"
rm -f "$out/test.yaml"
(cd gateway && FORGE_PROMQL_OUT="$out/test.yaml" go test -count=1 -run '^TestPromQL$' ./internal/metrics)
docker run --rm --network none -v "$out:/t:ro" --entrypoint promtool "$IMAGE" test rules /t/test.yaml
