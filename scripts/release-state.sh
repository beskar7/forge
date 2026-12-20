#!/usr/bin/env bash
# Checks, before the release workflow publishes anything, that the GitHub
# release can be made. Prints "none" if there is no release for the tag yet,
# and "empty" for a published one without files (made by hand). A release with
# files is never changed: people may have checked them already.
set -euo pipefail
tag=${1:?usage: release-state.sh <tag>}

err=$(mktemp)
trap 'rm -f "$err"' EXIT
if ! out=$(gh release view "$tag" --repo beskar7/forge --json isDraft,assets 2>"$err"); then
  if grep -qx 'release not found' "$err"; then
    echo none
    exit 0
  fi
  cat "$err" >&2
  echo "FAIL: cannot tell whether the release $tag exists" >&2
  exit 1
fi
if [[ $(jq -r .isDraft <<< "$out") == true ]]; then
  echo "FAIL: $tag has a draft release, probably left by a run that was stopped. Delete the draft and run the release again." >&2
  exit 1
fi
files=$(jq -r '[.assets[].name] | join(", ")' <<< "$out")
if [[ -n $files ]]; then
  echo "FAIL: the release $tag already has files: $files. If an upload to it was cut short, delete those files and run the release again; otherwise there is nothing to do." >&2
  exit 1
fi
echo empty
