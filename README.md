# package-cache

A remote cache server for [Buck2](https://buck2.build) builds. Buck2 talks to it directly over gRPC (Remote Execution API v2), and it keeps build outputs so that unchanged actions are not run again.

It currently keeps everything on local disk for as long as the server runs. Keeping the cache between CI jobs is described in [DESIGN.md](DESIGN.md) and is not implemented yet.

Supported platforms: Linux x64, Linux arm64 and macOS arm64.

## Usage

Start the server:

```sh
package-cache serve --port 8980 --work-dir /tmp/package-cache
```

It listens on `127.0.0.1` only, and opens the port once it is ready, so a successful connection means that it can be used. Every run starts with an empty cache. Files left in `--work-dir` by earlier runs are not used and not deleted.

Add this to the project's `.buckconfig.local` **before the Buck2 daemon starts**:

```ini
[buck2]
default_allow_cache_upload = true

[buck2_re_client]
address = grpc://127.0.0.1:8980
tls = false
max_connections = 64
max_concurrency_per_connection = 1
grpc_keepalive_timeout_secs = 300
```

Actions use the cache only if the project's execution platform sets `remote_cache_enabled = True` and `allow_cache_uploads = True`.

Stop the server after the build:

```sh
package-cache flush --port 8980
```

This waits for running calls, prints a one-line summary and ends the server. It exits with a non-zero status if that fails. Sending `SIGTERM` to the server stops it at once instead.

## Development

```sh
buck2 build //...
buck2 test //...
e2e/run_local_e2e.sh "$(buck2 build //package_cache:package_cache --show-full-simple-output)"
```
