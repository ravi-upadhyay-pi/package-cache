# Functions and settings shared by the end-to-end tests. Source it after setting BINARY.

FIXTURE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/fixture" && pwd)"
PORT=8990
TARGETS=(//:file //:directory //:large)
TEMP_DIR="$(realpath "$(mktemp -d)")"
PROJECT_DIR="$TEMP_DIR/project"
SERVER_PID=""

# Copies the fixture into a new project and enters it.
enter_project() {
  trap clean_up EXIT
  cp -R "$FIXTURE_DIR" "$PROJECT_DIR"
  cd "$PROJECT_DIR"
  write_client_config
}

clean_up() {
  (cd "$PROJECT_DIR" && buck2 kill) || true
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$TEMP_DIR"
}

# Buck2 reads these settings only when its daemon starts.
write_client_config() {
  cat > .buckconfig.local <<CONFIG
[buck2_re_client]
address = grpc://127.0.0.1:$PORT
tls = false
max_connections = 64
max_concurrency_per_connection = 1
grpc_keepalive_timeout_secs = 300
CONFIG
}

# Passes its arguments on to the server, which reports its address once it is ready.
start_server() {
  local log="$TEMP_DIR/server.log"
  : > "$log"
  "$BINARY" serve --port "$PORT" --work-dir "$TEMP_DIR/work" "$@" 2> "$log" &
  SERVER_PID=$!
  for _ in $(seq 300); do
    grep -q "listening on" "$log" && return
    sleep 0.1
  done
  echo "The server did not start within 30 seconds:" >&2
  cat "$log" >&2
  exit 1
}

build_expecting_cache_hits() {
  local log="$TEMP_DIR/build.log"
  # Override BUCK_VERBOSE (e.g. `success` in CI) so Buck2 prints the `Cache hits:` summary line.
  buck2 build -v 1 "${TARGETS[@]}" 2>&1 | tee "$log"
  grep -q "Cache hits: $1%" "$log"
}

# Prints the checksum, name and mode of every output file.
checksum_outputs() {
  local output
  buck2 build "${TARGETS[@]}" --show-simple-output 2>/dev/null | while read -r output; do
    find -L "$output" -type f -exec shasum -a 256 {} + -exec ls -lL {} + | awk '{print $1, $NF}'
  done | LC_ALL=C sort
}

# Prints the run summary, and expects the server to exit successfully afterwards.
flush_server() {
  "$BINARY" flush --port "$PORT" | tee "$TEMP_DIR/summary.txt"
  wait "$SERVER_PID"
  SERVER_PID=""
}

expect_in_summary() {
  grep -qE "$1" "$TEMP_DIR/summary.txt"
}
