#!/usr/bin/env bash
# Saves a build in the GitHub Actions cache, or restores it on another machine and expects the same outputs.
# Usage: run_gha_e2e.sh <save|restore> <package-cache binary> <key prefix> <checksum file>
# Needs the variables that GitHub gives only to JavaScript actions; see with_gha_env/.
set -euo pipefail

MODE="${1:?save or restore required}"
BINARY="$(realpath "${2:?path to the package-cache binary required}")"
KEY_PREFIX="${3:?key prefix required}"
CHECKSUM_FILE="$(realpath "${4:?path to the checksum file required}")"
source "$(dirname "$0")/common.sh"

main() {
  enter_project
  "$MODE"
  echo "PASS"
}

save() {
  start_server --store=gha --key-prefix "$KEY_PREFIX" --version-salt e2e --writable
  build_expecting_cache_hits 0
  checksum_outputs > "$CHECKSUM_FILE"
  test -s "$CHECKSUM_FILE"
  flush_server
  expect_in_summary "in use, [1-9][0-9]* uploaded"
}

restore() {
  start_server --store=gha --key-prefix "$KEY_PREFIX" --version-salt e2e
  build_expecting_cache_hits 100
  checksum_outputs | diff "$CHECKSUM_FILE" -
  flush_server
  expect_in_summary "action results: 3 hits, 0 misses"
  expect_in_summary "[1-9][0-9]* range"
}

main
