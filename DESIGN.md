# `package-cache` Design

## 1. Interface & Requirements

A build tool (such as Buck2) runs build steps called **`action`s**, each identified by an **`action_hash`**. Every `action` reads and writes two REAPI v2 object types (many `blob`s and one `action_result` per `action`):

1. **`blob`** — opaque bytes addressed by SHA-256 **`blob_hash`** (with byte length `size`). A `blob` stores either:
   - one output file (or `stdout` / `stderr`), or
   - a `Tree` protobuf describing an output directory's structure (file `blob_hash`es only, not file bytes — a directory with $N$ files produces $N$ file `blob`s plus $1$ `Tree` `blob`).
2. **`action_result`** — a 1–5 KiB protobuf addressed by `action_hash` listing an `action`'s outputs.

### REAPI Structures Used

- `ActionResult { output_files: [(path, blob_hash)], output_directories: [(path, tree_blob_hash)], stdout_digest?: blob_hash, stderr_digest?: blob_hash }`
- `Tree { root: Directory, children: [Directory] }` — `root` is the top directory; `children` is a flat list of all descendant `Directory` values embedded inline in the same `blob`.
- `Directory { files: [(name, blob_hash)], directories: [(name, sha256(Directory))] }` — `files` point to file `blob`s; `directories` hold hash pointers resolved against `Tree.children`.

Two REAPI/Buck2 invariants govern correctness:
- Buck2 populates `output_directories` via `tree_blob_hash` (`tree_digest`) and leaves `root_directory_digest = None`. Standalone `Directory` `blob`s do not occur for outputs.
- Buck2 downloads most output `blob`s lazily after an `action_result` hit. If any referenced output file, `stdout_digest`, or `stderr_digest` returns `NOT_FOUND`, Buck2 aborts the build as unrecoverable (exit 2); if a `Tree` returns `NOT_FOUND`, the action fails. `package-cache` must therefore never return an `action_result` whose `blob`s are missing.

### gRPC Server Interface

`package-cache` serves **REAPI v2 over cleartext HTTP/2 gRPC** (`h2c`, no TLS) on `127.0.0.1`, implementing 9 RPCs across 5 services:

| Service | RPCs | Role |
|---|---|---|
| `Capabilities` | `GetCapabilities` | Advertises `SHA256`, `action_cache_update_capabilities.update_enabled`, `max_batch_total_size_bytes` $= 2\text{ MiB}$, `supported_compressors = [IDENTITY]`, and no execution capabilities (cache-only). |
| `ActionCache` (`ac`) | `GetActionResult`, `UpdateActionResult` | Read (`NOT_FOUND` on miss) or write one `action_result` by `action_hash`. |
| `ContentAddressableStorage` (`cas`) | `FindMissingBlobs`, `BatchReadBlobs`, `BatchUpdateBlobs` | Check existence and batch read/write `blob`s with `size` $< 2\text{ MiB}$. |
| `ByteStream` | `Read`, `Write` | Stream a single `blob` with `size` $\ge 2\text{ MiB}$ (`[instance/]blobs/{hash}/{size}` and `[instance/]uploads/{uuid}/blobs/{hash}/{size}`). |
| `Admin` | `Flush` | Refuse new RPCs, wait for in-flight RPCs, persist new data (when writable), print/return the run summary, and exit. |

- `cas` and `ByteStream` requests carry only `blob_hash` (and `size`) — no path and no `action_hash`.
- `instance_name` prefixes are ignored. `QueryWriteStatus` is not called by Buck2 and returns `UNIMPLEMENTED`.
- `BatchReadBlobs` returns overall `OK` with per-item `NOT_FOUND` for missing `blob`s. Transient remote failures return `UNAVAILABLE` (retried by Buck2 up to 5 times), never `NOT_FOUND`.
- The empty `blob` (`e3b0c442...`, `size = 0`) is always treated as present without storing or fetching bytes.
- Every uploaded `blob` is verified against its declared SHA-256 `blob_hash` before storage.
- The server loads and validates its metadata **before** binding the TCP listening port, so a successful TCP connect signals readiness. `SIGTERM` stops the server without flushing.

### Transport Implementation

Blood `v0.0.22`'s `pkg/grpc` server loop runs handlers synchronously (must not block, cannot finish calls from another thread) and caps streaming replies at 8 MiB (blocking `ByteStream.Read` for larger `blob`s). `package-cache` therefore reuses `pkg/grpc`'s public wire helpers (`parse_request_headers`, `Deframer`, `response_headers`, `response_trailers`) inside a blocking connection loop over `http.H2Socket.accept` with `H2Config.max_streams = 1`:
- Pre-spawn $N$ worker tasks ($N > \text{max\_connections}$, e.g. $72$ for $64$) sharing one listening socket; each accepts a connection and handles one RPC at a time with ordinary blocking I/O.
- `ByteStream.Read` writes up to the current HTTP/2 send window and waits via `poll_stream` for window updates, giving flow-control backpressure for arbitrarily large `blob`s. `ByteStream.Read` and `Write` stream directly from/to disk rather than buffering entire `blob`s in memory.

Required Buck2 client config (must be written to `.buckconfig.local` before the Buck2 daemon starts):

```ini
[buck2_re_client]
address = grpc://127.0.0.1:8980
tls = false
max_connections = 64
max_concurrency_per_connection = 1
grpc_keepalive_timeout_secs = 300
```

`max_concurrency_per_connection = 1` gives parallelism across connections (default is $100$); `grpc_keepalive_timeout_secs = 300` prevents Buck2's default 30s ping / 10s timeout from dropping a connection waiting on a 50s remote retry.

### Scope

- **In scope:** Standalone REAPI v2 gRPC cache backed by a chunked remote store (initial backend: GitHub Actions Cache v2).
- **Out of scope:** Installing `buck2`, writing `.buckconfig.local`, and CI workflow wiring (owned by `setup-ci`).

---

## 2. Constraints & Problems

| Side | Measured / Documented Properties |
|---|---|
| **REAPI workload** (`rules-rolldown`) | $2{,}638$ `action`s; $32{,}262$ `blob`s ($850\text{ MiB}$): $72.8\% \le 1\text{ KiB}$, $97.6\% \le 32\text{ KiB}$, $0.3\% > 2\text{ MiB}$ ($67.2\%$ of bytes). Concurrent RPCs across up to $64$ connections. Incremental builds read a subset of `blob`s. |
| **GitHub Actions Cache v2** | Metadata API (lookup / create / finalize) rate-limits at $\approx 100$ calls/min (HTTP `429`, 50s wait). Keys are **immutable** (no overwrite). Object bytes reside in Azure Blob Storage behind signed URLs and support HTTP `Range:` reads with $0$ metadata calls. Repo quota is $10\text{ GiB}$ with 7-day LRU eviction (`404`). |

**Problems to solve:**
- **P1 (API call limit):** Storing $32\text{k}$ `blob`s as $32\text{k}$ cache entries triggers HTTP `429`.
- **P2 (Transfer granularity):** One `Range:` read per $4\text{ KiB}$ `blob` causes $\sim 15\text{k}$ round trips; downloading a $32\text{ MiB}$ object for one $4\text{ KiB}$ `blob` wastes $99.9\%$ of transferred bytes.
- **P3 (Addressing, eviction safety & growth):** Map every `action_hash` and `blob_hash` to bytes inside shared objects, persist writes at job end, never serve an `action_result` whose backing object was evicted, and bound lookup-table growth over time.
- **P4 (Concurrency):** Concurrent RPCs requesting `blob`s in the same shared download unit trigger duplicate downloads unless deduplicated.
- **P5 (Locality):** Shared download units waste bandwidth unless their `blob`s are needed by the same build.
- **P6 (Accumulation of small objects):** Immutable writes append new objects on every `main` push, accumulating small objects and unreferenced `blob`s until LRU eviction.

---

## 3. Storage Layer: `GhaStore`

All GitHub Actions Cache v2 and Azure Blob HTTP logic lives in `gha_store.blood` behind 5 operations over two remote object kinds: the latest metadata snapshot (**`index`**) and immutable binary objects (**`pack`s**, keyed by `PackId`):

1. `load_index() -> Result<Option<Vec<u8>>, StoreError>` — fetches the newest saved `index` via `restore_keys` prefix lookup. Returns `Ok(None)` when absent; `Err(Unavailable)` on transient failure.
2. `save_index(bytes)` — uploads a new `index` under `<prefix>-index-<run_id>-<hash>` to satisfy key immutability.
3. `find_missing_packs(ids: [PackId]) -> Result<Set<PackId>, StoreError>` — resolves each `PackId` with bounded concurrency (pre-warming the signed-URL cache) and returns those whose lookup returned `404`.
4. `put_pack(pack_id, bytes)` — uploads one immutable `pack`. Uses one HTTP `PUT` (`Put Blob`) for $\le 32\text{ MiB}$; splits $> 32\text{ MiB}$ payloads over the wire into $16\text{ MiB}$ Azure blocks (`Put Block` + `Put Block List`).
5. `get_range(pack_id, offset, length) -> Result<Option<Vec<u8>>, StoreError>` — fetches bytes `[offset, offset + length)` via HTTP `Range:`. Internally caches each `pack`'s signed URL ($\le 1$ metadata call per `pack` per job), deduplicates concurrent URL lookups, refreshes expired `403` URLs, strips SAS query strings from error logs, and returns `Ok(None)` on `404`.

---

## 4. Stepwise Design

All compression uses Blood's built-in `std.compress.zstd` (measured at $236\text{ MB/s}$ compress / $1{,}177\text{ MB/s}$ decompress and $21.5\%$ ratio on text; $158\text{ MB/s}$ / $787\text{ MB/s}$ and $46.8\%$ on ELF binaries; $6{,}140\text{ MB/s}$ / $8{,}900\text{ MB/s}$ with $\le 61$ bytes overhead on incompressible $2\text{ MiB}$ inputs). Because incompressible data does not expand, no per-`chunk` codec flag is needed.

### Stage 1 — `chunk` and `pack` Layout *(solves P1, P2)*

**Problem:** Reduce $32\text{k}$ uploads to $\sim 15\text{–}30$ cache entries while avoiding both per-`blob` RTT overhead and full-object over-fetching.

**Solution:**
- **`chunk`** (compression and transfer unit): `zstd`-compressed concatenation of $\ge 1$ `blob`s. **`chunk_size_threshold`** $= 2\text{ MiB}$ is measured **before compression** (matching `max_batch_total_size_bytes`, so `size` $\ge 2\text{ MiB}$ unifies "large `blob`", "standalone `chunk`", and "`ByteStream`"):
  - Keep adding raw `blob`s while total uncompressed size $<$ `chunk_size_threshold`; when the next `blob` would reach or exceed it, close the non-empty `chunk`, concatenate its `blob`s, and run `zstd` **once** (not streamed per `blob`). Any single `blob` with `size` $\ge$ `chunk_size_threshold` forms a `chunk` by itself (no upper cap).
- **`pack`** (storage unit = 1 GitHub Cache entry): concatenation of $\ge 1$ compressed `chunk`s. **`pack_size_threshold`** $= 32\text{ MiB}$ is measured **after compression**:
  - Keep adding compressed `chunk`s while total compressed size $\le$ `pack_size_threshold`; a single `chunk` $>$ `pack_size_threshold` forms a `pack` by itself (matching `GhaStore`'s $32\text{ MiB}$ single-shot `PUT` boundary; bounded by runner RAM and the $10\text{ GiB}$ repo quota).
- **Read-ahead:** Reading a `blob` downloads its `chunk` via one `get_range` call, decompresses it, and extracts every `blob` in that `chunk` into **`blobs/`** on disk. Later reads for other `blob`s in that `chunk` read from `blobs/` with $0$ network calls.

#### Threshold Criteria

| Parameter | Default | Lower bound (too small) | Upper bound (too large) | When to adjust |
|---|---:|---|---|---|
| `chunk_size_threshold` | $2\text{ MiB}$ | More `Range:` RTTs ($\approx 40\text{ ms}$ each); bandwidth-delay product is $\sim 1\text{–}8\text{ MiB}$. | More wasted bytes on partial misses and higher `zstd` decode latency per fetch. | Let **utilization** $= \frac{\text{requested bytes}}{\text{downloaded bytes}}$. Raise ($4\text{–}8\text{ MiB}$) if `Range:` count dominates and utilization is high; lower ($0.5\text{–}1\text{ MiB}$) if utilization is low. |
| `pack_size_threshold` | $32\text{ MiB}$ | More `pack`s $\implies$ more metadata API calls (approaches $\approx 100$/min `429` limit). | Exceeds `GhaStore`'s $32\text{ MiB}$ single-shot `PUT`; larger RAM buffer, retry cost, and LRU eviction blast radius. | Raise ($64\text{–}128\text{ MiB}$ with `GhaStore`'s single-shot limit) if total compressed cache exceeds $\sim 2\text{–}3\text{ GiB}$ ($100+$ `pack`s). |

---

### Stage 2 — `index`, Eviction Safety, Pruning & Summary *(solves P3)*

**Problem:** Resolve `action_hash` and `blob_hash`, persist writes at job end, guarantee no `action_result` points to an evicted `pack`, and bound `index` growth.

**Solution:**
- **`index`**: one `zstd`-compressed SQLite database loaded once at startup via `load_index()` ($\sim 2\text{–}3\text{ MiB}$ for $2.6\text{k}$ `action`s and $32\text{k}$ `blob`s), written fresh on every **`flush`** (zero dead SQLite pages):
  - `ac(action_hash -> bytes, pack_ids, last_used_unix)` — inline `action_result` bytes plus the set of `PackId`s holding its referenced `blob`s; loaded into memory ($0$ network calls on `GetActionResult`).
  - `packs(pack_id -> size_bytes, last_used_unix)` — active `pack`s.
  - `chunks(chunk_id -> pack_id, offset, length, uncompressed_len)` — compressed byte slice of each `chunk` inside its `pack`.
  - `cas(blob_hash -> chunk_id, offset_in_chunk, length)` — byte slice of each `blob` inside its `chunk`.
- **Startup eviction validation (before binding the port):**
  - Call `find_missing_packs` on all `pack_id`s in `packs`.
  - Delete every missing `pack_id` from `packs`, `chunks`, and `cas`, **and** delete every `ac` row whose `pack_ids` intersects the missing set.
- **RPC paths:**
  - `GetActionResult(h)`: lookup in `ac`. On hit, set `ac.last_used_unix = now` **and** refresh `packs.last_used_unix = now` for every `pack_id` in `ac.pack_ids` (keeping `ac` and `pack` clocks synchronized under lazy Buck2 downloads). On miss, return `NOT_FOUND`.
  - `UpdateActionResult(h, bytes)`: upsert into in-memory `ac` with `last_used_unix = now`.
  - `FindMissingBlobs([h₁..hₖ])`: check empty `blob`, **`staging/`** (newly written `blob`s), `blobs/`, and `cas` in memory ($0$ network calls).
  - `BatchReadBlobs` / `ByteStream.Read`: check empty `blob`, `staging/`, and `blobs/`; on miss, look up `cas` $\to$ `chunks`, call `get_range` (updating `packs.last_used_unix`), decompress into `blobs/`, return bytes.
  - `BatchUpdateBlobs` / `ByteStream.Write`: verify SHA-256 and write raw bytes to `staging/`. **Read-only runs still store writes in `staging/`** (and `ac` in memory) so a build $\to$ clean $\to$ rebuild within one job stays consistent; read-only mode gates **only** `flush` (and CI may disable `default_allow_cache_upload` on PRs to avoid unnecessary uploads).
  - **`flush` (`Admin.Flush`):** refuse new RPCs and wait for in-flight RPCs. When writable (and `index` loaded cleanly):
    1. Group staged `blob`s into `chunk`s and `pack`s, upload each via `put_pack`, and insert `packs`, `chunks`, `cas` rows.
    2. For each new `action_result`, decode its referenced `blob_hash`es (Stage 4's parser) and compute `pack_ids`. Skip any `action_result` if any referenced non-empty `blob_hash` is absent from `cas`.
    3. Prune `index`: delete any `ac` row with `now - last_used_unix > 7 days`, then if total `ac` bytes still exceed $32\text{ MiB}$ uncompressed, evict lowest `last_used_unix` `ac` rows until $\le 32\text{ MiB}$. Delete any `pack` (with its `chunks`, `cas`, and any referencing `ac` rows) with `now - last_used_unix > 7 days`.
    4. Write fresh `index` and upload via `save_index`.
- **Run summary:** Returned by `Admin.Flush` and printed once: `ac` hits/misses, `cas` disk/network hits/misses, metadata API calls, `Range:` calls, active `pack` count, bytes downloaded/uploaded, `pack`s uploaded, and `flush` duration.

---

### Stage 3 — Single-Flight `chunk` Deduplication *(solves P4)*

**Problem:** Concurrent RPCs requesting `blob`s in the same `chunk` miss `blobs/` simultaneously and issue duplicate `get_range` calls.

**Solution:** Maintain `in_flight_chunks` keyed by `ChunkId`. The first request calls `get_range` and unpacks all `blob`s of the `chunk` into `blobs/`; concurrent requests for the same `ChunkId` block on a condition variable, then read from `blobs/`.

---

### Stage 4 — `package_dir` `chunk` Grouping *(solves P5)*

**Problem:** Without an ordering rule, `flush` packs `blob`s in the order writes arrived. Parallel builds interleave writes from unrelated targets, placing unrelated `blob`s into one `chunk` (lowering utilization) and splitting one target's `blob`s across multiple `chunk`s (more `Range:` calls). `cas` requests carry only `blob_hash`, giving no grouping signal on their own.

**Solution:**
- **Hash $\to$ path recovery (at `flush`):** Decode each new `action_result` and each referenced `Tree` `blob` using `bproto`-generated decoders (`ActionResult.decode`, `Tree.decode`) — reusing the same decode pass that computes `ac.pack_ids` — to map each `blob_hash` $\to$ `(package_dir, action_id)`:
  - `package_dir` is the Buck2 package directory stripped from `path` (e.g. `buck-out/v2/gen/root/.../crates/graph/libgraph.rlib` $\to$ `crates/graph`).
  - Every file `blob_hash` in `Tree.root.files` and `Tree.children[*].files`, plus `tree_blob_hash` itself, inherits its directory entry's `(package_dir, action_id)`.
  - `stdout_digest` and `stderr_digest` inherit the `action`'s primary `package_dir`.
  - Staged `blob`s absent from all new `action_result`s map to `("_misc", 0)`.
- **Single-sort grouping:** Sort staged `blob`s lexicographically by:
  ```text
  (size >= chunk_size_threshold, package_dir, action_id, size, blob_hash)
  ```
  - Small `blob`s (`false`) sort first so a single large `blob` never prematurely splits a package's small `blob`s; large `blob`s (`true`) sort last and each forms its own `chunk`.
  - Small sibling packages (`crates/a`, `crates/b`) sit adjacent and merge into one `chunk` up to `chunk_size_threshold`.
  - Before starting a new `action_id`, if `cur_bytes > 0 && cur_bytes + action_bytes >= chunk_size_threshold`, close the current `chunk` first so no `action` with total small-`blob` size $<$ `chunk_size_threshold` is split across two `chunk`s.
  - Because `chunk`s are appended to `pack`s in `package_dir` order, a large package's `chunk`s land at contiguous byte offsets inside the `pack`.

---

### Stage 5 — Small-`pack` `compaction` *(solves P6)*

**Problem:** Incremental `main` pushes append small `pack`s ($< 8\text{ MiB}$), growing the live `pack` count (and startup `find_missing_packs` call count) and retaining outputs of pruned `action_result`s inside mixed `pack`s until 7-day eviction.

**Solution:**
- At `flush` (after Stage 2 `index` pruning), if $> 8$ `pack`s have `size_bytes` $< 8\text{ MiB}$, run **`compaction`**:
  1. Walk every surviving `action_result` in `index` (expanding `output_directories` `Tree` `blob`s via Stage 4's parser, plus `stdout_digest` and `stderr_digest`) to form the live set $L$ of referenced `blob_hash`es. If any `Tree` or `action_result` cannot be read/decoded, abort `compaction` safely without dropping data.
  2. Download each `blob` $\in L$ from those $> 8$ small `pack`s; drop `blob`s $\notin L$ (outputs of pruned `action_result`s, failed-action orphans, duplicates).
  3. Repack live `blob`s into $\le 32\text{ MiB}$ `pack`s, upload via `put_pack`, rewrite affected `ac.pack_ids` to the new `PackId`s, and delete the old small `pack`s from `packs`, `chunks`, and `cas`.

---

### Stage 6 — Read-Order Sorting in `compaction`

**Problem:** `compaction` mixes frequently-read `blob`s with never-read `blob`s in the same `chunk`.

**Solution:** Record `(hit_count, read_seq)` per `cas` row (incrementing `hit_count` and assigning a monotonic `read_seq` on `BatchReadBlobs` / `ByteStream.Read` hits). During Stage 5 `compaction`, pack `hit_count > 0` `blob`s sorted by `(size >= chunk_size_threshold, read_seq, blob_hash)`, and pack `hit_count == 0` `blob`s separately using Stage 4's sort.

---

## 5. Failure Modes

| Failure | Behavior |
|---|---|
| `load_index` returns `Ok(None)` (cold repo) or corrupt SQLite/zstd | Start with empty `index`; allow `save_index` on `flush`. |
| `load_index` returns `Err(Unavailable)` (transient outage) | Start with empty `index`; **disable `save_index`** on `flush` so a healthy remote `index` is never overwritten. |
| `pack` evicted (`404`) before startup | `find_missing_packs` removes the `pack` and every `ac` row referencing it before the port binds; Buck2 rebuilds cleanly. |
| `pack` evicted (`404`) mid-build (after startup check) | Rare race if a concurrent job exhausts the $10\text{ GiB}$ quota mid-build. Drop the `pack` locally and return `NOT_FOUND`; Buck2 may abort if it already accepted the `ac` hit. |
| Signed Azure URL expires (`403`) | `GhaStore.get_range` refreshes the signed URL once via the metadata API and retries the `Range:` GET. |
| GitHub metadata API `429` or transient 5xx | `GhaStore` retries with backoff (up to 50s on `429`). Unrecovered failures return gRPC `UNAVAILABLE` (retried by Buck2 up to 5 times). |
| Daemon crashes or receives `SIGTERM` before `flush` | Previous remote `index` remains intact and uncorrupted; uncommitted `staging/` writes are lost. |
| Concurrent `main` jobs flush simultaneously | `save_index` is last-writer-wins; the losing job's `pack`s become unreferenced and expire via GitHub's 7-day LRU. Use a workflow `concurrency` group on `main` to avoid wasted flushes. |
| `Admin.Flush` fails (e.g. upload error) | `package-cache flush` prints the error and exits non-zero; the CI `post` hook emits a warning rather than failing a passing build. |

---

## 6. Known Limits & Alternatives Considered

- **Memory ceiling per `pack`:** Each `pack` is currently buffered in memory during `put_pack`, bounding a single `blob` by runner RAM ($\sim 1\text{ GiB}$ safely on $16\text{ GiB}$ runners) rather than GitHub's $10\text{ GiB}$ quota. Streaming `put_pack` directly from disk removes this if ever needed.
- **Read-only PR runs:** PR runs do not call `save_index`, so only `main` runs refresh `last_used_unix` in the remote `index`. Whether GitHub's own 7-day timer is refreshed by a metadata lookup alone (without downloading bytes) is unverified.
- **Inline `action_result`s:** All `action_result`s are stored inline in `ac`. Spilling entries $> 16\text{ KiB}$ to `chunk`s is deferred unless `index` grows past $\sim 20\text{–}30\text{ MiB}$.
- **Startup lookup ceiling:** `find_missing_packs` makes 1 metadata call per live `pack`. Stage 5 `compaction` bounds small `pack`s to $\le 8$, keeping total `pack`s small (typically $\sim 15\text{–}25$); a multi-GiB cache should raise `pack_size_threshold` to stay well below GitHub's $\approx 100$/min limit.
- **Why not `bazel-remote` in front of an HTTP proxy?** Adds a second binary/daemon, duplicates every `blob` on local disk, and defaults to per-`blob` `/cas.v2` zstd framing.
- **Why not `pkg/grpc`'s built-in server?** Synchronous non-blocking handlers cannot wait on `get_range` without stalling other calls on the connection, and server streaming is capped at $8\text{ MiB}$.
- **Why not cross-`chunk` range coalescing inside `BatchReadBlobs`?** Buck2 batches downloads per action, which Stage 4 already co-locates in one `chunk`. Because `chunk`s are stored contiguously by `package_dir`, zero-delay coalescing can be added later if the summary shows frequent adjacent `Range:` calls.
