# reapi-cache

A standalone remote cache server for REAPI v2 builds (Weld, Buck2, and Bazel). Build tools talk to it directly over gRPC (Remote Execution API v2), and it keeps build outputs so that unchanged actions are not run again.

By default it keeps everything on local disk for as long as the server runs. In GitHub Actions it can also keep the cache between jobs, by packing it into a few entries of the GitHub Actions cache. [DESIGN.md](DESIGN.md) explains how.

Supported platforms: Linux x64, Linux arm64 and macOS arm64.

## Install

Every change on `main` is published as one rolling release:

```sh
curl -fsSL --retry 3 https://github.com/ravi-upadhyay-pi/reapi-cache/releases/download/reapi-cache-latest/reapi-cache-linux-x64.gz | gunzip > reapi-cache
chmod +x reapi-cache
```

The other files are `reapi-cache-linux-arm64.gz` and `reapi-cache-darwin-arm64.gz`. `SHA256SUMS.txt` in the same release lists the checksums of all three.

The Linux binaries need Ubuntu 24.04 or newer (glibc 2.39+).

## Usage

Start the server:

```sh
reapi-cache serve --port 8980 --work-dir /tmp/reapi-cache
```

It listens on `127.0.0.1` only, and opens the port once it is ready, so a successful connection means that it can be used. Without a store, every run starts with an empty cache. Files left in `--work-dir` by earlier runs are not used and not deleted.

Add this to the project's `.weld.local`:

```python
remote_cache(address = "grpc://127.0.0.1:8980", upload = True, tls = False)
```

Stop the server after the build:

```sh
reapi-cache flush --port 8980
```

This waits for running calls, saves the cache if the server was started with `--writable`, prints a one-line summary and ends the server. It exits with a non-zero status if that fails. Sending `SIGTERM` to the server stops it at once instead, without saving anything.

### Keep the cache between GitHub Actions jobs

```sh
reapi-cache serve --port 8980 --work-dir /tmp/reapi-cache \
  --store=gha --key-prefix my-project --version-salt linux-x64 --writable
```

- `--key-prefix` starts the names of all cache entries. Projects or workflows that must not share a cache need different prefixes.
- `--version-salt` separates caches that cannot use each other's outputs, such as those of different platforms.
- `--writable` lets `flush` save new entries. Leave it out for jobs that should only read, such as those of pull requests.

The server needs `ACTIONS_RESULTS_URL` and `ACTIONS_RUNTIME_TOKEN`. GitHub sets these only for JavaScript actions, not for `run` steps, so an action has to start the server or pass them on; [e2e/with_gha_env](e2e/with_gha_env) shows how. With `--writable` it also needs `GITHUB_RUN_ID`, and uses `GITHUB_RUN_ATTEMPT` if it is set, to give every saved index its own name. GitHub sets both for all steps.

If GitHub does not answer while the server starts, it begins with an empty cache and does not save it. Otherwise it only downloads the index at startup and checks each pack on demand when a call needs it.

## Development

```sh
weld build //...
weld test //...
node e2e/run_e2e.mjs local "$(node -e 'console.log(JSON.parse(require("node:child_process").execFileSync("weld", ["--json", "build", "//package_cache:package_cache"], { encoding: "utf8" })).materialized[0].path)')"
```
