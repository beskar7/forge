#!/usr/bin/env bash
# Tells the release workflow whether an artifact is already on the registry.
# Prints its digest if it is and this repository's release workflow attested
# it for this tag and commit, so that a re-run can reuse it. Prints nothing if
# the registry says it does not exist. Anything else is an error: a registry
# that does not answer must not lead to a second push, and an artifact that
# somebody else put there must not be attested or released.
set -euo pipefail
ref=${1:?usage: release-published.sh <registry/name:version> <tag> <commit>}
tag=${2:?usage: release-published.sh <registry/name:version> <tag> <commit>}
commit=${3:?usage: release-published.sh <registry/name:version> <tag> <commit>}
repo=beskar7/forge

err=$(mktemp)
trap 'rm -f "$err"' EXIT
if ! out=$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' 2>"$err"); then
  if grep -qE ': not found$|manifest unknown' "$err"; then
    echo "$ref is not published yet" >&2
    exit 0
  fi
  cat "$err" >&2
  echo "FAIL: cannot tell whether $ref is published" >&2
  exit 1
fi
digest=$(jq -r .digest <<< "$out")
[[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "FAIL: no digest for $ref" >&2; exit 1; }
if ! gh attestation verify "oci://${ref%:*}@$digest" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/release.yml" \
    --source-ref "refs/tags/$tag" --source-digest "$commit" --deny-self-hosted-runners >&2; then
  echo "FAIL: $ref exists, but the release workflow has not attested it for $tag at $commit." >&2
  echo "Find out where it comes from. If an earlier run of this release failed between the push and the attestation, delete that package version and run the release again." >&2
  exit 1
fi
echo "$ref@$digest is already published and attested; reusing it" >&2
echo "$digest"
