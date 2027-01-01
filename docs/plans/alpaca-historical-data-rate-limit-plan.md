# Coreza — Alpaca historical data reliability and performance implementation plan

**Date:** 2027-01-02 | **Target branch:** `dev` | **Status:** Proposed; documentation only. No runtime implementation, live API calls, database changes, deployments or test execution performed.

## 1. Review basis
Reviewed main at commit a29aaf4fc6e521bf6990cb0af47ccef33643102f and fetched the same eight central implementation files from dev, with identical contents. Use dev as the implementation base and revalidate its HEAD when starting. Repository inspection was read-only using GitHub; this is a static review of the relevant execution path, not a full runtime reproduction. The reported failing backtest returns HTTP 429 for `broker:alpaca:get_candle:AAPL`, not the specific HTTP endpoint. The incident still reproduces after increasing Page Size from 1,000 to 10,000; therefore lowering request count is not an adequate fix. On 2027-01-02 the same eight central source blobs were fetched again from `dev` and remain unchanged from the reviewed snapshot. The user's actual Alpaca quota, concurrent request traffic, response headers and deployed commit are not known.

## 2. Code evidence and diagnosis

All source links point to the reviewed immutable main snapshot; equivalent dev source was verified again when preparing this plan. Revalidate current dev before each implementation PR. Related work: [backtest-next-performance-optimization.md](backtest-next-performance-optimization.md) (historical fetch profiling and cache design) and [alpaca-regular-session-partial-candles.md](alpaca-regular-session-partial-candles.md) (separate candle correctness work). This plan operationalizes their historical retrieval reliability overlap; do not build competing schedulers or caches.

| Finding | Evidence |
|---|---|
| Unbounded parallel range fanout | [BacktestExecutor.ts:420–550](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/backtest/BacktestExecutor.ts#L420-L550). One promise per symbol; another Promise.all for warm-up and strategy. Five or ten logical ranges are active, depending on warm-up. |
| Request-scoped throttle, not shared provider quota | [BrokerExecutor.ts:59](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/nodes/executors/BrokerExecutor.ts#L59), [1032–1104](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/nodes/executors/BrokerExecutor.ts#L1032-L1104). Each pagination loop waits 350 ms between pages, but first pages are immediate. Independent instances, other workflows and calendar requests do not share the delay. |
| No rate-limit recovery in reviewed path | [BrokerExecutor.ts:184–202](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/nodes/executors/BrokerExecutor.ts#L184-L202), [871–922](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/nodes/executors/BrokerExecutor.ts#L871-L922). 429 increments counter, propagates error; no Retry-After/reset-aware wait, page retry, shared cooldown. |
| Full native bars before regular-hours filtering | [Alpaca operations.ts:252–321](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/brokers/alpaca/http/operations.ts#L252-L321). GET /v2/stocks/bars forwards symbols, timeframe, bounds, feed, adjustment, sort, limit and token, not an extended-hours query. Finalize filters after all pages. |
| Extra calendar calls and duplicate calendar dates | [helpers.ts:18–85](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/brokers/alpaca/helpers.ts#L18-L85). Each nonempty regular-session result calls /v2/calendar with derived first/last dates. Default trading host is paper unless input.environment is live; fallback to other host only on 401/403. No memoization or shared limiter here. Calendar has separate host and potentially separate quota. |
| Date splitting | [Alpaca config.ts:19–34](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/brokers/alpaca/http/config.ts#L19-L34), [HistoricalDataService.ts:89–171](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/marketData/HistoricalDataService.ts#L89-L171). Alpaca has no provider fetchRange splitter; each symbol/range gets one sequential token chain. Optional warm-up is split separately; previous-bars expansion is another service API, not the current BacktestInit fixed-duration path. |
| Pagination defaults / safeguards | [marketDataContract.ts:6,114–125](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/brokers/alpaca/marketDataContract.ts#L114-L125). Default page size 1,000; allowed maximum 10,000; max_pages default and upper bound 100. Service rejects incomplete pagination; preserve. Broker concatenates rows by symbol; no explicit repeated-token guard. |
| Duplicate work / cancellation | [BacktestExecutor.ts:510–570,921–932](https://github.com/Coreza-io/coreza/blob/a29aaf4fc6e521bf6990cb0af47ccef33643102f/coreza-backend/src/backtest/BacktestExecutor.ts#L510-L570). Exact trimmed symbol duplicates removed, not canonical case aliases; warmup/strategy overlap at inclusive boundary deduped after fetching with strategy precedence. On one failure Promise.all rejects without itself cancelling/joining siblings; externally supplied AbortSignal exists. |
| No candle cache in direct path | HistoricalDataService calls BrokerExecutor for every range without persistent or exact-range single-flight lookup. BrokerExecutor order cache is unrelated. No cache on calendar path. |
| Existing telemetry | HistoricalDataService.ts:31–37, BrokerExecutor.ts:157–207, 1046–1104, BacktestExecutor.ts:537–550 and 709–717. Request/failure/429/page/bytes/latency/normalization/credential/postprocess metrics are present. Failure summary may snapshot before siblings settle. |
| Existing semantic defect outside this PR | helpers.ts:76–82 retains any hourly bar intersecting session, not strictly inside. A 09:00–10:00 NY native bar may contain premarket data. Do not change behavior in rate-limit PR; separate approved candle correctness scope, including cache version if changed. |

Alpaca historical bars contract: https://docs.alpaca.markets/us/reference/stockbars — limit 1–10,000 across symbols, inclusive bounds, response may have fewer than limit, tokens determine completeness; multi-symbol results sorted by symbol then timestamp. Plan quotas: https://docs.alpaca.markets/us/docs/about-market-data-api — Basic 200/min, Algo Trader Plus 10,000/min. Typical extended trading session hours: https://docs.alpaca.markets/us/docs/245-trading-for-trading-api. Do not assume the account's actual limit or infer it solely from SIP.

## 3. Workload estimate (not measured)
Five years ~1,260 sessions, 7 intersecting regular hourly buckets/day, up to ~16 typical pre/regular/post hourly buckets/day under a full coverage assumption. Actual returned bars depend on trades, provider coverage, early closes, data revisions and response size. No warmup assumed.
- Retained ~8,820 bars per symbol, ~44,100 total.
- Illustrative raw ~20,160 per symbol, ~100,800 total. 1,000 limit gives at least 21 pages/symbol, ~105 market-data GETs, plus up to 5 successful calendar GETs (and possible host fallback). 5,000 -> ~25 + 5; 10,000 -> ~15 + 5. Pages may be short with a continuation token; estimates are not guaranteed counts.
- 350 ms per loop is ~171/min ignoring network latency; five loops ~857/min, ten ~1,714/min hypothetical rates. Finite single-run workload may be below 200 calls, so concurrency alone does not prove this specific isolated failure. Quota could already be partly consumed, another backtest/agent/manual/live request could share the key, calendar endpoint could have separate restrictions, or provider could return smaller pages. Need request-level evidence to attribute.
- Retry whole run currently re-fetches successful pages; 429 can amplify load in repeated attempts. Increasing page size reduces volume but does not fix pacing/recovery.
- Page Size 10,000 has already been tested and did not resolve this incident. Do not propose another page-size change as a fix. Waiting for the quota window to reset and isolating other traffic may aid diagnostics, but cannot guarantee recovery. Never rotate keys to evade quota.

### 3.1 Immediate incident diagnostic matrix (S0)

Use the same authorized credential, same feed (SIP), same adjustment, no warm-up unless explicitly testing it, page size 10,000. Isolate other jobs using that key as far as practical and allow the quota window to clear between attempts. Record credential plan (not secret), deployed commit and test timestamps. Prepare mock versions for all cases; staging use requires an authorized test credential and normal quota-safe traffic, not an artificial rate-limit flood.

| Case | Symbols | Range | Extended hours | Interpretation |
|---|---|---|---|---|
| D1 | AAPL | 2025-12-01 to 2026-01-01 | Enabled | No regular-hours calendar filter; if 429 persists, inspect market-data endpoint/quota and external traffic. |
| D2 | AAPL | Same month | Disabled | If D1 succeeds and D2 fails, inspect calendar GET/fallback first; outcome alone is not proof because quota state can differ. |
| D3 | AAPL | 2021-01-01 to 2026-01-01 | Disabled | Isolate longer token chain and calendar range. |
| D4 | SPY, QQQ, AAPL, GLD, SLV | Same five years | Disabled | Reproduce reported workload and concurrent symbol fanout. |
| D5 | Same five symbols | Same five years | Disabled; nonzero warm-up | Test nested fanout, boundary overlap and additional calendar calls. |
| D6 | Two identical D4 runs sharing one key | Same range | Disabled | Mock pre-consumed quota and overlap; do not purposely overload a real endpoint. |

Capture existing `Candle fetch ended before initialization` and `BacktestInit timing` structured summaries, especially httpRequests, completedPages, httpFailures, rateLimits, paginationWaitMs, brokerPostprocessMs and returnedBars, plus the new endpoint-level fields. A failed first bars request, failure on a later continuation page and failure during calendar postprocessing all currently share a historical node ID; do not infer endpoint merely from that ID. A 10,000-bar page can still be short, trigger a rate limit on the first request, or leave calendar request counts unchanged.

Example safe diagnostic line (illustrative, not actual telemetry):

~~~json
{"provider":"alpaca","operation":"get_candle","requestKind":"calendar","host":"paper-api.alpaca.markets","endpoint":"/v2/calendar","status":429,"page":null,"attempt":1,"retryAfterMs":null,"rateLimitRemaining":null,"completedPages":3,"recovered":false}
~~~

## 4. Architecture target

Backtest Init / manual broker node / AI read / other approved Alpaca market-data GETs -> existing authenticated BrokerExecutor -> provider quota admission (all physical GET attempts incl first/retry) -> measured HTTP transport -> validate -> pagination commit -> regular-session calendar service (own correct quota domain) -> normalize -> existing warmup and replay logic.

Keep one source of truth for quota by actual credential/account and provider quota domain, not workflow ID, symbol, node, credential display name or executor instance. Use server-side HMAC fingerprint of the authenticated provider key with deployment-stable secret, never log or expose raw key or fingerprint in public metrics. Resolve authorization before scheduling or cache access; separate quota identity from tenant-scoped cache identity. If provider documents account-level or shared-host quota, use compatible account scope or conservative combined bucket. No assumption about separate calendar quotas without observed/documented evidence. Limit market-data traffic and calendar scheduling without introducing any new retry or delay in financial mutation path. Inventory other Alpaca read paths/services and clients sharing credentials; external applications cannot be governed, so rely on response feedback and conservative headroom.

### 4.1 Minimal architecture and ownership

~~~mermaid
flowchart TD
    A[Backtest Init] --> B[HistoricalDataService]
    B --> C{Complete authorized range cache?}
    C -->|Hit - S4| R[Existing normalization and replay]
    C -->|Miss| E[Authenticated BrokerExecutor]
    E --> P[Sequential native bar pages]
    P -->|Complete| F{Regular hours filter needed?}
    F -->|Yes| K[Calendar fetch or authorized reuse]
    K -->|Complete sessions| R
    F -->|No| R
    subgraph Transport[Common allowlisted read transport]
      Q[Physical GET admission] --> H[Measured HTTP attempt]
      H -->|Retryable 429| W[Shared cooldown and bounded retry]
      W --> Q
      H -->|Success| V[Return response to original caller]
      H -->|Terminal error| X[Fail original caller]
    end
    P -. Each page .-> Q
    K -. Cache miss .-> Q
    M[Manual node or AI historical tool] -. Registered get_candle operation .-> E
~~~

All successful physical GETs return to their original caller: pagination validates and commits the next bar page; calendar fetching validates sessions, then filtering/normalization continues. Manual/agent routes retain their existing results; replay is only for Backtest Init. Repeated pages or calendar failures cannot silently produce partial data. The optional historical candle cache is not needed to make the cold fetch reliable. Keep provider-specific behavior in the Alpaca adapter rather than embedding an Alpaca assumption across every broker.

### 4.2 Proposed first-release policy (explicit provisional defaults)

| Control | Starting proposal | Enforcement / failure behavior |
|---|---|---|
| Requests per minute | 150 for unknown/Basic known quota (less when feedback/known limit requires) | Evenly paced ~400 ms between admissions; conservative rolling-window accounting and no startup burst. Never automatically raise beyond verified quota. |
| Concurrent physical GETs | 2 per known quota identity | Shared across admitted workers; separate process-wide and per-run bounds to prevent many identities from exhausting resources. |
| Concurrent Backtest Init range chains | 2 per run | Use existing output ordering; sequential pages in each chain. |
| Request timeout | Existing 30 s max | Also bounded by remaining page and run deadline; cancel actual HTTP transport. |
| Attempts per GET | Maximum 5 including initial attempt | Every attempt must reacquire shared quota/inflight permit. Only explicitly retryable read errors. |
| Cumulative page deadline | 180 s proposed | Includes queue, HTTP and retry waits, bounded by parent deadline; do not send before provider reset. Profile and configure full-range/run deadline without silently truncating large valid histories. |
| Backoff without reliable provider delay | 1 s base exponential with full jitter; cap fallback interval at 60 s | Cap applies only to fallback, not a longer valid provider-mandated cooldown. |
| Queue/registry | Finite by run, tenant, identity and process | Choose numeric caps after measured payload/resource budgets; overflow returns structured busy result. No unbounded promise queues/maps. |
| Page-size policy | 10,000 candidate for new Backtest Init configuration, subject to profiling in S3 | Keep prior explicit values and validation. Not a reliability fix. |

Use monotonic local time for elapsed deadlines and provider/Redis time only for explicitly validated absolute reset semantics. Apply header feedback conservatively: validate units and reasonable ranges, do not treat absent/malformed headers as a new quota, do not let late stale success clear a newer cooldown, and charge aborted/uncertain dispatches as attempts. If a valid cooldown exceeds an individual waiter's deadline, fail that waiter without shortening cooldown for other runs.

## 5. Implementation stages (PR gates)

### S0 — Evidence and deterministic baseline (P0)
Extend existing timing metrics, no new per-bar log:
- Safe host + endpoint template, operation, range, effective feed/adjustment, limit, page ordinal, request kind (bars/calendar/fallback), raw and retained count, token-present boolean, status, duration, request attempt, limiter wait, queue/inflight depth, allowlisted numeric/validated rate limit remaining/reset and Retry-After; optional sanitized provider request ID. Never log query tokens, auth headers, keys, full Axios error/config, response bodies or raw credential IDs.
- Capture first failing endpoint, prior completed pages, header state before/after, final settled metrics. Header names and units must be verified against actual provider behavior; parse both Retry-After delta seconds and HTTP-date, rate-limit reset only when representation documented/validated.
- Reproduce exact configuration against mock provider; tests simulating pre-used quota 150/200, 429 on AAPL page N, calendar 429, simultaneous backtests. Record actual raw bars and post-filter bars against exact workflow, include warmup setting. For authorized staging, use one credential and controlled single vs shared concurrent runs without deliberately flooding provider. No live broker order requests. Record data hash via existing BACKTEST_BENCHMARK_DATASET_DIGEST flag.
- Acceptance: pinpoint endpoint and reason with request summary; do not claim actual failure proven until runtime evidence.

### S1 — Shared admission and retry (P0; minimum release gate)
Propose `coreza-backend/src/marketData/AlpacaReadScheduler.ts` with a small request-transport adapter registered for explicitly allowlisted read-only market-data operations and calendar calls; names are proposed, not existing modules. Keep existing financial effect wrappers untouched. In the first PR allow only authenticated Alpaca stock and crypto historical bar GETs explicitly supported by `get_candle`, and its validated calendar GET/fallback; audit other quota-sharing GET call sites and enroll only after confirming endpoint/operation safety and quota compatibility. Do not silently schedule trading reads or any financial mutation. Scope any later inclusion to the documented quota domain.
- Per-credential/quota-domain bounded FIFO/fair queue across runs with max 2–4 outstanding GETs (start 2), paced admission (initial 150/min for unknown/basic, ~400 ms between admissions, no large burst), bounded per-tenant/workflow queue and deadline; configure verified entitlement ceiling, adapt downward from headers and shared cooldown, not automatically increase above verified limits. Concurrency alone is not rate limiting.
- Scheduler admission includes initial page, all pages, calendar/fallback and retries; remove/skip the redundant generic 350 ms per-loop sleep only when shared Alpaca scheduling is active. Preserve other broker behavior.
- On retryable 429: update shared not-before time using valid Retry-After/reset (choose conservative later applicable time), fallback bounded exponential backoff with full jitter, re-enter same quota queue on retry. Release concurrency permit while waiting. Use max 5 attempts including original and explicit cumulative deadline (proposed 180 seconds per page, bounded configurable run budget). If provider wait exceeds deadline, fail explicitly, do not send early. Handle 502/503/504 and transient network separately within same bounded GET policy; no 400/401/403/422 retries (existing calendar auth fallback remains scoped).
- Retries at physical page GET, using identical params/token and original authorized credential. Validate response before committing once; do not restart range; ignore canceled/late responses. Check repeated token/no forward progress, keep cap and strict completeness; never silently serve partial data. Initial explicit page_token handling should preserve manual resume semantics; current loop starts null but base params can carry token. Validate repeated continuation relative to initial token.
- All waiters abortable while queued, cooling down, in-flight or awaiting response; release permit in finally, clear idle keys, cap registry. No retries on order placement, cancel, position close, trading mutations. Preserve 30s HTTP timeout or tighten only with measured evidence.
- For one Windows/local backend, process-wide singleton is sufficient only if it owns all scoped calls. For multi-process/cloud, use existing approved Redis coordination with atomic server-time admission/cooldown, finite lease/TTL and fencing/release keyed by HMAC. Use lightweight state not candle payloads. No per-worker fallback that bypasses shared quota when Redis unavailable; fail/defer historical reads or explicit proven single owner. Validate mixed-version rollout; avoid double-dispatch while workers upgrade. Do not modify live trading Redis critical state or scheduling on this task. Account/user-level quotas must be verified; when only a key-level identity can be proven, document residual aggregate traffic and conservatively bound/defer rather than claim full account enforcement.
- Acceptance: mocked sliding-window quota never exceeded by governed requests, cooldown shared by workers, exact page retried, no auth failures retried, bounded waits, no trading mutation changes.

#### S1 transport integration and state contract

Use existing request instrumentation, not an Axios-wide global interceptor. `BrokerExecutor.ts:504–533` currently creates its transport before credential lookup; `596–640` resolves credentials and constructs authenticated headers. Bind the new read adapter **after authorization** and before invoking the registered operation, using the effective resolved host, provider, operation and actual method. Wrap only the measured read transport passed both to pagination/single-request branch (712–750) and to finalizeResult (768–771). The timing counter must see each physical attempt; retry overhead is measured separately. Validate the actual host/path and method on each invocation, including redirects: prevent redirect-based quota bypass or credential forwarding for governed calls. Do not rely exclusively on the operation name, node label or Axios method defaults. Audit custom adapter paths and ensure the new transport is not used by any order/close/cancel/reconciliation mutation. Preserve existing consent, credential lookup, tracing, validation and error contracts.

A scheduler state for a quota identity contains only bounded admission/cooldown/inflight bookkeeping. For a standalone process, use one shared instance per process, not one per BrokerExecutor. For a deployment with more than one request-owning process, atomic coordination is required across workers. In Redis, use a compact atomic script with server-time admission and monotonic update of next eligible instant; remove expired permits without permitting an in-flight request to outlive its lease. Make release idempotent with a unique owner token. Account for lease/timeout races, canceled admissions and Redis acknowledgement ambiguity. A lost/unknown permit is not permission to dispatch; re-acquire only after known ownership or conservative expiry. Treat dropped quota/cooldown state after Redis restart/failover as unknown, hold/defer admission for the applicable quota window or explicitly re-establish a safe server-side admission epoch. Do not assume Redis Sentinel replication guarantees exact quota durability. Bound command time; no unbounded local fallback on coordination failure. A shared atomic permit controls *physical attempts*, not logical pages; local fairness/limits still apply. Coordinate through approved existing Redis facilities only after verifying isolation and failover; see `coreza-backend/src/config/redis.ts` (queue/cache settings and common REDIS_URL fallback). No new DB tables, queue framework or dedicated service required for the baseline unless capacity testing proves otherwise.

Retry state machine: QUEUED -> ADMITTED -> SENT -> RESPONSE -> VALIDATED (append once) or RETRY_WAIT -> QUEUED; CANCELED/TERMINAL at any waiting step. On 429, mark shared cooldown before releasing/waking other requests. Retry uses the identical canonical parameters, page token and auth scope; completed earlier pages remain staged in memory. Before dispatch ensure the original authorization is still valid under existing credential policy; if rotated, revoked or incompatible, fail/restart explicitly rather than merge under a new credential. Never silently continue from a different feed/adjustment or credential entitlement. Logical page count advances only after valid successful response. Distinguish physical attempts, successful responses and committed pages. Disallow repeated next tokens including cycles; preserve valid empty/short pages with a next token; a successfully terminated chain is the only complete result.

Return structured error details on terminal failure while retaining the existing result contract and outer historical range message. Proposed code families (final names follow repository conventions): BROKER_RATE_LIMIT_EXHAUSTED, HISTORICAL_FETCH_BUSY, HISTORICAL_FETCH_DEADLINE, HISTORICAL_FETCH_COORDINATION_UNAVAILABLE, HISTORICAL_PAGINATION_INCOMPLETE. Include safe provider/endpoint kind, status, number of attempts, retryability and remaining cooldown if known. Do not leak authorization, saved key names, opaque page tokens or provider raw response. Cancellation follows existing canceled-workflow semantics, not a fake broker authentication failure.

### S2 — Structured BacktestInit fetch orchestration (P0)
BacktestExecutor.ts: replace unbounded fanout with bounded range tasks, proposed max two active range chains per credential group/run; global HTTP scheduler remains authoritative for concurrent runs. Keep output symbol order and warmup/strategy structure. Local child AbortController linked to existing user cancellation; first terminal failure cancels queued/inflight siblings and awaits settlement, preserving primary error and final counters. A failed run never reaches replay. Single flight shared tasks use waiter-aware cancellation later. Avoid start/end or financial logic changes. Canonicalize validated symbol identity before dedup; preserve original reporting order and case behavior where semantically required. Verify no request after cleanup.

#### S2 acceptance scenarios

- Make AAPL fail terminally while SPY is sleeping, QQQ is queued, GLD is in-flight and SLV has completed. Abort only the affected run; no late success can publish a partial initialization. Join all range tasks, unwind timers/permits, preserve AAPL's original terminal error and then emit final counters.
- Cancel a run while its retry is waiting. Another run using the same key may continue after the shared cooldown, without inheriting the canceled run's child signal.
- Execute the same fixture with one chain vs two; compare aligned input digest, strategy and warm-up counts, event order and historical range semantics. Keep non-Alpaca scheduling/semantics unchanged unless separately tested and approved.
- Backtest start and completion must not depend on optional Redis candle-cache availability. Quota coordination itself is a safety dependency when distributed.
- Preserve existing cancellation and result semantics for user cancel vs provider terminal error. Do not misuse the user cancellation controller for sibling cleanup.

### S3 — Reduce avoidable requests (P1)
1. Raise default internal Alpaca page size for newly configured backtests to 10,000 after bounded payload profiling; preserve saved explicit page size including 1,000; keep validation and UI description (page size, not bar count). Coordinate contract default vs BacktestInit-specific default; avoid surprising general manual/agent behavior.
2. Add range-scoped calendar single-flight and a bounded, authorized TTL cache for normalized sessions by effective provider trading environment/credential entitlement, NY date bounds, calendar version. Use safe normalized request bounds or covering session window; existing actual first/last bar dates can vary by symbol. Coverage must represent successful returned range including holidays. Share only with proven equivalent scope; apply DST/early closes exactly. Keep current overlap filter, no partial reconstruction here. Do not reuse expired/corrupt calendar or cache errors. Calendar requests go through scheduler.
3. Combine warmup and strategy only if parity proves identical source timestamps, inclusive boundaries, strategy-wins on duplicates, candle close-time alignment, latest availability cutoff and cap. No generic date splitting: daily slicing would increase requests. Keep separate ranges if combined page cap or memory would be exceeded.
4. Preserve no-data vs malformed response; match requested canonical series explicitly rather than unconditional BarSeries[0] before enabling multi-symbol. Confirm valid empty provider response and reject unexpected series/corrupt payload.

### S4 — Authorized candle cache / duplicate suppression (P1)
Propose HistoricalRequestIdentity, HistoricalDataCache and HistoricalCacheCodec as in existing docs/plans/backtest-next-performance-optimization.md. Implement only after effective request normalization and authorization; if unclear, bypass cache.
- Exact-range bounded local memory cache first with single-flight. Scope by verified user/tenant, credential record identity and version, provider/environment, entitlement, symbol, asset type, interval, feed, adjustment, currency, session flag/calendar version, timezone, canonical bounds and cutoff semantics, provider defaults/schema/normalizer version, revision/as-of when available. Page policy must not bypass invalid/incomplete request validation. No raw secrets, no cross-user cache by default.
- Mark complete coverage, manifest, count, digest/fetchedAt/expiry; immutable values or safe clones. Only cache validated complete normalized data. Empty only when explicitly valid, short TTL. Never cache failures, partials, cancellations, 429, stale data as success. TTL/retention subject to provider terms, entitlements and revisions/corporate actions; no persistent caching until licensing confirmed. Optional cache outage is miss, not quota bypass.
- Waiter refcount: one cancel does not cancel other clients; abort underlying when last leaves or deadline expires, remove settled/failed entries. Bound keys/bytes, requests and decompressed data. Metrics cache hits/misses, joined waiter counts, evictions, age. No per-bar SQL/Redis.
- Shared cache or interval-chunk coverage only if measured need and approved isolation/capacity. Never bulk-fill Redis used for live trading/queue durability. Keep cold run correctness standalone.

### S5 — Optional multi-symbol fetch and large range partitioning (P2)
Existing stock adapter already accepts comma-separated symbols and merges page rows by symbol. Backtest uses single symbol requests, agent contract deliberately single symbol. Add only a backtest-specific batch API returning map per expected symbol, preserve individual validated series and no-data decisions. Alpaca limit is total per page, not per symbol; token may spend entire page on AAPL before others. Total bars unchanged, batching saves request overhead and last-page underfill but not 5x automatically. Bound group size based on raw count/page budget, not number of symbols alone. If a requested range exceeds existing 100-page cap, either explicitly reject with actionable guidance or partition into measured month/year intervals only when justified, keeping token chains independent and local half-open merge rules. No arbitrary concurrent day splitting; provider API inclusive endpoints require dedup. Keep non-Alpaca and agent/manual semantics intact. No silent missing symbols, truncated ranges or fabricated candles.

## 6. Implementation PR sequence and scope boundaries

| PR | Stages | Expected touched code | Required exit |
|---|---|---|---|
| A — diagnose | S0 | HistoricalDataService metrics, BrokerExecutor safe HTTP traces, BacktestExecutor final summary, diagnostic tests | Endpoint-level 429, request and page counters reproducible on fixtures, no secrets logged. |
| B — historical reliability (merge blocker) | S1 + S2 | New smallest viable Alpaca read scheduler/transport, BrokerExecutor integration, Alpaca calendar helper, BacktestExecutor structured fetch, existing result mapping | Rate, retry, abort, pagination and finance regression gates on local/standalone and supported cloud topology. |
| C — request efficiency | S3 | Alpaca calendar helper/small run cache, BacktestInit page-size defaults only if justified, matching tests | Same dataset and fewer redundant calendar/HTTP calls; unchanged saved settings. Warm-up combine only if proven. |
| D — authorized candle reuse | S4 | Existing historical service boundary, bounded exact-range cache/identity, credential authorization and tests | Same authorized data digest, zero historical API calls on valid exact hit, no cross-scope leakage. License/freshness verified. |
| E — optional batching | S5 | Alpaca-specific batch range fetcher, canonical per-symbol results and paging tests | Measured advantage over C/D; do not proceed if no benefit. |

Use docs/plans/backtest-next-performance-optimization.md as the parent performance roadmap. Do not change existing history persistence, order ledger, queue, broker-managed placement, cash/margin, fills, reporting calculations, journal archival or database baseline. This plan authorizes documentation only; implementation should follow repository rules and a separately approved development PR. Stay on dev; no merge to main or deployment as part of this plan.

## 7. Test plan and merge criteria
Use existing tests/historicalDataService.test.ts for related normalization/lookback regression; introduce scheduler, transport retry, calendar and end-to-end BacktestInit tests. Run repository's documented test/typecheck/lint scripts on dev before each implementation merge: from `coreza-backend`, `npm test -- --runInBand`, `npm run build`, `npm run lint`, and `npm run validate:module-boundaries`; run focused Jest tests first (`npm test -- --runInBand tests/historicalDataService.test.ts` plus the new/updated tests). From repository root run `npm run validate:nodes` and `npm run build` if Backtest Init node metadata/UI changes. Report actual pass/fail and pre-existing failures; never claim unrun checks.
- Fake clock/mock server: five/ten chains with 1,000 pages; five simultaneous backtests sharing identity; different identities isolated; same key under different saved names shared; quota initially mostly used; exact rolling window/pacing, no first-page bursts; header missing/malformed; numeric/date Retry-After; long waits/deadline; reset skew; multiple 429 responses; 503/network retry; 400/401/403/422 terminal; retry page N identical; cancellation before admission/during backoff/inflight; cap and repeated token; partial/empty page with token; no duplicate committed rows.
- Calendar: duplicate bounds one underlying call; same key different environment quota rules; auth fallback only on 401/403; holidays, DST, early close; malformed response/429; daily and crypto behavior unchanged.
- Backtest: five-symbol exact user case, page size 1,000 and 10,000; warmup 0 and >0; inclusive boundary; exact date-only and explicit end semantics; symbol order/case; no partial replay; cancellation drains siblings; compare normalized source digest, aligned events, trades, equity, fees and report metrics against a baseline whenever identical provider snapshot used. Keep session selection behavior unchanged.
- Cache: auth revocation/rotation, SIP vs IEX, adjustment, time range, timezone/version, incomplete data, license TTL, eviction, mutation, cross-tenant separation, single-flight cancellation, optional cache outage.
- Cloud: multi-worker atomic pacing, Redis outage/restart, lease expiry, mixed version; no rate-limit bypass; bounded queue memory and tail delay; no impact on live trading mutation tests.
- Quantitative targets (proposed, not measured): zero terminal 429 in controlled within-budget mock run; 100% data parity; no orphaned HTTP tasks on terminal failure; at most two initial active chains per run, configurable; page 10,000 measured reduced requests without excess memory; calendar calls reduced to one per equivalent range/credential scope; exact authorized warm cache hit zero bars GETs; report p50/p95 cold/warm init and queue wait over at least five trials, avoid interpreting tiny-sample p95 as robust. Existing page caps remain explicit safety boundaries.

## 8. Rollout / operations
1. Implement S0 first; reproduce and record endpoint in isolated testing.
2. Land S1/S2 together behind configuration with local and cloud validation; default on for Alpaca data reads after gates. Roll out dev Windows single process, then staging multi-worker. No DB schema migration or financial ledger changes.
3. Measure request count and latency before S3. Enable calendar dedupe first, then new defaults only as validated. S4 opt-in until license/capacity approval. S5 only if measured benefit.
4. Monitor 429 count/rate and recovered-vs-terminal split, per-run requests/pages, queue delay, scheduler rejected/cancelled, cap, raw-vs-retained rows, calendar/fallback requests, cache stats. Alert on terminal 429, exhausted retries, scheduler degraded, incomplete data, unexpected parity differences. Avoid high-cardinality secret labels.
5. Rollback optional caching and batching independently; preserve replacement shared limiter when disabling optimizations. If scheduler unsafe, stop/defer affected history requests instead of falling back to unbounded fanout. Do not modify production databases or live broker state.

## 9. Acceptance checklist / release sign-off

- [ ] Actual reported incident has a bounded, sanitized evidence record identifying which endpoint and quota signal caused the observed 429, or is explicitly called unverified rather than guessing.
- [ ] One controlled credential scope across all participating instances: rolling/paced quota invariant, no uncontrolled first-call burst, no bypass for retry or calendar.
- [ ] Mock recoverable 429s on first/later page/calendar complete with exactly the baseline dataset; retries exhausted produce a structured error and no partial replay.
- [ ] Cancellation and expiry remove queued work, cancel transport and drain the owning run without affecting other authorized runs.
- [ ] Deployment mode verified: Windows single owner and cloud multiple request-owning processes. Redis failover/outage tested without uncoordinated fallback. No sensitive identifiers in logs.
- [ ] Existing tests pass; no financial mutation retry, no changed order execution/fill semantics, no regression in backtest financial output on identical input.
- [ ] Cap/deadline/resource errors are explicit, not disguised as no-data. No provider data synthesized or session semantics changed.
- [ ] Measure with/without optional improvements, using the same reference fixture, warm-up, feed, adjustment, timezone, date boundaries and dataset hash. Document provider corrections that prevent exact real-world equality.
- [ ] S3–S5 independently gated and reversible. No caching licensed data beyond permitted retention or reusing data across tenant/credential scopes.
- [ ] Each production rollout has evidence, config and rollback record. Runtime terminal 429 incidence is measured, not guaranteed to be zero.

## 10. Final recommendation
First fix shared admission, safe page-level retries and cancellation (S0–S2). Then optimize calendar reuse and larger page sizes (S3), then exact-range cache if authorized (S4). Multi-symbol batching and date partitioning are optional measured optimizations, not required to fix the confirmed design defect. A single cold run may not exceed nominal minute quota, so use endpoint/header telemetry to confirm the specific incident rather than assigning causation solely to concurrency.

This is a documentation-only plan. No application code was changed, no test suite or real Alpaca request was run. Actual runtime rate-limit domain, plan entitlement, deployed revision and cache retention authorization remain unverified.
