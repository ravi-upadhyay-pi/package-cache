#!/usr/bin/env bash
# Builds a fixture with real Buck2 against `package-cache serve`, cleans it, and expects the same outputs from the cache.
# Usage: run_local_e2e.sh <package-cache binary>
set -euo pipefail

BINARY="$(realpath "${1:?path to the package-cache binary required}")"
source "$(dirname "$0")/common.sh"

main() {
  enter_project
  start_server
  build_expecting_cache_hits 0
  local cold_checksums
  cold_checksums="$(checksum_outputs)"
  test -n "$cold_checksums"
  buck2 clean
  build_expecting_cache_hits 100
  test "$cold_checksums" = "$(checksum_outputs)"
  flush_server
  expect_in_summary "action results: 3 hits"
  echo "PASS"
}

main
