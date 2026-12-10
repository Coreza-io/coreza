# Backtest performance optimization — after Windows SQLite journal

**Status:** initial implementation with controlled acceptance pending. **Target:** dev. **Reviewed baseline:** `0961a2e97f8eb5597fa6478c2093f7e2b6723d98` (merged PR #1028, following #1027 Windows journal). This plan builds on [W2–W5 Windows journal implementation](backtest-history-windows-journal-w2-w5-implementation.md) and [archive completion/hardening](backtest-history-archive-pr1025-completion-and-hardening.md). Existing W5 correctness/fault/load gates are not superseded.

## 1. Evidence and priorities

User-supplied successful SNPS/CDNS compiled run: report `899ed62e-137b-4183-8631-a4e0d2f15568`, execution parent `ec276016-d288-4ef2-9110-29e11f8d4818`, actual sink journal / sqlite_wal / local_seal, no fallback. 7,488 strategy timestamps + 21 warmup timestamps, 15,018 source events (42 warmup), 190,540 node invocations, 1,838 reported SimBroker trades, 148.21% return. All 15,018 accepted and locally durable, zero missing/record failures/unconfirmed. Previous read-only Supabase check confirmed successful parent, capture complete, 121/121 segments, 15,018/15,018 remote events in 16 packs, local_removed=false at check time. Recheck reclamation before declaring complete.

| Metric | Historical DB ON | Historical direct archive | SQLite journal |
|---|---:|---:|---:|
| Initialization (ms) | 43,140 | 41,557 | 39,679 |
| Execution after initialization (ms) | 63,545.9 | 49,101.9 | 13,447 |
| Sum (ms) | 106,685.9 | 90,658.9 | 53,126 |
| History overhead (ms) | 56,377.1 | 41,595.6 | 7,572.5 |
| Producer waiting (ms) | 43,324.7 | 36,209.4 | 2,857.0 |
| Peak sampled RSS (B) | 545,923,072 | 426,008,576 | 495,370,240 |

Historical OFF execution 5,304.8 ms. Single-run comparison, not a controlled median. Journal reduced after-init execution 72.61% vs direct and 78.84% vs DB. Latest candle fetch 39,219 ms (73.82% of combined benchmark), data preparation 96 ms, initialization 39,679 ms (74.69% combined). Remaining runtime: strategy hot path 3,089.3 ms; history 7,572.5 ms (observe 2,597.8; record 4,873.4; row encoding 1,099.9; result build 583.3; append 1,996.5 inclusive commit 1,764.7; seal 3.18; drain 18.6); financial finalization 2,618.7 ms; other small. Nested/overlapping metrics must not be added. Raw journal 125,651,574 B; encoded rows 125,578,885 B. Prior direct compressed 12,161,867 B (~10.33x); current journal remote stored size not supplied by run benchmark. Do not infer that local SQLite allocation equals raw bytes. Remote completion and local removal are separate from the 13.447 s measurement.

**Priority:** P0 reliable measurements + W5 safety, P1 historical data retrieval/cache, P2 snapshot encoding, P3 financial persistence, P4 local batch tuning, P5 scale/rollout. Do not optimize trading logic, data resolution or history coverage to achieve speed. Preserve FULL sync, remote hash verification, ownership and quota gates, current default database unless separately approved. No new infrastructure, paid data service or migration is approved by this document. Avoid merging #1024.

## 2. Reviewed source and design

- `coreza-backend/src/backtest/BacktestExecutor.ts:390–515`: creates HistoricalDataService, already uses Promise.all across symbols AND warmup/strategy per symbol; normalizes combined overlapping results, deduplicates by availability time, filters close cutoff, derives warmup/strategy, aligns events. Fetch cost dominates preparation. Do not blindly add concurrency or change end-date semantics.
- `src/marketData/HistoricalDataService.ts:77–145`: provider-specific historicalCandles.fetchRange or direct fetchPage via BrokerExecutor, normalizes returned bars, rejects explicit incomplete pagination. Returns [] for absent BarSeries currently; distinguish validated empty from malformed/missing series before caching. :147–174 expanding previous-bars fetch must retain pre-boundary selection.
- `src/nodes/executors/BrokerExecutor.ts:310–327,419–446,727–825`: credential resolution with existing credential cache policy and invocation timing, paginated broker requests and transformed results; inspect actual provider paths in brokers/{alpaca,schwab,binance}/http/operations.ts and capabilities.ts before tuning. Existing broker timing and agentDataTrace should be extended/reused rather than duplicated.
- `src/brokers/alpaca/marketDataContract.ts`: canonical feed/adjustment/interval/limit validation, page size is not number of recent bars. Preserve provider contracts. No unverified multi-symbol provider assumptions.
- `src/marketData/normalizeCandles.ts`: timestamps in ms, normalization/dedup, OHLCV and optional fields. Cache normalized historical service output without changing fields/order; preserve closeTime and provider metadata.
- `src/config/redis.ts`: existing getRedisCache separate from queue connection; evaluate physical isolation and capacity before adding market-data payloads. Do not use queue Redis for bulk cache.
- `src/backtest/session/BacktestBarHistory.ts:163–195,229–294`: stringify each public node result then JSON.parse for immutable snapshot; result() rebuilds public envelope/outcomes; record() builds/encodes complete row and legacy serialization fallback. Repeated JSON work is a measured candidate, not permission to retain mutable node references.
- `src/backtest/BacktestExecutor.ts:985–1178`: finalization memoized, metrics/trades/equity computed synchronously; sequential report lookup, portfolio OHLC schema probe, metrics update, freshness update, trades upsert batches 500, daily equity upserts 500, owner-fenced report completion. Profile individual calls.
- `src/backtest/session/history/SqliteHistorySpool.ts`: 256 rows/1 MiB/250 ms, worker thread, bounded queue and transfer; producer awaits commit at boundaries. `SqliteHistoryStore.ts`: WAL, synchronous FULL, exclusive lock, capacity reserve/checkpoint. Keep unchanged until measured.
- `src/backtest/session/history/HistoryArchiveWorker.ts`: inactive-run archival, two packs per sweep; remote readiness/metrics and reclamation separately. Existing scalability limits remain.

Target flow:
```mermaid
flowchart TD
    I[BacktestInit] --> A[Authorize and resolve exact historical request]
    A --> C[HistoricalDataService cache facade]
    C --> L[Bounded local memory cache]
    L -->|miss| R[Optional isolated shared cache]
    R -->|miss or unavailable| P[Bounded provider fetch and complete pagination]
    P --> V[Validate complete response and immutable version]
    V --> C
    C --> N[Existing warmup and candle alignment]
    N --> E[Existing VM or dynamic strategy]
    E --> H[Lossless immutable history capture]
    H --> J[Durable SQLite or Linux journal]
    J --> F[Financial report and fenced parent completion]
    J --> U[Independent archive worker]
    U --> S[Existing verified V2 storage]
```
A cache hit must never bypass authorization, freshness or data semantics. Cache is optional and disposable; journal is durable history and is not a cache. Do not store candles inside history.sqlite or share its capacity.

## 3. P0 — benchmark and instrumentation first

1. Record exact commit, Node/OS/disk/CPU, debugger disabled, provider/account/entitlement (nonsecret identifiers), Redis/Supabase region, graph hash, data range, timezone, feed, adjustment, session flags, warmup, capital/fees/slippage, dataset digest. Use isolated test account/project for faults. Repeat >=5 trials per configuration; cold vs warm cache, randomized order or explain order effects. Report median, min/max and p95 with small sample caveat. Include OFF/DB/direct/journal for regression where feasible, both VM and dynamic engine; compare identical dataset for financial results.
2. Add one bounded structured summary per backtest (not log per bar): queue/admission, credential lookup/authorization, provider HTTP/pagination count and latency, retries/rate-limit wait, network bytes, transformation/normalization, cache hit/miss/partial/stale, decode time, candle fetch critical-path wall time, preparation, local seal, report and parent completion, remote full availability, reclaim. Nested spans separate from exclusive elapsed time; concurrent symbol durations not additive. No credentials, access tokens, raw request bodies or node payload logs. Cap per-symbol metrics cardinality, aggregate high cardinality.
3. Complete SQLite metrics: actual commit attempts, ack/failed batches, bytes transferred, first local ack, latency buckets, drain flush, IPC/queue wait, checkpoint/space-check duration, peak allocated DB/WAL/SHM and reusable bytes; distinguish from network counters, classify unknown commit outcome as unconfirmed, never report failed batch as definitely uncommitted without evidence. Keep metric updates bounded and OFF zero capture work. Instrument archive per-run failure/backlog age separately from sweep success; runtime health may be degraded despite ready local admission.
4. Profile financial finalization spans including metrics CPU, lookup/schema, metrics header, freshness, trades batches, equity batches, final owner-fenced RPC; log row counts/bytes not actual financial payload. Measure parent terminal commit separately; run benchmark log currently not a proof of the exact time parent status becomes visible.
5. Run existing Windows fault harness and config tests, verify local_removed and storage object metadata; add full exact V2 readback vs private captured fixture, financial report comparison and Linux regression. Preserve source evidence before cleanup; no production destructive test. Store sanitized baseline report in docs/plans/backtest-next-performance-baseline.md.

Exit: trustworthy comparable metrics and a reproduced journal baseline. Do not claim performance gain based on one run or unpopulated counters.

## 4. P1 — historical candle retrieval (largest opportunity)

### P1A. Measure and optimize cold provider requests

Use existing parallelism first. Identify whether 39.2 s comes from HTTP/network, small page limits, sequential pagination, repeated credential resolution, throttling, warmup overlap, provider transforms or service region. Examine provider-specific effective page size and max pages. If small pages dominate, evaluate provider-valid larger page sizes (Alpaca current contract <=10,000, not a universal provider limit). Never override explicit user validation or incomplete-response guard. Test one fetch for combined warmup+strategy only if equivalence to current two calls is demonstrated with boundary/duplicate precedence, actual provider date semantics and cap; if range exceeds provider page budget, keep separate fetch. Existing dates inclusive/exclusive depend on provider and availability cutoff. Multi-symbol provider fetch or time partition parallelism only if supported by exact broker adapter and provider limits; prove deterministic per-symbol page coverage and no missing pages. No rate-limit circumvention.

Introduce bounded per-credential/provider request concurrency, respect Retry-After, abort-aware exponential backoff with jitter and finite retry/time budget for safe GETs only; reuse existing client transport/connection pooling if measured. Avoid retries of nonretryable auth/invalid requests, avoid changing trade/order behavior in BrokerExecutor. Record provider request count and latency. Resolve credentials once per authorized fetch group only if existing credential manager semantics and expiry/refresh honored. Do not use stale credentials or skip authorization. Fail on incomplete pagination; no fabricated gap candles or silent partial success. Test cold performance independent of cache.

### P1B. Exact-range cache v1 (safe initial scope)

New proposed files under src/marketData: HistoricalRequestIdentity.ts, HistoricalDataCache.ts, HistoricalCacheCodec.ts; integration at HistoricalDataService.fetchRange after request/credential entitlement validation. Existing broker registry normalization is authority for effective defaults. If defaults/entitlements cannot be resolved safely before cache lookup, bypass caching for that provider/request rather than guess.

Use canonical identity including server-verified user/tenant, authorized credential record identity and revision (credential_id is saved name, not globally unique ID), provider/environment/account/feed entitlement revision, asset type, symbol, interval, currency, adjustment incl corporate-action settings, extended-hours/session, source timezone/calendar, exact normalized start/end incl original date semantics, effective provider parameters, normalization/adapter schema version, dataset/as-of/revision where available. Preserve explicit pagination validation; include page policy in v1 if needed to prevent a cache hit masking invalid or incomplete request. Hash canonical identity, never store credentials or raw secrets in keys. No cross-user/credential reuse by default; sharing only after licensing/entitlement review and explicit approval. Authorization enforced on every read even if previous run cached; credential rotation/revocation changes namespace or invalidates. Provider market-data retention/redistribution terms must be verified for user's actual subscription before persistent caching; disable where prohibited. No indefinite cache of licensed data.

Cache only complete successful normalized range with verified count/identity/schema/digest and fetchedAt/expiresAt; retain all fields used by simulation and downstream nodes. Confirm response schema/series rather than treat malformed result as empty. Empty range may be cached briefly only when provider explicitly completes legitimate empty response; errors, cancellations, rate limits and incomplete pagination never cached. Cached values immutable by construction or clone per consumer; no shared mutable references. On corrupt/version-mismatched/expired entry treat as miss, remove only cache entry, refetch authoritative provider; no trading failure solely because optional cache unavailable. Cache failure must not hide original provider/auth error.

Start L1 process-local byte-weighted LRU, configurable cap (proposed 64 MiB process, max entry 8 MiB, max concurrent fetches based on measured memory; oversized bypass), exact-range and full resolved identity. TTL proposal: closed historical ranges 24h, recent ranges short e.g. 1–5min or bypass; require provider-specific correction and corporate action freshness policy. Raw vs adjusted not interchangeable. Avoid caching requests reaching still-forming bars, explicit as-of cutoff preserved. Freeze run dataset across execution; for repeat exact results expose internal data digest/fetchedAt and refresh option. Cache key version bump on normalization changes. No mutable global singleton unbounded Map. Use optional `BACKTEST_HISTORICAL_CACHE=off|memory|shared` (default off initially), configurable bytes/TTL with validation; names proposed. Test and measure L1 before L2.

Single-flight dedupe identical authorized requests within process: one bounded underlying fetch, multiple independent waiters, cancellation of one waiter does not abort other waiters; abort underlying only when last waiter leaves or service timeout. Remove failed flights in finally; no global unbounded flight map, include full identity and freshness mode. One caller's AbortSignal/user context never leaks to another. Authorization before joining.

### P1C. Optional Redis L2 (after L1 evidence)

Reuse cache connection only after verifying separate capacity from trading/queue state; dedicated namespace, TTL and byte/entry caps, bounded compressed payload and decompression max, short timeout and circuit breaker, best effort async cache fill with bounded queue; don't wait for slow cache on every miss. Avoid Redis KEYS, unbounded scans, large single keys, eviction of live trading state. If same physical Redis and policy cannot safely isolate memory, prefer memory-only or defer L2 pending approved dedicated capacity. No per-bar Redis calls, no raw credential logs. Consider shared cross-worker single-flight only with owner-token safe lock, bounded wait and fallback, no need for distributed lock for correctness. Cache is not source of truth. No local disk cache or new storage service unless separately measured/approved.

### P1D. Overlapping ranges / reusable chunks (conditional)

Exact range v1 is sufficient for repeated SNPS/CDNS. If metrics show low hit rate due to nearby date changes, design provider-aligned immutable chunks with complete coverage manifest and version/freshness identity, e.g. bounded week/month partitions based on interval and measured sizes (not fixed one-size-fits-all). A weekend, holiday, halt, IPO or missing trade is not proof of missing data: track successful requested interval coverage independently of number of rows. Fetch only uncovered intervals, preserve provider inclusive/exclusive boundaries, dedup by current source/availability rule, handle corrections and split-adjustment revision, no filling gaps. Merge only compatible snapshots, detect mismatched versions/refetch; cap chunk count/read fanout, no per-candle SQL. Keep current warmup logic intact, no look-ahead: cache data may contain future bars relative to run start but slice/filter exactly as original and never expose post-cutoff data to strategy. Benchmark overlap/cold/warm separately; do not build until need demonstrated.

P1 acceptance (proposed goals, not promises): exact warm hit candle fetch <=2 s median for reference, initialization <=3 s, combined warm runtime <=17 s with current journal; cold fetch aim >=25% reduction only if supported by profiling; if provider latency dominates document irreducible part. No extra provider requests on valid exact warm hit after authorization; no cache-induced financial or data difference. Controlled repeated tests for IEX/SIP separation, raw/adjusted, regular/extended, crypto vs equity, Schwab/Alpaca/Binance supported modes, same-name credentials across tenants, revoked credential, DST/holidays, explicit/date-only end, warmup boundary, empty/partial/page cap, corrections, abort, Redis outage, mutation of returned arrays, stale data, quota/eviction and memory. Do not claim caching accelerates first cold run.

## 5. P2 — immutable history snapshot encoding

**Detailed follow-up:** [Single-serialization history implementation plan](backtest-single-serialization-history.md) expands P2 against the journal-only baseline after PR #1034. Use that plan for implementation and acceptance; its journal-only assumptions supersede the older mode-selection references in this document.

The top three snapshots (RollingWindow, GetSNPSData, GetCDNSData) total 53,247,930 B, ~59.9% of observed node bytes. Total observed 88,962,591 B is not identical to persisted rows. Current observer encodes public JSON then parses for immutable snapshot, result rebuild and row encode repeat work. Profile CPU per stage and allocations first.

Candidate: internal immutable encoded-node snapshot representation for FULL capture, store validated public JSON fragment plus minimal envelope/outcome metadata; compose final row with a safe reviewed serializer that embeds only trusted validated fragments (not concatenating arbitrary user JSON). Or keep current object representation and optimize one redundant envelope pass if byte/logical equivalence proven. Preserve public serialization contract, property semantics, normalization, error sanitization, circular/deep diagnostics, BigInt/nonfinite/undefined, Unicode, dangerous keys, repeated node IDs/last-result semantics, execution order, timing and outcomes. Existing row serializer fallback for depth/limits must remain equivalent; preserve deterministic IDs and max row bound. Do not reuse mutable node outputs or skip observer for unchanged nodes. No node-specific shortcuts or dedup across events unless generic lossless design and separate benchmark justified. Keep canonical V2 wire format unchanged; no reader migration. Test byte equivalence when stable, otherwise exact decoded public JSON + same error outcomes, independent source count and immutable observation at invocation time; both engines, loops/switch, errors and mutation after observation. Compare replay against own source payload (timestamps/timings differ across runs). Feature flag proposed; fallback to original serializer only before a run or exact equivalent per-row path, not silent partial capture.

Target: >=25% reduction in observe+serialization measured CPU/elapsed under controlled same workload, no increase in record failures or RSS >10% without documented tradeoff. Keep OFF <=5% regression. Aim ~1 s or more after-init improvement; measure rather than promise.

## 6. P3 — financial finalization optimization

Current 2.619 s includes multiple sequential network calls; not enough evidence yet to blame computation. First safe candidate: combine metrics and metrics_updated_at in same guarded update if contract equivalent, retain idempotent report state checks. Move repeated OHLC schema probe to validated readiness/version check with fail-closed behavior (migration mismatch still blocks financial writes; reconnect/version invalidation). Do not just suppress check. Profile daily aggregation/trade mapping and reduce redundant copies only if exact reports preserved.

If network is dominant, design bounded owner-fenced report RPC / staged batch commit as separate reviewed migration. For small payload, one transaction verifies report/parent/owner lease and cancellation, writes metrics/trades/equity with deterministic existing IDs/upsert semantics, freshness and report completion atomically. Large reports use bounded byte/row batches with staging keyed by report + owner/generation; final commit validates expected counts/identity and publishes report atomically; never unbounded JSON payload or transaction, never expose partially written report as completed. Keep existing parent terminal protocol, cancellation precedence and journal seal checks; no financial/report persistence moved after successful completion. Avoid unguarded parallel upserts that continue after cancellation; no new SECURITY DEFINER endpoint broadly callable; review grants/RLS and validate internal ownership. Preserve existing live strategy data (mode=backtest only), metrics_context and report/UI schema. Migration only with explicit approval, separate forward file, isolated testing. Test ambiguous RPC response/retry, duplicate IDs, cancellation/lease loss before and during writes, partial failure, existing completed report, no live/report cross-tenant mutation. Compare exact orders/fills/trades, positions/cash/equity/daily OHLC, Sharpe/Sortino/PSR, commissions, slippage and all existing metrics with appropriate float tolerances. No fee or slippage change.

Proposed target <=1.5 s median finalization if network evidence supports it, no financial parity regression. Prioritize simplest safe change, defer larger RPC if gain too small.

## 7. P4 — SQLite journal tuning (after P2/P3 measurement)

Current 1 MiB/256 rows/250ms; 121 sealed segments; 120 byte-limit flushes; append ~2 s inclusive commit ~1.76 s. Benchmark 1/2/4 MiB ordinary block, 256/512 events, age 250/500ms, within current V2 read/pack limits and bounded memory. Larger batches reduce commit count but increase lost uncommitted prefix on crash, queue latency, WAL/checkpoint space, peak RSS and remote block read cost. Keep synchronous FULL and exclusive lifetime ownership; no weaker durability. No unbounded parallel SQLite writers or unbounded producer queue. Evaluate checkpoint policy only with real allocated bytes, pending checkpoint growth, full-disk/close/recovery tests; record worker CPU and native memory. Do not change max row or storage verification protocol. If incremental vacuum/reclamation delays future run, measure bounded maintenance vs capture contention, schedule fair work with explicit capacity reserve. Preserve default proven profile until controlled results and crash gates pass. Goal >=20% append improvement (~0.4s in this workload) only if worth added complexity. Do not sacrifice correctness for marginal gain.

## 8. P5 — scale, correctness, operational rollout

Finish original W5 tests before expanding native journal rollout: actual Windows crash at before/after commit and seal, ack/reclamation interruption, disk full, ACL/link rejection, Linux regression, storage outage with DB healthy, clear/expiry races, quota-blocked retry, rollback recovery, exact V2 reader, repeated financial parity. Verify local_removed and physical allocation/reusable pages separately. Add 100k/1M+ event and concurrent workloads within configured limits or explicit rejection. Active-run streaming/reclaim H02/F3-B conditional production requirement, dedicated backtest workers H10/F6, per-user retention/pinning/usage remain separate prior plan gates. No claims 1,000-user production ready from one successful reference. Test cache memory alongside journal worker and live/queue workloads; do not introduce live trading latency or cache eviction of critical state. Track backlog age, remote errors, quota and local free disk; preserve verified remote ack before local deletion. Rollback cache to off; serializer/profile to previous for new runs; keep existing journal recovery/reader running. Default database remains until owner approves. No production destructive cleanup.

## 9. Delivery sequence and acceptance summary

| PR | Scope | Gate |
|---|---|---|
| P0 | Instrumentation + repeated baseline + W5 fault/reclaim checks | Actual metrics, exact payload and financial reference |
| P1A | Provider cold-fetch profiling and justified tuning | No pagination/boundary/auth regression |
| P1B | Exact-range authorized bounded L1 cache | Warm hit <=2s fetch target; identical dataset and strategy |
| P1C/D | Shared cache / overlap chunks only when justified | Licensing, capacity, outage, correctness and measured gain |
| P2 | Generic lossless snapshot serialization | >=25% targeted encoding improvement, exact decoded history |
| P3 | Profile and simplify financial persistence | <=1.5s target, owner/cancel/transaction correctness |
| P4 | Bounded journal batch experiments | >=20% append improvement if justified; FULL durability preserved |
| P5 | Fault/load/canary and rollback report | Repeated results and owner approval, wider production gates explicit |

Proposed end targets for reference workload: warm initialization <=3s, execution 8–11s stretch goal (currently 13.447s), combined warm 11–14s stretch goal; initial cache-only target <=17s. Cold total target conditional on provider measurement; do not present warm result as cold performance. Actual archive availability measured independently; full remote coverage must eventually reach 15,018 under healthy services, no detailed child DB inserts for archive mode, no missing local durable events. Financial results must match controlled baseline (148.21% rounded, 1,838 reported trades, all actual report/order/equity values verified). No unsafe reduction in data, history detail or durability.

**Decisions pending:** cache storage/license/TTL, provider-specific tuning, finalization migration and batch profile require evidence and approval. Recheck the current dev branch before each subsequent implementation phase.


## Initial implementation

The initialization summary reports provider HTTP requests, failures, reported response bytes, credential and authorization time, pagination waits, response transformations, broker postprocessing and normalization. Completed Alpaca pages are counted before a later page can fail. The failed-fetch summary captures a snapshot at the point initialization exits. Durations are summed across requests and can overlap. Candle fetch wall time measures the critical path separately. Set `BACKTEST_BENCHMARK_DATASET_DIGEST=true` when comparing controlled runs to record the SHA-256 of the aligned input and the time spent hashing it.

The candle path merges already sorted warm-up and strategy data and keeps the strategy candle when source timestamps match. Alpaca pagination appends each page into a single per-symbol buffer. History retains its observed snapshots and public result validation while assembling result and outcome maps together. Report freshness now shares the existing metrics update, and equity batches check cancellation before each write.

The SQLite summary reports IPC attempts, transferred bytes and confirmed commits separately. Transferred rows with unknown commit outcomes remain unconfirmed. The append duration includes worker and IPC time, and the reported explicit checkpoint time is part of the space check. Allocation and reusable space are samples of the spool before writes. The archive worker reports confirmed publication progress and local reclamation with the same run ID as the execution logs. It estimates backlog age when retention is configured and reports retrying uploads separately from admission readiness.

Exact-range caching requires provider entitlement and retention rules. Cold request-policy changes, shared caching, larger persistence changes and SQLite batch-profile tuning require the planned measurements or approvals. Native durability, exact readback, financial parity, controlled benchmarks and production rollout are pending.
