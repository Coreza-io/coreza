# Backtest execution history: performance and reliability optimization

Target: `dev`. Baseline: `ba977f128037d449323a6f5a6d708ca1405ebddb` (PRs #1011–#1016 merged). This document is an implementation plan, not an applied runtime change. Deliver phases in independently reviewable PRs.

## 1. Verified baseline and problem

- [BacktestBarHistory](../../coreza-backend/src/backtest/session/BacktestBarHistory.ts) captures each observed node via `JSON.parse(stringifyNodeResult(result))`, builds a workflow result through `serializeWorkflowRunResult`, encodes a row to count bytes, then the Supabase SDK encodes the batch again. Snapshot isolation is necessary because node results can be mutable/reused.
- [BacktestSession](../../coreza-backend/src/backtest/session/BacktestSession.ts) awaits `history.record` after every captured symbol invocation. On the row/byte threshold, record awaits the database flush; final flush occurs in the batch finally block. Capture is optional and currently includes ordinary warm-up source bars; scheduled warm-up consolidator callbacks do not use this observer.
- Current batch thresholds: 200 rows or 1 MiB of encoded JSON; oversized single rows are sent separately. Three attempts for eligible transient failures; 15-second timeout per attempt. Deterministic UUIDv5 per parent and sequence; upsert ignores duplicates.
- [Node result contract](../../coreza-backend/src/contracts/nodeResult.ts) validates and projects public results, removes internal control fields and sanitizes error details. [Workflow result contract](../../coreza-backend/src/utils/workflowRunResultContract.ts) already has a string encoder for live history; it does not currently consume pre-encoded node snapshots.
- Both [compiled VM](../../coreza-backend/src/backtest/compiled/vm.ts) and [dynamic runtime](../../coreza-backend/src/engine/executionRuntime.ts) attach the same capture observer. The dynamic runtime additionally tracks variable reads when observing. Do not alter strategy routing, queue/slot behavior or executor output to optimize history.
- Existing BacktestBenchmark accounting includes observer work inside executeLoopMs, but record/flush time is outside that interval. Some components overlap (e.g. buildResultMs inside executeLoopMs); unknownMs is not an accurate history-cost measurement. PRs #1014/#1015 added execution/fetch/total timing but did not isolate history overhead.
- PR #1011 already made the normal backtest get_portfolio/update_mtm snapshot lean through [portfolioHelpers](../../coreza-backend/src/utils/portfolioHelpers.ts). Do not reintroduce cumulative trades or repeat that change. Explicit get_trades still returns trade history. Remaining large outputs must be measured rather than assumed.
- The [prior portfolio optimization plan](backtest-portfolio-history-and-trade-analytics-optimization.md) documents a pre-#1011 development sample: 33,750 rows, 961 MiB allocated, 931 MiB TOAST, and roughly 657 KiB per sampled UpdatePortfolio output. These are historical measurements, not the post-#1011 baseline.
- [Frontend hook](../../src/hooks/useExecutionHistory.ts) fetches 20 summaries/page, retains up to 200 summaries, fetches full detail on selection, coalesces realtime refreshes and supports five-second polling. The row-level realtime feed may still incur substantial traffic.
- [Batch clear migration](https://github.com/Coreza-io/coreza/blob/ff584210e71507bff3030f2ff4d601cc3a44ac48/supabase/migrations/20261207061717_batch_clear_run_history.sql) already deletes run-scoped history in 250-row batches. This is separate from insertion performance.
- [Live Redis storage](../../coreza-backend/src/utils/redisRunStorage.ts) trims pending lists to 10,000 IDs. [RunSyncService](../../coreza-backend/src/workers/RunSyncService.ts) normally runs every 10 seconds and reads up to 500 pending IDs/user. Reusing it unchanged cannot guarantee complete high-throughput backtest history.

## 2. Goals and non-negotiable invariants

1. Preserve a selectable record for every currently captured symbol invocation, including success, no-trade, skipped downstream branch, failure and applicable cancellation; preserve the original historical timestamp, symbol, bar index, sequence, node outputs, node outcomes, execution order and timing. Repeated node invocations retain latest result plus all order entries/counts as currently implemented.
2. Preserve snapshot isolation at observation time, including mutations within the same bar. No mutable result references cross the asynchronous boundary. Keep full public outputs, not a lossy truncation or hash-only record. Preserve invalid-output diagnostic behavior.
3. Keep graph/version ownership, run-scoped reads, deterministic UUIDs, idempotent retries, filters and clear behavior intact. No new database schema or frontend contract for Phases 1–3. No changes to capture defaults, warm-up semantics, live/paper execution, orders, fills, trades, cash, equity, risk or indicators.
4. Logging off remains the existing fast path: no capture allocations, queue, serialization or per-node instrumentation.
5. Bound queue memory and database concurrency across all simultaneous backtests. No silent loss or unbounded promises. A process crash can lose uncommitted memory; durable crash recovery is explicitly out of scope for initial phases.
6. A parent cannot become terminal/clearable while history writes are still outstanding. Successful capture means all intended records were acknowledged, not merely enqueued. Maintain current failure semantics in Phases 1–3; change product status semantics only in Phase 4.

## Phase 1 — Measure and establish the post-#1011 baseline

Files: BacktestSession.ts, BacktestBarHistory.ts, existing benchmark/test scripts.

- Add session-scoped counters for observed invocations, captured/produced rows, acknowledged rows, failed/unconfirmed rows, encoded bytes, batch attempts/successes, retry count, oversized rows and largest row/node payload. Distinguish symbol invocations from aligned timestamps and warm-up from strategy invocations.
- Measure history capture (including snapshot encoding/parsing), result construction, row encoding/size measurement, batch write latency, retry delay, enqueue/backpressure wait, and final drain. Track p50/p95/p99 batch latency using bounded histograms/samples; peak queued and in-flight bytes/rows, heap/RSS and optional event-loop delay/GC via benchmark instrumentation. Do not emit per-bar console logs or raw payloads.
- Correct wall-clock breakdown: use non-overlapping producer intervals or explicitly mark nested timings. executeLoopMs currently includes observer/build work; subtract or separate these when deriving exclusive strategy time. Writer work may overlap producer work after Phase 3; report writer service time and producer stall time separately, not as additive elapsed time. Measure initialization/fetch, strategy, reporting/finalization and history separately.
- Make statistics available in existing structured benchmark summary; emit on success, failure and cancellation. Avoid overhead when capture disabled. Use bounded per-node byte aggregates rather than retaining payloads.
- Benchmark deterministic inputs (same candles, graph revision, engine, dates, config, database region and hardware), capture OFF/ON. Include small, 100k and stress workloads, multi-symbol and warm-up, small scalar outputs, large RollingWindow/history outputs and the SNPS/CDNS strategy used in prior investigation. Compare compiled and dynamic independently; use repeated trials with warm-up and median/p95; report raw bytes, batch count, throughput, total wall time, peak RSS, database request latency and results parity. Test with and without an open history panel. Do not claim old sample as current measured baseline.

Gate: identify measured CPU, I/O, payload and realtime contribution before selecting Phase 2/3 tuning; attach baseline results to PR.

## Phase 2 — Remove redundant snapshot/serialization work without changing history

Files: BacktestBarHistory.ts, contracts/nodeResult.ts, utils/workflowRunResultContract.ts, new focused tests.

### 2A. Low-risk SDK-compatible path
- Retain current observation-time snapshot isolation and public JSON contract. Since stringifyNodeResult already validates/projects the result, audit whether capture.result can assemble a trusted internal envelope from validated snapshots without recursively validating every payload again. Strip error.cause and keep known public fields, timing/outcomes/order. Do not bypass validation for unrelated callers or expose an unchecked public serializer.
- Keep exact byte accounting initially; avoid re-encoding just to estimate bytes only if a safe cached length/encoded representation is available. Include row envelope, punctuation and UTF-8 multibyte characters. The 1 MiB threshold is soft for a single oversized record, not permission to silently truncate it.
- Preserve Supabase SDK upsert behavior, auth and error handling. This path is not truly single-pass because the SDK still encodes object bodies. Benchmark independently and retain only demonstrated improvements.

### 2B. Optional pre-encoded transport (only if remaining CPU cost warrants)
- At observe time retain immutable serialized node JSON, status/identity and byte length as needed. Update latest output for each node; preserve execution order/timing across repeat invocations. Build trusted JSON envelope using JSON.stringify for keys/scalars, validated JSON fragments for results and safe error projection. Never concatenate unescaped external strings. Reuse principles of stringifyWorkflowRunResult, not a cache keyed by mutable result identity across invocations.
- Assemble each complete row once, retain immutable encoded bytes, and build batch JSON using fragments. Do not pass a pre-encoded JSON string into SDK upsert as though it were a row object (double encoding). If required, implement a narrowly scoped server-only PostgREST transport for workflow_runs with matching service-role authentication, schema headers, on_conflict=id, ignore-duplicates preference, minimal response, timeout, error classification, and retry semantics. Review existing Supabase configuration, secret-key behavior and SDK headers; never expose credentials to UI or logs. No direct transport change without contract/integration tests.
- Ensure persisted result is JSONB object, not a quoted string; compare semantic JSON equality with original behavior for invalid values, Date, undefined, unsupported types, cyclic values, nonfinite numbers, Unicode, internal controls, diagnostics, variableInputs, and repeated/mutated results.

Gate: both engines' history payloads equivalent to baseline except expected wall-clock timing. Demonstrated CPU/allocation improvement; no runtime or trading-output regression. Phase 2A can ship without 2B.

## Phase 3 — Bounded asynchronous batch writer

Files: BacktestBarHistory.ts, new BacktestHistoryWriter.ts (or a private writer module), BacktestSession.ts, focused writer/lifecycle tests.

### Architecture
```
runBar / executeFromEntries -> observe immutable snapshot
  -> assemble row with deterministic id -> bounded queue
  -> independent async consumer -> batch upsert -> acknowledge
session completion/failure/cancellation -> close producer -> drain -> parent terminal
```

- Keep BacktestBarHistory as capture/session facade. Separate queue ownership and persistence. Producer enqueues synchronously or waits only for capacity, not for each batch acknowledgement. Use a single consumer initially; start draining when a row/byte threshold is reached, optionally a measured short max-age flush to maintain UI visibility. Wake consumers without busy loops. Ensure event-loop yield in long CPU-only batches; async I/O overlaps JS computation but does not parallelize CPU serialization.
- Starting configuration (tunable after measurements): 200 rows/1 MiB per batch, 16 MiB encoded queued + in-flight budget per session, explicit row ceiling, one writer per session, process-wide byte/row/concurrency limits (e.g. start with 64 MiB and 2 active requests, tune to deployment and active backtests). Encoded bytes alone are not a strict heap bound when retaining JS objects; account for object overhead and measure RSS. Include partial batch, queued records, retrying/in-flight batches and oversized row ownership in limits. A single oversized row uses an exclusive bounded admission path; define maximum supported payload via actual DB/request limits and report explicit failure rather than drop data.
- Use capacity reservations and a process-wide fair admission semaphore. Release only after acknowledgement or terminal accounting, not when moving queue to writer. Avoid lock ordering/deadlock when waiting for global/per-session capacity. Keep one producer per session and deterministic sequence allocation. Do not retain copies in an unbounded task/promise list.
- Retain retry rules (408/429/5xx/network and supported Postgres transient codes), bounded attempts, timeout and backoff; classify rejected promises too. Retain exact row IDs and bytes across retry. Treat lost responses as ambiguous and retry idempotently; distinguish acknowledged/confirmed from unknown commit outcome. Don't claim inserted count from SDK response with ignoreDuplicates/minimal response.
- On exhausted retries, record first history failure, wake blocked producers, stop accepting records, settle all in-flight writes, and report confirmed vs unconfirmed/missing history. Preserve committed rows and never silently swallow rejected promises. Keep existing policy that history failure is surfaced to the parent; do not convert trading success/failure semantics yet. Decide whether queued batches can be safely drained after a terminal error; document and test the chosen policy, never hang.
- Drain in all exits (normal, execution failure, cancellation), including partial batches, retries and in-flight writes. Separate producer cancellation from history flush cancellation: a cancelled strategy still drains already captured history within bounded retry/timeout policy. Use idempotent close/drain, no late enqueues after close, no late writes after terminal parent. Audit early exits, initialization failures, session cleanup and shutdown paths. Preserve original strategy error plus history failure diagnostic if both occur. Ensure clear-history cannot race the writer; review recovery paths that can mark parent terminal outside normal session completion.
- Do not increase DB concurrency/batch size automatically. Benchmark 1 vs 2 writers and alternative row/byte thresholds under single and concurrent backtests; reject settings that worsen Supabase contention, live workload latency or memory. No Redis or BullMQ for individual bar logging in this phase.

Gate: complete persisted history with identical row identities, full payload and trading results. No dangling work at completion, no unhandled promises, no queue-limit violations other than explicitly bounded oversize admission. Demonstrated end-to-end improvement on representative workloads, not just faster producer loop; publish final drain time and failure behavior. If database ingestion saturates, optimize payload/transport before raising concurrency.

## Phase 4 — Optional lifecycle and realtime improvements (separate product decisions)

- Independent history state (disabled/capturing/draining/complete/partial/failed) and counts (eligible, produced, acknowledged, unconfirmed, missed) alongside financial result status. Do not silently turn a failed backtest into success. Review runPreparedBacktest.ts, BacktestExecutor.recordBacktestFailure, WorkflowLifecycleService, WorkflowRunRepository and results UI. Define ownership, recovery, crash behavior, terminal transitions and clear eligibility. Use a typed persisted status contract if needed; add migration and generated types only in this phase if necessary. Distinguish financial completion from incomplete history in UI.
- Optional warm-up capture control: keep existing default and current history scope. If user explicitly opts out, skip only observer/writer creation for warm-up invocations; preserve warm-up execution, indicators, timestamps, fills restrictions and strategy-state readiness. Handle negative bar indexes and scheduled consolidator callback semantics consistently; do not remove historical rows. Extend executionSettings and WorkflowExecutionSettingsMenu only as approved.
- Evaluate per-row Supabase Realtime overhead with history panel open. Consider scoped lightweight progress notifications or polling summaries every few seconds during a backtest, refresh on parent terminal and reconnect, preserve manual refresh/pagination/filters/details. Do not change live execution subscriptions or remove workflow_runs publication globally without auditing all consumers.
- Retain existing run-scoped cleanup and batching. Test no post-clear writes; linked backtests retain history according to current policy. Retention changes need separate explicit product policy.

## Phase 5 — Conditional storage architecture (defer)

- Only after new benchmarks, investigate lossless deduplication of repeated series/candles and compressed payload chunks in private object storage; keep searchable metadata in PostgreSQL. Define versioned manifests, per-row lookup, authorization, integrity/checksums, atomic visibility after upload, retry/orphan cleanup, bounded decompression and caching, retention/deletion and failure recovery. Do not truncate node outputs or use stale data for historical display.
- Do not reuse existing live Redis pending queue. If crash durability is required, evaluate a separate acknowledged durable spool/stream with explicit capacity, retention, restart/replay and idempotent parent finalization; no silent trimming. Requires separate architecture decision and benchmark.

## 3. Required tests

- Unit: snapshot mutation after observe and within same bar; repeated node invocations, Unicode, status and error contracts, invalid results, exact byte accounting; 199/200/201 rows and byte thresholds; oversized row; timer/close race; idempotent drain; queue/global limits and fairness; producer waits only under pressure.
- Mock transport: slow write overlaps next bar; transient retries preserve IDs and content; permanent errors/rejected promises/timeout/ambiguous response; cancellation while queue full/in-flight, error while blocked, final partial batch, shutdown, concurrent sessions. No dropped acknowledged records; no writes after drain resolves; no unhandled rejections or deadlocks.
- Integration against test Supabase: inspect actual JSONB result shape, scoped parent/version/ownership, duplicate-ID retries, pagination/filter/symbol/warm-up semantics, selected node output, clear after terminal, realtime/poll refresh. Do not run destructive benchmarks against production.
- Both compiled (including newly enabled Switch and queued compiled joins) and dynamic (Loop where applicable) engines: logging OFF vs ON vs optimized ON, compare ordered fills, orders, positions, cash, trade list, timestamps, equity curve, financial statistics and deterministic execution identities within a parent. Separate parent IDs across distinct runs imply different UUIDs; compare sequences/metadata/results across runs, exact UUIDs on retry within the same run. Include failed/cancelled and no-order bars, multiple symbols, missing candles, warm-up.
- Run backend typecheck and relevant existing VM/adapter/warm-up/portfolio/history tests plus frontend typecheck/tests if touched. Validate no regressions to live/paper and log-disabled throughput.

## 4. Benchmark report and acceptance

Record commit, machine, database region, graph/data/config, event counts, node payload distribution and repetitions. Report OFF, current ON, Phase 2 ON, Phase 3 ON separately. Measure median/p95 total execution time including final drain, capture CPU, DB service time, producer blocking, bytes/rows, retries, peak heap/RSS, DB throughput and UI visibility delay. Compare concurrency stress and live workload interference. A proposed target is at least 25% reduction in median end-to-end logging-enabled time on representative 100k-event workload and no material log-disabled regression (investigate >5%); these are provisional acceptance targets, not guaranteed predictions. Require correctness even if performance goal is missed; revise design based on measured bottleneck instead of loosening history guarantees.

## 5. Delivery order and rollback

1. Instrumentation + baseline (no behavior changes).
2. SDK-compatible snapshot optimization; pre-encoded transport only as justified.
3. Bounded async writer with testable transport and global limits; retain a narrow temporary operational fallback to blocking writes during rollout if useful, not two permanent implementations. Revert independently if parity/reliability or performance fails.
4. Separate lifecycle/UI/realtime changes only after explicit scope decision.
5. Storage/durability architecture only if evidence warrants.

No new database migration, Redis service, frontend settings or strategy logic changes for Phases 1–3. Existing history records remain readable. Do not mark any phase complete until its tests and measured evidence are attached.
