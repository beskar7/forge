#!/usr/bin/env bash
# Fails if the built index.html contains inline scripts or inline event
# handlers, which the production Content-Security-Policy blocks.
set -euo pipefail
f="${1:?usage: check-csp-index.sh <index.html>}"
if grep -Eiq '<script(\s[^>]*)?>[^<]+</script>' "$f"; then
  echo "inline <script> content found in $f" >&2
  exit 1
fi
if grep -Eiq '\son[a-z]+\s*=' "$f"; then
  echo "inline event handler found in $f" >&2
  exit 1
fi
echo "CSP index check passed: $f"
