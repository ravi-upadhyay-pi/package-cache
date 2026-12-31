# `reapi-cache` Design

## 1. Interface & Requirements

A build tool (such as Weld) runs build steps called **`action`s**, each identified by an **`action_hash`**. Every `action` reads and writes two REAPI v2 object types (many `blob`s and one `action_result` per `action`):

1. **`blob`** — opaque bytes addressed by SHA-256 **`blob_hash`** (with byte length `size`). A `blob` stores either:
   - one output file (or `stdout` / `stderr`), or
   - a `Tree` protobuf describing an output directory's structure (file `blob_hash`es only, not file bytes — a directory with $N$ files produces $N$ file `blob`s plus $1$ `Tree` `blob`).
2. **`action_result`** — a 1–5 KiB protobuf addressed by `action_hash` listing an `action`'s outputs.

### REAPI Structures Used

- `ActionResult { output_files: [(path, blob_hash)], output_directories: [(path, tree_blob_hash)], stdout_digest?: blob_hash, stderr_digest?: blob_hash }`
- `Tree { root: Directory, children: [Directory] }` — `root` is the top directory; `children` is a flat list of all descendant `Directory` values embedded inline in the same `blob`.
- `Directory { files: [(name, blob_hash)], directories: [(name, sha256(Directory))] }` — `files` point to file `blob`s; `directories` hold hash pointers resolved against `Tree.children`.

Two REAPI/client invariants govern correctness:
- Clients populate `output_directories` via `tree_blob_hash` (`tree_digest`) and leave `root_directory_digest = None`. Standalone `Directory` `blob`s do not occur for outputs.
- Clients download output `blob`s lazily after an `action_result` hit. If any referenced output file, `stdout_digest`, or `stderr_digest` returns `NOT_FOUND`, the build aborts or fails the action; if a `Tree` returns `NOT_FOUND`, the action fails. `reapi-cache` must therefore never return an `action_result` whose `blob`s are missing.

### gRPC Server Interface

`reapi-cache` serves **REAPI v2 over cleartext HTTP/2 gRPC** (`h2c`, no TLS) on `127.0.0.1`, implementing 9 RPCs across 5 services:

| Service | RPCs | Role |
|---|---|---|
| `Capabilities` | `GetCapabilities` | Advertises `SHA256`, `action_cache_update_capabilities.update_enabled`, `max_batch_total_size_bytes` $= 2\text{ MiB}$, `supported_compressors = [IDENTITY]`, and no execution capabilities (cache-only). |
| `ActionCache` (`ac`) | `GetActionResult`, `UpdateActionResult` | Read (`NOT_FOUND` on miss) or write one `action_result` by `action_hash`. |
| `ContentAddressableStorage` (`cas`) | `FindMissingBlobs`, `BatchReadBlobs`, `BatchUpdateBlobs` | Check existence and batch read/write `blob`s with `size` $< 2\text{ MiB}$. |
| `ByteStream` | `Read`, `Write` | Stream a single `blob` with `size` $\ge 2\text{ MiB}$ (`[instance/]blobs/{hash}/{size}` and `[instance/]uploads/{uuid}/blobs/{hash}/{size}`). |
| `Admin` | `Flush` | Refuse new RPCs, wait for in-flight RPCs, persist new data (when writable), print/return the run summary, and exit. |

- `cas` and `ByteStream` requests carry only `blob_hash` (and `size`) — no path and no `action_hash`.
- `instance_name` prefixes are ignored. `QueryWriteStatus` returns `UNIMPLEMENTED`.
- `BatchReadBlobs` returns overall `OK` with per-item `NOT_FOUND` for missing `blob`s. Transient remote failures return `UNAVAILABLE` (retried by clients), never `NOT_FOUND`.
- The empty `blob` (`e3b0c442...`, `size = 0`) is always treated as present without storing or fetching bytes.
- Every uploaded `blob` is verified against its declared SHA-256 `blob_hash` before storage.
- The server loads and validates its metadata **before** binding the TCP listening port, so a successful TCP connect signals readiness. `SIGTERM` stops the server without flushing.

### Transport Implementation

Blood `v0.0.22`'s `pkg/grpc` server loop runs handlers synchronously (must not block, cannot finish calls from another thread) and caps streaming replies at 8 MiB (blocking `ByteStream.Read` for larger `blob`s). `reapi-cache` therefore reuses `pkg/grpc`'s public wire helpers (`parse_request_headers`, `Deframer`, `response_headers`, `response_trailers`) inside a blocking connection loop over `http.H2Socket.accept` with `H2Config.max_streams = 1`:
- Pre-spawn $N$ worker tasks ($N > \text{max\_connections}$, e.g. $72$ for $64$) sharing one listening socket; each accepts a connection and handles one RPC at a time with ordinary blocking I/O.
- `ByteStream.Read` writes up to the current HTTP/2 send window and waits via `poll_stream` for window updates, giving flow-control backpressure for arbitrarily large `blob`s. `ByteStream.Read` and `Write` stream directly from/to disk rather than buffering entire `blob`s in memory.

Required Weld client config (written to `.weld.local`):

```python
remote_cache(address = "grpc://127.0.0.1:8980", upload = True, tls = False)
```

### Scope

- **In scope:** Standalone REAPI v2 gRPC cache backed by a chunked remote store (initial backend: GitHub Actions Cache v2).
- **Out of scope:** Installing `weld`, writing `.weld.local`, and CI workflow wiring (owned by `setup-ci`).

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
3. `find_missing_packs(ids: [PackId]) -> Result<Set<PackId>, StoreError>` — resolves each uncached, distinct `PackId` (reusing the signed-URL cache, single-flight lookups, and a global concurrency limit of 8) and returns those whose lookup returned `404`.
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
- **`pack`** (storage unit = 1 GitHub Cache entry): concatenation of $\ge 1$ compressed `chunk`s. **`pack_size_threshold`** $= 96\text{ MiB}$ is measured **after compression**:
  - Keep adding compressed `chunk`s while total compressed size $\le$ `pack_size_threshold`; a single `chunk` $>$ `pack_size_threshold` forms a `pack` by itself. `GhaStore` uploads `pack`s $\le 32\text{ MiB}$ with a single HTTP `PUT` and splits larger `pack`s into $16\text{ MiB}$ Azure blocks (`Put Block` + `Put Block List`).
- **Read-ahead & gap-bridging `Range:` coalescing:** Reading a `blob` downloads its `chunk` via `get_range`, decompresses it, and extracts every `blob` in that `chunk` into **`blobs/`** on disk. Later reads for other `blob`s in that `chunk` read from `blobs/` with $0$ network calls. `BatchReadBlobs` coalesces sorted chunks in the same `pack` whose gap is at most `max_range_gap_bytes` (default $512\text{ KiB}$, configurable via `--max-range-gap-kib`, `0` = contiguous only) up to $8\text{ MiB}$ combined compressed bytes, slicing out only requested chunks and never decompressing skipped gap chunks.

#### Threshold Criteria

| Parameter | Default | Lower bound (too small) | Upper bound (too large) | When to adjust |
|---|---:|---|---|---|
| `chunk_size_threshold` | $2\text{ MiB}$ | More `Range:` RTTs ($\approx 40\text{ ms}$ each); bandwidth-delay product is $\sim 1\text{–}8\text{ MiB}$. | More wasted bytes on partial misses and higher `zstd` decode latency per fetch. | Let **utilization** $= \frac{\text{requested bytes}}{\text{downloaded bytes}}$. Raise ($4\text{–}8\text{ MiB}$) if `Range:` count dominates and utilization is high; lower ($0.5\text{–}1\text{ MiB}$) if utilization is low. |
| `pack_size_threshold` | $96\text{ MiB}$ | More `pack`s $\implies$ more metadata API calls (approaches $\approx 100$/min `429` limit). | Larger RAM buffer, retry cost, and LRU eviction blast radius. | Raise ($128\text{–}256\text{ MiB}$) if total compressed cache exceeds many GiB ($100+$ `pack`s). |
| `max_range_gap_bytes` | $512\text{ KiB}$ | More `Range:` RTTs when requested chunks sit across small gaps. | Downloads more skipped bytes between needed chunks. | Pass `--max-range-gap-kib 0` for strictly contiguous coalescing, or tune up/down from `range` count vs bytes downloaded. |

---

### Stage 2 — `index`, Eviction Safety, Pruning & Summary *(solves P3)*

**Problem:** Resolve `action_hash` and `blob_hash`, persist writes at job end, guarantee no `action_result` points to an evicted `pack`, and bound `index` growth.

**Solution:**
- **`index`**: one `zstd`-compressed SQLite database loaded once at startup via `load_index()` ($\sim 2\text{–}3\text{ MiB}$ for $2.6\text{k}$ `action`s and $32\text{k}$ `blob`s), written fresh when a **`flush`** publishes (zero dead SQLite pages):
  - `meta(key -> value)` — stores `saved_day` (UTC day `unix / 86400` of the last published snapshot) to gate usage-only index uploads globally to at most once per cache per UTC day. The 7-day TTL therefore tracks **persisted observations**, not every access: later same-day hits can be discarded every day indefinitely unless a structural change publishes an index.
  - `ac(action_id, action_hash -> data, last_used_unix)` — inline `action_result` bytes with 32-byte raw `BLOB` `action_hash` (no redundant `UNIQUE` index; duplicates are rejected on load) loaded into memory ($0$ network calls on `GetActionResult`).
  - `action_blobs(action_id, blob_id)` (`WITHOUT ROWID`) — exact integer foreign-key edges from each `action_result` to every non-empty `blob` it needs (files, `Tree` itself, nested `Tree` files, `stdout`, and `stderr`). Required `pack_id`s are derived in memory via `cas.chunk_id -> chunks.pack_id`.
  - `packs(pack_id -> size_bytes, no_gain_live_bytes, no_gain_merge_live)` — active `pack`s (no pack TTL; pack liveness comes strictly from `action_blobs` reachability). Nullable `no_gain_live_bytes` records the `est_live_bytes` at which a solo rewrite gave no benefit; nullable `no_gain_merge_live` records the `est_live_bytes` when a pack participated in a no-benefit multi-`pack` merge (without suppressing solo rewrites).
  - `chunks(chunk_id -> pack_id, offset, length, uncompressed_len)` — compressed byte slice and original uncompressed size of each `chunk` inside its `pack`. Preserving original `uncompressed_len` keeps holes in mixed `chunk`s valid across reloads and exposes dead bytes without extra columns.
  - `cas(blob_id, blob_hash -> chunk_id, offset_in_chunk, length, package_dir, observed)` — 32-byte raw `BLOB` `blob_hash` (no redundant `UNIQUE` index; duplicates are rejected on load), byte slice inside its `chunk`, its minimal `package_dir` placement hint so maintenance never needs remote `Tree` reads, and a sticky `observed` boolean (`0`/`1`).
- **On-demand eviction validation (instead of validating the whole `index` at startup):**
  - Startup only downloads and decodes the `index` before binding the port.
  - Before `GetActionResult` returns a hit from the `index`, it derives that result's `pack_id`s from `action_blobs` in memory and validates only those `pack_id`s via `find_missing_packs`, outside all locks. Missing packs are evicted along with every `ac` row that references a removed `blob`; transient errors return `UNAVAILABLE`.
  - Same-run `action_result`s in memory are validated against their referenced blobs (expanding `Tree` blobs when needed) and their candidate remote `pack_ids`, so a newly recorded result relying on missing or evicted data is never served.
  - `FindMissingBlobs` batches only the distinct remote `pack_ids` needed for the requested non-local digests, validates them through the same helper, and evicts missing packs so the client re-uploads them.
- **RPC paths:**
  - `GetActionResult(h)`: check new in-memory results and `ac`, validating derived required packs on demand (outside locks). On hit, set `ac.last_used_unix = now`. On miss, return `NOT_FOUND`; on transient lookup failure, return `UNAVAILABLE`.
  - `UpdateActionResult(h, bytes)`: upsert into in-memory `ac` with `last_used_unix = now`.
  - `FindMissingBlobs([h₁..hₖ])`: skip empty `blob`s, `staging/`, and fetched `blobs/`; validate distinct candidate remote `pack_ids` via `find_missing_packs` (evicting missing packs) before answering from the in-memory `index`.
  - `BatchReadBlobs` / `ByteStream.Read`: check empty `blob`, `staging/`, and `blobs/`; on miss, look up `cas` $\to$ `chunks`, call `get_range`, decompress into `blobs/` (skipping holes left by pruned `blob`s), return bytes.
  - `BatchUpdateBlobs` / `ByteStream.Write`: verify SHA-256 and write raw bytes to `staging/`. **Read-only runs still store writes in `staging/`** (and `ac` in memory) so a build $\to$ clean $\to$ rebuild within one job stays consistent; read-only mode gates **only** `flush` (and CI may disable `default_allow_cache_upload` on PRs to avoid unnecessary uploads).
  - **`flush` (`Admin.Flush`):** refuse new RPCs and wait for in-flight RPCs. When writable (and `index` loaded cleanly):
    1. Decode each new `action_result` and any referenced `Tree` `blob`s.
    2. Validate only the remote `pack_id`s relied upon by persistable new `action_result`s (every output empty, staged, or indexed — never fetched-only after eviction), skipping known incomplete actions and unreferenced orphans so a good staged copy is uploaded instead of discarded.
    3. Group remaining staged `blob`s referenced by persistable new `action_result`s into `chunk`s and `pack`s, upload each via `put_pack`, and insert `packs`, `chunks`, `cas` (with `package_dir`) rows.
    4. For each new `action_result`, resolve its non-empty `blob_hash`es from its already-decoded outputs. Skip any `action_result` if any referenced non-empty `blob_hash` is absent from `cas`.
    5. Prune `index` (always eligible on writable runs, independently of the daily usage gate): delete any `ac` row with `now - last_used_unix > 7 days`, then if total `ac` bytes still exceed $32\text{ MiB}$ uncompressed, evict lowest `last_used_unix` `ac` rows until $\le 32\text{ MiB}$. Perform exact reachability GC from surviving `action_blobs`: drop unreferenced `cas` rows (leaving holes in mixed `chunk`s while keeping `chunks.uncompressed_len`), drop wholly dead `chunk`s, and drop empty `pack`s. Dead bytes in dropped `chunk`s (`size_bytes - sum(surviving chunk.length)`) and holes in mixed `chunk`s (scaled from `live_uncomp / uncompressed_len`) remain visible after reload.
    6. Write fresh `index` with dense sorted `action_id`/`blob_id` values and upload via `save_index` only if the `index` changed structurally or usage was refreshed on a newer UTC day than `meta.saved_day`.
- **Run summary:** Returned by `Admin.Flush` and printed once: `ac` hits/misses/not saved, `cas` disk/network hits/misses/stored, active/uploaded/combined/evicted `pack` count, metadata API calls, `Range:` calls, bytes served/downloaded/uploaded (`bytes_uploaded` counts finalized uploads only), compaction bytes downloaded/uploaded (including zero-benefit attempts; excluded from demand utilization), compressed `index` bytes loaded/saved, demand `chunk` utilization (unique full uncompressed `blob`s touched from demand-unpacked `chunk`s divided by bytes unpacked for demand reads; internal `Tree` and `compaction` reads are excluded), cumulative validation wait time across calls (accumulated in nanoseconds, converted once at `flush`), startup/`flush` durations, and peak RSS (`std.perf.peak_rss_bytes()` when available).

---

### Stage 3 — Single-Flight `chunk` Deduplication *(solves P4)*

**Problem:** Concurrent RPCs requesting `blob`s in the same `chunk` miss `blobs/` simultaneously and issue duplicate `get_range` calls.

**Solution:** Track `in_flight_chunks` keyed by `ChunkId` with unique claim IDs and `WaitFlag` waiters (never holding mutexes across I/O or waits). The first request claims the `chunk`(s) (coalescing nearby chunks in `BatchReadBlobs`), fetches and unpacks them into `blobs/`, and wakes waiters; concurrent single-chunk or overlapping multi-chunk requests wait for in-flight claims rather than issuing duplicate `get_range` calls.

---

### Stage 4 — `package_dir` `chunk` Grouping *(solves P5)*

**Problem:** Without an ordering rule, `flush` packs `blob`s in the order writes arrived. Parallel builds interleave writes from unrelated targets, placing unrelated `blob`s into one `chunk` (lowering utilization) and splitting one target's `blob`s across multiple `chunk`s (more `Range:` calls). `cas` requests carry only `blob_hash`, giving no grouping signal on their own.

**Solution:**
- **Hash $\to$ path recovery (at `flush`):** Decode each new `action_result` and each referenced `Tree` `blob` using `bproto`-generated decoders (`ActionResult.decode`, `Tree.decode`) — reusing the same decode pass that resolves `action_blobs` — to map each `blob_hash` $\to$ `(package_dir, action_id)`:
  - `package_dir` is stripped from a canonical Weld, Buck2, or Bazel output path:
    - Weld: `weld-out/gen/<cfg_hash8>/<repo_hash8>/<depth>/<pkg...>/<target>/<short_path>` $\to$ `<repo_hash8>/<pkg...>` (or `<repo_hash8>` for `0/_root`).
    - Buck2: `buck-out/<iso>/<gen|art>/<cell>/[<16-hex-cfg>/]<pkg...>/__<target>__/<file>` $\to$ `<cell>/<pkg...>` (or `<cell>`).
    - Bazel: `bazel-out/<cfg>/bin/[external/<repo>/]<pkg...>/<file>` $\to$ `<repo>/<pkg...>`, `<repo>`, or `<pkg...>`.
  - Every file `blob_hash` in `Tree.root.files` and `Tree.children[*].files` inherits its directory entry's `(package_dir, action_id)`.
  - `Tree` blobs themselves use `TREE_PACKAGE_DIR = ":trees"` (which cannot collide with real Weld, Buck2, or Bazel package paths) so tree metadata packs separately from regular output files.
  - `stdout_digest` and `stderr_digest` inherit the action's first `output_file` or `output_directory` `package_dir` (falling back to `"_misc"` only when neither exists).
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

### Stage 5 — Dead-Space-Reclaiming & Small-`pack` `compaction` *(solves P6)*

**Problem:** Incremental `main` pushes append small `pack`s ($< 8\text{ MiB}$), growing the live `pack` count, and pruning `action_result`s leaves wholly dead `chunk`s and holes inside mixed `chunk`s.

**Solution:**
- At `flush` (after Stage 2 exact index GC, independently of the daily usage gate):
  - For each `pack`, derive `transfer_bytes` (sum of surviving `chunk.length`), `est_live_bytes` (sum of overflow-safe `chunk.length * live_uncomp / uncompressed_len`, floored so real holes keep `est_dead_bytes >= 1`), and `est_dead_bytes = size_bytes - est_live_bytes`. Wholly dead `chunk`s were already removed by GC and are never downloaded.
  - Eligible `pack`s have `0 < transfer_bytes <= 96 MiB` and either `size_bytes < 8 MiB` or `est_dead_bytes > 0`.
  - Sort eligible `pack`s once with fresh merge candidates first: clean-backlog mode (`dirty_count == 0`) uses `(is_fresh_merge DESC, transfer_bytes ASC, est_live_bytes ASC, est_dead_bytes DESC, pack_id ASC)` so a high-transfer low-live `pack` cannot block feasible clean-backlog pairs; dirty-seeded fills retain `(is_fresh_merge DESC, est_live_bytes ASC, est_dead_bytes DESC, pack_id ASC)`. Because `est_live_bytes <= transfer_bytes` per `pack`, bounding `transfer_bytes <= 96 MiB` bounds estimated live bytes too. A dirty `pack` is solo-eligible unless `no_gain_live_bytes` is `Some(prev)` with `est_live_bytes >= prev`. If any solo-eligible dirty `pack` exists, seed the batch with `Clock.now() % dirty_count` so transient failures cannot monopolize selection across runs; otherwise run only when clean small `pack`s exceed 8.
  - Multi-`pack` batches require at least one fresh merge candidate (`no_gain_merge_live` is `None` or `est_live_bytes < prev`) so unchanged failed merges never reform; the fill loop breaks before marked candidates if none is fresh, leaving a solo-eligible dirty seed to run solo.
  - Marked no-gain `pack`s remain eligible to be absorbed in multi-`pack` merges with fresh candidates and become solo-eligible again automatically once more bytes die (`est_live_bytes < prev`).
  - Add more eligible `pack`s from the same sorted list while `selected <= 16` and `transfer_bytes <= 96 MiB`.
  - Collect live `blob`s strictly from the in-memory `index` (`action_blobs`, `cas.package_dir`, `cas.observed`) — **zero remote `Tree` reads**. Unneeded blobs in holey chunks are discarded per group immediately, blobs `>= 2 MiB` spill to `blobs/`, and in-memory buffering is capped at `128 MiB`.
  - Compress and verify outputs before uploading: if any draft exceeds `96 MiB` or draft count exceeds input count (rejecting `1 -> 2`), treat as deterministic no-benefit (`.None`). A single-`pack` rewrite commits only if `output_bytes < old_size_bytes` (otherwise records `no_gain_live_bytes` once); multi-`pack` merges commit if `drafts.len() < selected.len() || output_bytes < old_size_bytes` (otherwise records `no_gain_merge_live` on participants without marking solo rewrites).
  - Upload via `put_pack` and call `replace_packs` (preserving `package_dir` and `observed`; `action_blobs` stays valid without rewriting `ac`). A `put_pack` or read failure during compaction aborts only compaction and leaves the old `pack`s intact so the rest of `flush` still succeeds.
  - Limits: dirty `pack`s whose live surviving `chunk`s exceed `96 MiB` are skipped; a solo dirty `pack` whose rewrite does not shrink bytes (or expands past `96 MiB`) saves `no_gain_live_bytes` once and stops retrying solo until more bytes die or a fresh multi-`pack` merge absorbs it; fully live `>= 8 MiB` `pack`s are untouched.

---

### Stage 6 — Observed-Blob Separation in `compaction`

**Problem:** `compaction` mixes read `blob`s with never-read `blob`s in the same `chunk`.

**Solution:** Record a sticky `observed` boolean per `cas` row (indexed-only, writable runs when already publishing, never affects liveness). During Stage 5 `compaction`, pack `observed` `blob`s separately from unobserved `blob`s, using Stage 4's package/action order within both groups.

---

## 5. Failure Modes

| Failure | Behavior |
|---|---|
| `load_index` returns `Ok(None)` (cold repo) or corrupt SQLite/zstd | Start with empty `index`; allow `save_index` on `flush`. |
| `load_index` returns `Err(Unavailable)` (transient outage) | Start with empty `index`; **disable `save_index`** on `flush` so a healthy remote `index` is never overwritten. |
| `pack` evicted (`404`) before first lookup | `GetActionResult` and `FindMissingBlobs` validate only the needed `pack_id`s on demand, remove missing `pack`s and referencing `ac` rows, and let the client rebuild or re-upload cleanly. |
| `pack` evicted (`404`) after validation | Rare race if a concurrent job exhausts the $10\text{ GiB}$ quota mid-build. Drop the `pack` locally and return `NOT_FOUND`; the client may abort if it already accepted the `ac` hit. |
| Signed Azure URL expires (`403`) | `GhaStore.get_range` refreshes the signed URL once via the metadata API and retries the `Range:` GET. |
| GitHub metadata API `429` or transient 5xx | `GhaStore` retries with backoff (up to 50s on `429`). Unrecovered failures return gRPC `UNAVAILABLE` (retried by clients). |
| Daemon crashes or receives `SIGTERM` before `flush` | Previous remote `index` remains intact and uncorrupted; uncommitted `staging/` writes are lost. |
| `put_pack` finds its key already taken | `PackId` is the SHA-256 of the `pack`, so an existing `pack` has the same bytes and is used. If `find_missing_packs` says that it was reserved but never uploaded, `flush` fails and no `index` refers to it. |
| `chunk` does not match its hashes or size | Drop the `pack` locally, as if it had been evicted. |
| Concurrent `main` jobs flush simultaneously | `save_index` is last-writer-wins; the losing job's `pack`s become unreferenced and expire via GitHub's 7-day LRU. Use a workflow `concurrency` group on `main` to avoid wasted flushes. |
| `Admin.Flush` fails (e.g. upload error) | `reapi-cache flush` prints the error and exits non-zero; the CI `post` hook emits a warning rather than failing a passing build. |

---

## 6. Known Limits & Alternatives Considered

- **Memory ceiling per `pack`:** Each `pack` is currently buffered in memory during `put_pack`, bounding a single `blob` by runner RAM ($\sim 1\text{ GiB}$ safely on $16\text{ GiB}$ runners) rather than GitHub's $10\text{ GiB}$ quota. Streaming `put_pack` directly from disk removes this if ever needed.
- **Read-only PR runs:** PR runs do not call `save_index`, so only `main` runs refresh `last_used_unix` in the remote `index`. Whether GitHub's own 7-day timer is refreshed by a metadata lookup alone (without downloading bytes) is unverified.
- **Inline `action_result`s:** All `action_result`s are stored inline in `ac`. Spilling entries $> 16\text{ KiB}$ to `chunk`s is deferred unless `index` grows past $\sim 20\text{–}30\text{ MiB}$.
- **Metadata lookup ceiling:** On-demand validation skips unrequested `pack`s and caches signed URLs, running sequentially per RPC with a global cap of 8 concurrent pack lookups across all RPCs (a single cold batch referencing many distinct uncached `pack`s therefore pays sequential metadata RTTs once before their URLs are cached). Stage 5 `compaction` bounds small `pack`s to $\le 8$, keeping total `pack`s small (typically $\sim 15\text{–}25$); a multi-GiB cache should raise `pack_size_threshold` to stay well below GitHub's $\approx 100$/min limit.
- **Why not `bazel-remote` in front of an HTTP proxy?** Adds a second binary/daemon, duplicates every `blob` on local disk, and defaults to per-`blob` `/cas.v2` zstd framing.
- **Why not `pkg/grpc`'s built-in server?** Synchronous non-blocking handlers cannot wait on `get_range` without stalling other calls on the connection, and server streaming is capped at $8\text{ MiB}$.
- **Gap-bridging `Range:` coalescing:** Implemented inside `BatchReadBlobs` (default `512 KiB` gap bridged via `--max-range-gap-kib`, capped at `8 MiB` total range). Skipped gap chunks are sliced around and never decompressed.
