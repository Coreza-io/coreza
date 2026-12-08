# Backtest execution history — lossless deduplication for every node and compressed chunks

## Scope and motivation

Target: dev. Reviewed baseline `7ed798a6332dd1abe72a26c2c5409c8c4fda3cc0` (PR #1021). Follow-up to [ingestion optimization](backtest-history-ingestion-throughput-optimization.md), [writer hardening](backtest-history-writer-hardening.md) and [lifecycle recovery](backtest-history-lifecycle-recovery-and-validation.md).

User requirement: optimize repeated data for **every node**, not just Rolling Window. Apply the optimization at the persisted backtest-history boundary, not in trading logic. A node's output must remain identical when accessed via expressions, in strategy execution and when inspected in the history UI. Keep full history including warm-up, per-symbol events, node outcomes, execution order, timing, variable inputs and errors. No truncation, lossy rounding, removal of latest, shrinking windows, skipping unchanged nodes or changing indicator/portfolio behavior.

This is a plan only. No runtime, database, storage or frontend changes applied.

## 1. Evidence and targets

Successful comparable fixture: SNPS/CDNS, 7,488 strategy timestamps + 21 warm-up timestamps, 15,018 symbol events, 190,540 observed node invocations. Latest successful baseline: 125,559,095 encoded bytes (~119.74 MiB), all 15,018 acknowledged, 184.22 s after initialization, 181.24 s write attempts, 156.05 s producer wait. Earlier successful writer run 125,582,487 bytes (~119.76 MiB), 88.81 s. Logging OFF previously 5.30 s. Profile d (4 MiB / actual admission) failed during database timeouts and broader Supabase endpoint degradation, only 515 rows persisted; do not compare its partial bytes/runtime with complete runs.

| Node | Observed executions | Cumulative bytes (successful baseline) | Approx bytes/execution |
|---|---:|---:|---:|
| GetSNPSData | 15018 | 18749226 | 1248 |
| GetCDNSData | 15018 | 18781529 | 1251 |
| RollingWindow | 15018 | 15717175 | 1047 |
| SpreadWindow | 7505 | 6426219 | 856 |
| ReverseSpreadWindow | 7501 | 4626971 | 617 |
| UpdatePortfolio | 7488 | 4955191 | 662 |
| GetPosition | 7488 | 4456789 | 595 |
| OnBar | 15018 | 4129524 | 275 |
| Bollinger Bands | 7501 | 3839507 | 512 |
| All observed node snapshots | 190540 | 88962591 | 467 |

The three biggest window nodes contribute 53,247,930 bytes (~50.78 MiB), ~59.9% of observed node bytes and ~42.4% of encoded row bytes. Cumulative observation bytes are not physical disk size, nor necessarily all persisted node bytes (last result per node per event). Exact duplication and savings need measurement. Runtime RollingWindow uses a bounded ring buffer, and rollingWindowHelpers.ts returns newest-first window plus latest=window[0]. Full five-candle window therefore serializes six candle objects (five unique within that output). Adjacent windows overlap; both Get nodes are called on every symbol event, so one may be unchanged on the other symbol's event. Do not assume candle identity from timestamps alone, since corrections, consolidators, price adjustments and derived spread bars may have distinct values.

## 2. Architecture decision: universal lossless codec, not node-specific runtime changes

Current boundary:
- coreza-backend/src/backtest/session/BacktestBarHistory.ts: BacktestBarCapture.observe validates/stringifies and parses public node result, preserving immutable snapshot and last result per node; result() builds the public result; record() assigns deterministic row ID/scope and hands to writer.
- BacktestHistoryWriter.ts: bounded FIFO, lease-fenced RPC, retry/acknowledgment/clear safety.
- src/hooks/useExecutionHistory.ts: summary queries exclude result; details fetch workflow_runs.select("*"), cache and publish selected execution; graph/version resolution separate.
- supabase/migrations/20261207061717_batch_clear_run_history.sql: parent-locked terminal clear in batches, clears parent result. Lease/fence migrations also govern lifecycle.

Proposed:
```text
Compiled VM / Dynamic engine (unchanged)
 -> observation-time immutable public snapshots (unchanged)
 -> logical history event with same ID, metadata and result
 -> versioned generic lossless codec
      structural value dictionary + optional repeated-output references
      optional node-specific encoding hints, never a different semantic contract
 -> bounded chunk encoder + compression
 -> fenced durable persistence + searchable index/manifest
 -> on-demand decode -> original WorkflowExecutionResult -> existing history UI
```

Implement one generic encoder/decoder for all JSON-compatible public node outputs; node type/name is not the basis for correctness. Generic fallback handles new/custom nodes without requiring a new codec. Prefer chunk-local dictionaries initially: bounded memory, independent decoding, no dependencies on earlier chunks, no cross-user/tenant/run sharing, simple deletion/retry. Run-wide dictionaries or persistent content-addressed values only if measured extra benefit warrants ownership, lookup, reference counting and lifecycle complexity. Do not introduce a separate SQL row per candle or dictionary entry by default; that could increase the current insert bottleneck.

### Format v1 candidate

Use a closed, tagged representation of JSON (for example scalar, array of child IDs, object of key/value IDs, and references to interned entries). Encode user objects structurally, not by injecting a magic "$ref" key into arbitrary user JSON. Intern repeated immutable subtrees and/or repeated full node outputs only when encoding overhead is less than the saved bytes. Intern strings/keys selectively, preserve types, values, array order, object key semantics (including special keys), nulls and exact finite number representations as required by current persisted JSON contract. Canonical fingerprint may accelerate lookup, but equality must be verified on collision; never identify by nodeId, symbol/time, mutable object identity or hash alone. Stable insertion order and deterministic encoding for retries. Avoid repeated canonicalization/hash of every tiny primitive if overhead dominates. Compare simple gzip-only chunks against dictionary+gzip; general compression may already remove most duplication. Use bounded candidate tracking, maximum dictionary entries/bytes/depth and raw representation when interning is not beneficial. Define explicit malformed-reference, cycle, version and length validation. No arbitrary executable decoder behavior.

Example, conceptual only:
```json
{
  "version": 1,
  "values": {
    "c1": {"time":"T1","open":100,"high":102,"low":99,"close":101,"volume":2000},
    "c2": {"time":"T2","open":101,"high":103,"low":100,"close":102,"volume":2500}
  },
  "events": [
    {"node":"GetSNPSData","windowRefs":["c2","c1"],"latestRef":"c2"}
  ]
}
```
Actual format retains every field and node envelope. Decoder reconstructs window and latest as original JSON values. No references escape chunk. JSON semantics match current serialized snapshots, including Date-to-ISO, absent undefined object keys and null array elements; no resurrection of runtime-only control fields or invalid payloads. Compare old/new canonical JSON with safe prototype handling. No new backward-compatibility guarantee for an experimental format, but existing persisted history must remain readable or have an explicit separately approved migration/retention decision; do not silently discard it.

## 3. Coverage for each node and output shape

The following is the optimization matrix for every node in the benchmark plus other supported node categories. Names are workflow instance names, not necessarily registered node types. Generic encoder always handles full public JSON and may choose raw storage; savings are hypotheses.

| Node / category | Exact optimization to evaluate | Must preserve |
|---|---|---|
| OnBar | Intern candle objects and repeated series metadata; share same values with Set/Get snapshots inside chunk | Event-specific bar, symbol, timeframe, order, timestamps and all fields |
| RollingWindow (Set) | Intern overlapping window candle values; latest references same exact value; intern unchanged metadata | Window size/count/readiness/remaining/found, full newest-first sequence |
| GetSNPSData | Intern repeated SNPS candles and identical full windows on other-symbol events | Exact observed SNPS snapshot, not a later reconstructed market state |
| GetCDNSData | Same for CDNS; no symbol/time-only dedup | Exact observed CDNS snapshot |
| SpreadCandle | Intern derived bar by full value, share with derived windows | Spread OHLC/values and precision, not raw market candle substitution |
| SpreadWindow | Intern overlapping derived bars and whole repeated output | Order, readiness, latest and metadata |
| ReverseSpreadWindow | Intern repeated values; don't assume inverse equals other spread unless exact | All derived numbers/order |
| Bollinger Bands | Intern repeated envelope/metadata, exact repeated series or series items | Upper/middle/lower, readiness, series, actual numeric values |
| CalculateSpread | Exact scalar/object reuse when beneficial; gzip repeated keys | Number precision and null/error semantics |
| test, CheckSynchronization, IsSpreadReady, IsTradingAllowed | Compact repeated status/boolean envelopes | Actual per-event result and control outcome |
| Switch | Intern identical branch/output metadata | Exact chosen branch, node outcomes and order; do not skip execution |
| hasSNPSPosition, alreadyHoldingCDNS, hasCDNSPosition, alreadyHoldingSNPS, enoughQty, enoughQty1 | Intern repeated predicates and envelopes | All condition results and skipped/not-run distinction |
| getCash, getCash1 | Intern exact repeated cash snapshots | Full precision, currency and state at that event |
| CalculateAllocation, CalculateAllocation1, CalculateQuantity, CalculateQuantity1, FloorQuantity, FloorQuantity1 | Generic numeric/metadata compression, exact repetitions only | Actual quantities and rounding behavior, no lossy numeric delta |
| UpdatePortfolio | Intern unchanged positions/metadata and identical repeated fields; full exact state | Cash, valuation, realized/unrealized P&L, peak/equity, drawdown; do not reintroduce cumulative trades |
| GetPosition | Intern exact repeated positions, quantities and metadata | Symbol, size, price and all public fields |
| BuyCDNS, BuySNPS, LiquidateCDNS, LiquidateSNPS | Intern only repeated immutable subfields; unique fills/order IDs remain unique | Every submitted order result, quantity, price, status, IDs, timestamps/errors |
| Other indicator nodes (RSI/EMA/SMA/MACD/ATR/ADX/etc.) | Structural interning of overlapping series; compression of keys | Full indicator values/series and readiness |
| HistoricalBars / broker data / Consolidator | Intern exact repeated candles/series metadata and nested outputs | Provider-specific fields and corrected/aggregated bars |
| Math/Compute/Edit/If/Loop/Date/RedisStore/Scheduler | Generic exact JSON encoding; repeated metadata and arrays | All iterations represented as current public snapshot semantics, execution order/timing/outcomes |
| AIAgent and tool/custom outputs | Generic nested JSON, repeated text/subtrees only if profitable | All public content, errors, tool results, no additional sensitive logging |
| BacktestInit/BacktestResults/Portfolio get_trades and arbitrary nodes | Generic compression and interning; large arrays can be chunk-local dictionaries | Preserve explicit requested trades/history and all existing public outputs |

Do not use node-name-specific assumptions to delete data. Benchmark per node: observed vs final persisted logical bytes, unique subtree count, reference bytes, duplicate rate, raw/compressed contribution and CPU. Chunk compression contributions are order-dependent; report measured aggregate and clearly label marginal estimates. Check all registered node output shapes in repository and use generic round-trip fixtures for types beyond this matrix.

## 4. Phase A — offline proof and benchmark (P0, no DB migration)

- Create isolated benchmark/test harness using actual representative serialized history fixtures from controlled test backtest (sanitized, no production secrets or raw payloads committed). Obtain full 15018-event fixture, preserve original public result and metadata. Do not read massive production histories just to benchmark.
- Compare (1) current JSON, (2) newline-delimited or indexed JSON chunks + gzip, (3) structural dictionary without compression, (4) dictionary+gzip, (5) optional zstd if supported by pinned server/runtime/library and justified. Measure raw size, dictionary/reference overhead, compressed wire size, encode/decode CPU, memory, compression ratio, random single-event read latency, full decode, worst-case incompressible data. Test multiple chunk sizes (e.g. 256/512/1024 events, raw byte cap 1/2/4 MiB, whichever first; bounded large single event handling). Do not infer gzip ratio from previous data sizes. gzip is preferred initial dependency-free baseline where runtime supports it.
- Preserve source values byte-for-byte where necessary (string/number semantics), deep equality against canonical persisted JSON for every event including node status/error/timing/outcomes. Validate no collisions/corruption, repeated mutation, invalid formats, deep nesting, special keys, Unicode, duplicate IDs, sparse/null arrays and uncommon outputs. Compare simple gzip-only chunks to dictionary+gzip and keep the simpler winner if additional dictionary savings are small or CPU cost is high.
- Report node-by-node metrics, encode/decode CPU and actual compressed bytes; no promised ratio. Provisional evaluation target: >=60% reduction in transmitted history payload for complete fixture with bounded memory; assess whether 80% (5x) is achievable. 119.76 MiB / 5 = ~23.95 MiB illustrative only. Require exact semantic round trip, not just return matching.
- Gate: do not design storage schema around an unproven codec. If gzip alone achieves similar results, implement gzip-first and retain generic dedup as measured optional enhancement.

## 5. Phase B — integrate codec and bounded chunking

- New modules under backtest/session/history or equivalent: HistoryCodec (versioned encoding/decoding), HistoryChunkBuilder (bounded dictionary/rows/raw/encoded buffers), HistoryChunkWriter (reuse bounded admission/retry/lifecycle where possible). Preserve current capture/serializer as source of truth; encode after public result snapshot, never retain mutable references across bars. Same deterministic UUIDv5 for logical event and sequence, same warm-up index/time/symbol and status. Current row-per-event writer stays as safe fallback during validation.
- Build chunks incrementally, one producer per session; cap raw bytes, compressed bytes, row count, dictionary entries, maximum event size, total per-run/process memory including current capture, pending encoder work, compression buffers, in-flight/retry/SDK buffers. Use bounded async compression or worker pool only when CPU profiling warrants, with backpressure; no unlimited promises. No per-bar DB or Redis calls introduced. Compression CPU must not block lease heartbeat/live trading; monitor event-loop lag.
- Flush partial chunk by age, count/bytes, end/cancel. Keep normal age/latency tunable, no unbounded waiting. Independent chunk IDs deterministic for a formed chunk (parent ID, sequence range/format/ordinal) and immutable payload/checksum retained across retries; avoid nondeterministic re-chunking after uncertain commit. Single ordered writer initially. Large rows must be supported within documented bound or explicitly fail with diagnostic, never silently omit.
- Distinguish logical captured/produced/submitted/acknowledged events from physical chunks/uploads/manifest requests. Acknowledge event only when durable payload AND index/manifest commit confirmed. Record unique vs observed bytes, encoded/compressed size, chunk counts, compression/encode/decode time, heap/RSS, waiting, retries and drain. Preserve lease ownership and terminal outcome policy until explicit independent history status design approved.

## 6. Phase C — persistence architecture and UI

Compare two candidates with actual end-to-end benchmarks:
A. Store compressed binary chunk in PostgreSQL (bytea or compatible binary transport). May reduce row insert/trigger/index work but base64 via REST adds ~33% and TOAST/WAL remains; avoid JSONB stringifying binary payload repeatedly.
B. Private Supabase Storage objects + PostgreSQL chunk manifest/index (preferred candidate if measurements support). Upload compressed binary once per chunk; manifest contains run/workflow/user binding, format/compression version, deterministic chunk ID, sequence range/count, raw/compressed lengths, checksum and event summary index. Keep searchable metadata only in PostgreSQL. No public bucket, no client upload authority, no secrets in paths. Authenticated detail reads must enforce ownership; short-lived scoped signed URL or server streaming decoder, no cross-run object access.

Index tradeoff: one chunk manifest plus compact per-event metadata index (sequence/bar time/symbol/index/status/ID and required list fields). A per-event lightweight SQL index preserves existing pagination/filtering semantics but still inserts 15018 metadata rows: benchmark its trigger/index cost. Prefer chunk-level compact event index + server-side summary paging if query latency/filtering permits; alternatively batch metadata rows in dedicated table with statement-level parent fence. Avoid reintroducing one heavy workflow_runs JSONB row per event. Choose based on measured read/write cost, UI contract and complexity; use versioned schema. Do not claim ~30 writes if metadata remains per-event SQL rows.

### Atomicity and failure handling

Storage upload and SQL commit cannot be one PostgreSQL transaction. Use deterministic immutable object keys per run/chunk + verified checksum/length, bounded retries with no overwrite of differing payload. Upload stage -> transactionally lock and validate owner/lease/parent state -> publish manifest and metadata idempotently -> acknowledge. Only published manifests visible. Lost response: verify existing identical manifest and object; mismatch is error. Upload failure, DB failure, cancellation or lease expiry must not publish partial/late manifest. Before terminal state await accepted chunk writes or explicitly account for unresolved events. Keep existing fenced parent terminalization and recovery. Do not mark uploaded but unmanifested chunks as acknowledged.
- Plan orphan cleanup with grace period, durable staging/manifest states or tombstones, no deletion of object referenced by active/published run; coordinate with in-flight upload and clear using run generation/fence. Late uploads after clear may create orphan bytes but must never recreate visible history; bounded cleanup and retry. Clear terminal history uses existing parent lock and marks manifests inaccessible atomically, then deletes objects via durable cleanup work with idempotency; avoid cross-system partial cleanup reporting false success. Handle workflow/user deletion, retention/prune and storage quotas. Preserve completed financial report.
- Audit RLS, grants, backend auth, service-role-only writes, owner checks, storage policies and signed URLs. Validate actual Supabase binary upload/request size, timeout, region, storage quotas and egress costs before implementing. Separate migration and deployment plan after Phase A/B proof. No production schema/storage changes as part of this planning work.

### Frontend history

Existing hook lists summaries without results, then selects full details. Introduce authorized history summary/detail API or versioned repository adapter for chunked runs; return same logical ExecutionRun and WorkflowExecutionResult to UI, preserve filtering by symbol/time/status, warm-up hide option, ordering/pagination, selection, versioned workflow graph, per-node input/output/error and timings. On selected event fetch/decode only its chunk; cache bounded by bytes and number of chunks, in-flight dedup, cancellation/invalidations on clear, no full-run download. Server-side decode initially to preserve public contract and avoid exposing object credentials; benchmark browser decoding as optional. Validate checksums, codec version and decompression max bytes before decoding. Missing/corrupt payload must show explicit error, not empty result. Preserve normal live/manual execution-history path and existing row-based runs; do not change runtime output.

## 7. Phase D — controlled end-to-end benchmark and rollout

- First use healthy isolated Supabase/test PostgreSQL environment; recent 520/521 and statement timeouts make failed profile d unsuitable as successful comparison. Keep baseline 200/1MiB config for row-writer comparison; do not increase database timeout globally or disable fence/lease guards.
- Run same fixture logging OFF, current row writer ON, gzip-only chunk writer ON, dictionary+compressed chunk writer ON; identical candle data, graph, dates, resolution, symbols, commit, DB region/compute. >=3–5 repetitions, median/p95 full elapsed after initialization including final drain; initialization separately. Record actual wire bytes including RPC/metadata, compressed object size, PostgreSQL physical/TOAST/index/WAL deltas, total storage (DB + objects), API request counts, write attempts, decode latency, CPU and sampled memory. Separate observation metrics from persisted logical bytes and physical disk. Compare 100k-event workloads, large windows, heterogeneous/dynamic/compiled nodes, large get_trades/AI outputs and concurrent backtests with live workload; no live trading disruption or production stress test.
- Acceptance: all 15018 logical events present, exact sequence, per-node result equality, execution order/timing/outcomes and identical financial outputs (orders/fills/trades/equity/cash/positions/statistics, normalize wall-clock/run IDs between distinct runs). Verify full history UI random access, warm-up filters and clearing. Fault injection for duplicate/retry/lost response, storage outage, SQL outage, corrupt chunks, cancellation, lease loss/recovery, late write/clear, shutdown and orphan cleanup; no silent data loss or duplicate visible events. Test fresh install/migration and authorization.
- Provisional target: >=60% total transmitted payload reduction (measure metadata too), >=25% median end-to-end logging improvement against reproducible successful current baseline, aim below original 54.35 s fixture if achievable; investigate >5% OFF regression. No guarantees about compression ratio or speed. Require correctness regardless of performance. Record all test commands/results and actual measured gains.
- Deploy feature-flagged only after validation, format fixed at run creation (no switching mid-run), canary controlled users, monitoring and revert new runs to existing fenced writer if regressions. Preserve readers for already-written chunk runs until explicit retention/migration; never remove fences or downgrade existing run format in place. No production changes or paid plan upgrades without approval.

## 8. Delivery order

1. Universal codec/benchmark proof and per-node measurement (no runtime contract change).
2. Bounded compressed chunk builder and round-trip tests.
3. Select storage/index design based on measurements; design fenced manifest publication/cleanup and implement in separate reviewed migration.
4. Integrate authorized detail decoding and unchanged UI semantics.
5. Full parity/failure/load tests, canary and measured rollout. Retain row writer until evidence supports switching.

Main decision: optimize **every node's persisted representation using one lossless codec**, rather than modifying node execution or maintaining bespoke serializers per node. Rolling-window overlap is the largest observed candidate, but whole-chunk compression may be sufficient; measure before committing to complexity.

## 9. Codec experiment

The offline comparison accepts a sanitized NDJSON fixture containing one persisted bar row per line, ordered by sequence for a single backtest. Each row includes its original deterministic event ID, scope, result and metadata. The reader checks event IDs against the run and sequence and rejects malformed UTF-8. Run from `coreza-backend`:

```sh
npx tsx scripts/benchmark-backtest-history-codec.ts /path/to/history.ndjson 512 2
```

The last two arguments set the event and raw MiB limits per chunk. The report compares raw JSON, gzip, a dictionary of exact repeated public node results, and the dictionary with gzip. It includes actual selected payload sizes, encoding and decoding time, sampled RSS, and per-node logical output bytes. A candidate can fall back to raw JSON when it expands the chunk. Each chunk is decoded and compared against its full logical JSON when the command runs.

The dictionary is shared only within a chunk and uses exact serialized equality across all node names and types. Gzip can also compress repeated substrings within different results. This first comparison keeps the dictionary at the whole-result boundary to limit encoder work. The current history writer remains the live path. Storage selection, persistence, age-based live flushing, and UI decoding follow measured codec and round-trip validation.


### Local fixture generation (opt-in, non-production)

Set in `coreza-backend/.env`:

```env
BACKTEST_HISTORY_EXPORT_ENABLED=true
BACKTEST_HISTORY_EXPORT_PATH=./history.ndjson
```

Restart the backend and activate one workflow with execution history enabled. In this mode the direct leased backtest exports bar history locally rather than inserting child rows into Supabase. The financial report and parent lifecycle still use Supabase; the parent advertises no database bar history. The file contains complete public captured rows, including private workflow information; keep it local, restrict access and sanitize before sharing. Use a private writable directory on a local NTFS/POSIX filesystem supporting hard links. The file is written sequentially to `history.ndjson.partial`, synchronized/closed, then published without overwrite only after successful strategy completion and complete local capture. Runs that fail or are cancelled before fixture publication keep partial files for diagnosis; move/delete old files manually before retrying or choose a new path. The exporter counts expected source symbol events independently of the capture counters and validates deterministic IDs against the codec reader. A published fixture establishes complete local capture after successful strategy/report finalization, not the success of a later parent terminal RPC. A cancellation or DB failure after publication does not invalidate the complete local data. Enable only on a trusted single-operator development backend: the settings affect history-enabled direct activations on that process, not just one workflow. Do not use a partial fixture for a complete benchmark. Verify 15018 events for the SNPS/CDNS fixture; the exporter does not independently verify financial parity. Disable export and restart to return to the normal database history path.
