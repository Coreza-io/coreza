# Live market L0 — PR #1040 review remediation

**Status:** proposed implementation plan; documentation only.
**Target:** dev via existing PR [#1040](https://github.com/Coreza-io/coreza/pull/1040).
**Implementation branch:** perf/live-market-l0-follow-up.
**Reviewed head:** 85262917cbb9c29821c593aa86cf839b0ba0f2a6.
**Parent:** [L0 follow-up performance fixes](live-market-l0-follow-up-performance-fixes.md); [live market-data performance and reliability](live-market-data-workflow-performance-and-reliability.md).
**Scope:** PR A measurement correctness, capture/reconciliation and verification only. No order-path optimization, no changes to broker payload, credentials, portfolio, indicator/state persistence, event delivery or ACK/retry semantics, database schema or new dependencies. Do not merge automatically. Recheck head and changed files before implementation.

## 1. Findings and baseline

- The current head adds dedicated Redis TIME probes (both services), operator opt-in, verification expiry, clock-health markers on ingress and history, bounded broker request roles and sampled runner traces, metrics capture and offline event-ID reconciliation.
- The original Codex finding (pendingAfter and unreadAfter overlap / unread after delivery) is addressed at reconcile-live-events.cjs:80–82. Keep this regression test.
- Clock offset, RTT and error bound are computed in both copies of liveClockHealth.ts:80–99 but only the probe outcome counter is exposed. The runbook requires recording actual uncertainty; a healthy boolean alone is insufficient for sub-5ms comparisons.
- Market observeIngress in market-stream-service/src/utils/liveTiming.ts accepts positive durations even if an XADD stream ID is ahead of the observed present (Redis auto IDs can inherit a previous future ID). Existing negative/nonfinite checks are useful but incomplete.
- reconcile-live-events.cjs:66–88 requires publication status for ACKed outcomes but allows newly appended unread entries to be labeled published and newly appended invalid entries with no outcome to be labeled published. It can also accept a newly appended pendingAfter entry with no read/reclaim evidence; an observed outcome awaiting ACK can have no history status. Distinguish missing evidence from genuinely unresolved obligations and from outcomes predating the capture. Do not equate an accounted backlog with a completed benchmark.
- capture-live-metrics.cjs records concurrent scrape start and process start, but not scrape end, capture identity or automatic before/after comparison. Existing runbook comparison is manual.
- Existing L1 hazards remain: false admission command result may proceed; ACK is attempted after terminal write failure; cache intent is not an independently proven durable OMS. No change to these behaviors in this PR. Report, do not blindly replay orders.
- PR author reports git diff --check only; no builds, full tests or matched live benchmark reported. Code review is not runtime proof.

## 2. R1 — Complete clock observability (P2; required)

**Files:** coreza-backend/src/utils/liveClockHealth.ts and market-stream-service/src/utils/liveClockHealth.ts; both liveTiming.ts, their runbook and env examples as needed.

1. Expose same low-cardinality gauges in each service: coreza_live_clock_offset_seconds (signed Redis minus process estimate), coreza_live_clock_probe_rtt_seconds, coreza_live_clock_error_bound_seconds (absolute conservative bound including local resolution), coreza_live_clock_healthy (0/1), coreza_live_clock_last_verified_timestamp_seconds (last successful probe), optionally last probe timestamp and verification age. No tenant, credential, host, symbol or URL labels. The scrape target identifies service.
2. Preserve operator opt-in, debug switch, dedicated Redis connection, timeout, no retry queue, periodic check defaults 30s/90s/5ms and no Redis TIME per event. Fail closed on disconnect, timeout, expiry, wall step, invalid config or missing verification. Keep counters for probe results; diagnostic gauge collection must not call Redis or throw into runtime. Health gauge evaluated at scrape time or invalidation so it cannot remain healthy after expiry on an idle service. Distinguish last probe diagnostics from current usable bound; do not fabricate a zero uncertainty or timestamp when never verified. Expose units and unavailable semantics in docs.
3. Retain monotonic local durations. For gateway-to-backend estimates, use source and destination health at timestamp capture; do not rely solely on health when publishing delayed observations. Attach optional bounded source error estimate and verification reference/epoch metadata to internal timing envelope where needed to report uncertainty of historical samples; ensure producer and consumer refer to the same stream Redis or explicitly verified common reference. For history publication preserve producer marker in Redis-only metadata, never leak extra fields into Supabase upsert. Legacy/missing marker => cross-clock unavailable; local timing remains. Avoid changing existing public strategy output. For endpoints involving Redis stream IDs include millisecond resolution/ID limitations and combine relevant bounds (e.g. two 5ms local bounds imply up to ~10ms before other uncertainty). Do not relabel approximate samples as exact. For verification gaps/clock generation changes, conservatively invalidate samples where the boundary cannot be supported; do not introduce universal cross-host correctness claims.
4. Do not require market ingress to depend on backend health. Observer failures must remain isolated. Keep mirrored clock implementations synchronized; no new cross-package runtime dependency. Test both or prove identical shared test contract.
5. Acceptance: healthy probes expose real finite offset/RTT/bound; unhealthy/expired/missing verification cannot appear current/healthy; no negative duration clamped to zero; healthy eligible fixture produces approximate samples; disabled telemetry no new probe/HTTP or Redis command in event path. Report observed clock uncertainty, not just configured maximum.

## 3. R2 — Reject invalid future Redis stream IDs (P2; required)

**Files:** market-stream-service/src/utils/liveTiming.ts and MarketDataSubscriber.ts; backend/src/utils/liveTiming.ts and WorkflowRunner.ts for corresponding stream-read/queue boundaries.

- Capture local epoch at XADD response (before metric processing) and health/error bound at that boundary. Pass them to ingress observation; strictly validate Redis ID format (digits-digits), finite safe positive epoch integer, timestamp ordering and source verification. Apply equivalent reusable validation to backend read/queue delay when using stream ID epochs. Keep event timestamps/IDs unmodified.
- A stream ID beyond the known local observation epoch plus valid error bound (including Redis millisecond resolution) cannot be trusted as a physical append time. Exclude from latency histogram, record bounded invalid reason (e.g. future_stream_id; retain existing approximate/missing/invalid/unverified counter contract). A past ID is not automatically invalid just because the event has high latency. If the bound cannot be established, classify unverified, not an exact measurement. Negative samples excluded, not clamped; valid zero allowed. Distinguish aggregated-bar eligibility from raw gateway receipt; do not reinterpret provider event time or change aggregation.
- Add tests: valid ID, zero duration, large legitimate positive delay, malformed ID, NaN/unsafe integer/negative/missing, just within bound, future beyond bound, clock rollback/inherited future ID, unverified source, native bar without barEligibleAt, aggregate with valid eligibility. If Redis ID is future but within uncertainty and produces negative delay, keep existing negative exclusion.
- Acceptance: invalid future ID increments diagnostic counter and never contaminates histograms; no impact on stream append, order submission, delivery, ACK or run persistence. No per-event Redis TIME call.

## 4. R3 — Strengthen event reconciliation (P2; required)

**Files:** coreza-backend/scripts/reconcile-live-events.cjs; coreza-backend/docs/live-tick-latency.md; new offline node:test fixture(s) under the appropriate scripts/tests directory.

### 4.1 Manifest contract and state accounting

Keep isolated one activation + one stream generation + consumer group per capture. Explicitly record scope, boundaries, fixture identity and observed ID evidence; use exact Redis IDs, never assume a gateway UUID identifies a Redis stream generation. New manifest schema/version is acceptable for this private benchmark tool (document command/examples; no trading API compatibility change).
- Define initial entries: pendingBefore (previously delivered), unreadBefore (not delivered); disjoint. New appends map unique offered and enqueued fixture IDs to unique stream IDs, disjoint from initial entries. Final offered dispositions appended/retired/deliveryFailed mutually exclusive; capture any remaining ingress backlog explicitly or require drain before after snapshot.
- Separate observed read/reclaim attempts from terminal per-entry disposition. A final pending entry must have delivery evidence (read/reclaim/pendingBefore); final unread must have none. ACK requires delivery and an eligible disposition; ACK/pending/unread are mutually exclusive and cover the tracked entry universe. Reject unknown IDs and contradictory outcomes. Keep repeated read/reclaim attempts visible (not automatically a violation), repeated terminal writes and successful ACKs diagnostic. Never deduplicate evidence to hide repeats.
- Define what invalid/missing and duplicate mean. Invalid/missing may have no history; a duplicate disposition needs evidence of prior logical execution, not an arbitrary bypass of terminal-write requirements. If multiple attempts are represented, distinguish per-attempt observations from final disposition; do not reject a valid recovery simply because a prior outcome exists with a later duplicate disposition. Explicitly require evidence for any pre-window execution or previously published outcome. This is an accounting tool, not an OMS or exactly-once proof.
- Introduce explicit outcomesBefore (or typed evidence records with phase pre-window) for delivered initial pending entries with a recorded outcome before capture. Do not allow arbitrary claims for new or unread entries. If pre-window history cannot be established, classify incomplete evidence rather than fabricate outcomes. Document that historical SQL publication can be earlier than ACK; ordering is not assumed between them once outcome is recorded.
- For published/awaitingPublication, require eligible recorded outcome (current-window or explicit pre-window evidence), delivery evidence, no final unread state, mutually exclusive publication statuses. For newly appended invalid-only/duplicate-only entries without eligible outcome, reject publication claim. Apply history coverage check to all recorded outcomes, not just ACKed outcomes; distinguish missing evidence from genuine outstanding history obligation (awaitingPublication backed by Redis evidence, not merely absence of SQL row). ACK with recorded outcome and no history evidence is a discrepancy/incomplete capture; do not declare success. Require complete capture with evidence, not just IDs in sets.

### 4.2 Output and exit codes

Separate three states: COMPLETE (all required entries terminal/ACKed, no pending/unread/awaitingPublication or missing evidence), ACCOUNTED_PENDING (valid identities and explicit outstanding obligations, not a drained benchmark), INCONSISTENT_OR_INCOMPLETE (contradictions or missing required evidence). Separately report deliveryFailed/retired/invalid/duplicate/failure outcomes and expected-vs-actual fixture disposition; COMPLETE accounting does not mean 100% successful trading, and unexpected failed/retired events fail the benchmark gate. Suggested CLI: default exit 0 for complete, 1 for discrepancies, 2 for malformed/input errors, 3 for valid outstanding obligations (or explicit --require-drained mode documented with tests). Include structured counts and discrepancies, sample scope, repeated attempts and backlog sizes. Avoid misleading 0 exit for incomplete drained test; clearly distinguish expected fault-fixture dispositions from successful throughput benchmark.

### 4.3 Regression tests (minimum)

| Case | Expected |
|---|---|
| Newly appended read, recorded, ACKed, published | Complete |
| Existing Codex pendingAfter/unreadAfter overlap | Reject |
| Read/reclaimed entry classified unreadAfter | Reject |
| New entry pendingAfter without read/reclaim | Reject/missing evidence |
| Unread entry reported published | Reject |
| New invalid-only entry reported published | Reject |
| Publication without eligible outcome | Reject |
| Published and awaitingPublication overlap | Reject |
| Recorded outcome missing history status (with or without ACK) | Incomplete/error |
| Recorded outcome pending ACK with evidenced awaitingPublication | Accounted pending |
| PendingBefore outcome with evidenced outcomesBefore and publication | Valid |
| Pre-window outcome asserted for newly appended or unread entry | Reject |
| ACK without eligible disposition | Reject |
| ACK/outstanding backlog overlap | Reject |
| Duplicate appends/entry IDs, conflicting offered dispositions | Reject |
| Repeated terminal outcomes/ACKs | Discrepancy |
| Reclaim/redelivery with valid attempt evidence and no repeated side effect claim | Valid accounting; not OMS proof |
| Unknown fixture/entry IDs, missing arrays, malformed ID/JSON/scope | Reject |
| All entries accounted but failed delivery or unexpected retirement | Accounted; benchmark fails |

Use checked-in deterministic fixtures, run via Node built-in test runner or existing project framework. Include CLI exit-code assertions. No production Redis required for these tests.

## 5. R4 — Improve matched capture and comparison (P2; required for baseline, may be separate commit)

**Files:** coreza-backend/scripts/capture-live-metrics.cjs; optional compare-live-metrics.cjs; runbook and offline tests.
- Preserve concurrent scrape and fresh-directory behavior. Capture start/end/duration per service, process start marker, pinned commit (operator-supplied or verified local commit), fixture/capture/window identifier, service version/topology/settings (non-secret metadata only). Record failures explicitly; do not leave a partially written capture looking valid (write completion manifest last). Use finite positive process start; support current backend prefixed default metric and market custom metric. Do not conflate two different process identities; process start seconds can collide on immediate restart, optionally add process-generation UUID as constant gauge/info with bounded one-series cardinality or metadata; do not change production logging to depend on it.
- For automated comparison, match service, process generation/lifetime, fixture/window, metric name and exact label set. Reject process restart, missing incompatible required series/bucket layouts, counter resets or negative deltas; do not subtract snapshots across restarts. A new series absent from baseline may use zero only with explicit same-process semantics and report it; gauges are snapshots, not counters. Report scrape skew; require quiesced boundaries or explicit matched capture evidence. Validate histogram bucket monotonicity, +Inf=count, sum/count finite and nonnegative for latency. Derive delta mean and bucket-estimated p50/p95/p99; mark sparse/zero or infinite-bound percentiles unavailable/limited rather than fake precision. Preserve cumulative histogram semantics, report counts and uncertainty. No new infrastructure dependency.
- Include deterministic fixtures for same-lifetime delta, changed process, reset, missing/changed bucket layout, zero/low sample counts and partial scrape. The comparison utility need not generate real market traffic; the full matched workload harness/report remains L0.8.
- Document capture/reconcile/compare commands, manifest example, required scope and how to collect XRANGE/XPENDING/XINFO GROUPS and SQL/Redis history evidence. Avoid exposing user credentials/order payloads in files. No actual broker calls in scripts.

## 6. R5 — Broker telemetry regression tests (merge gate)

**Files:** BrokerExecutor.ts, brokers/binance/closeSpotPosition.ts, existing broker unit/integration tests. Test exact request role wrapping and no trading semantic change; do not implement metadata caching here.
- Fake transport with deterministic delays (e.g. metadata 120ms, account 180ms, submit 200ms); assert role counts 1 each, pre-submit interval includes GETs but excludes earlier credential resolution, submit interval only POST, decision-to-submit uses intent selection boundary, trace offsets consistent; use fake clock/tolerance rather than wall-time equality. No double-counted nested wrappers; bounded labels; trace limit 16. Existing preparation-buffer behavior tested; failed preparation still publishes diagnostic GET observations, no fake submit sample.
- GET metadata failure, GET account failure, invalid quantity/filter, POST reject, POST timeout/5xx unknown, cached idempotency/pending result, manual execution without runner, multiple invocations in one event, telemetry off/on. Check method, URL, order sequence, signed parameter shape with deterministic clock, decimal quantity, client ID, output/status, owner registration and no added retries. Verify logging never exposes request bodies/credentials/query. Keep existing adapter behavior for other brokers and historical fetch.
- Add clock probe tests for offset/RTT, timeout, late reply, recovery, disconnect, clock step, expiry, disabled configuration, invalid env, producer marker and metric gauge health. Exercise both service packages. No external Redis needed for unit tests; optional isolated Redis integration for real TIME probe. No real funds.

## 7. Delivery and acceptance gates

Implement on the existing PR branch, recheck latest head first, keep fixes in small reviewable commits:
1. Clock health metrics and future-ID validation (R1/R2).
2. Reconciliation contract, CLI and regression tests (R3).
3. Capture metadata, comparator and documentation (R4; if separated, record explicit remaining L0.8 blocker rather than claiming full automation).
4. Broker/clock tests, both builds, review resolution and evidence (R5).

Run from repo root with project-pinned dependency setup:
- npm --prefix coreza-backend run build
- npm --prefix coreza-backend/market-stream-service run build
- npm --prefix coreza-backend test -- --runInBand (or focused existing broker/runner/clock paths, then full relevant regression suite)
- npm --prefix coreza-backend/market-stream-service test -- --runInBand (or focused gateway/aggregator/clock tests, then full relevant regression suite)
- node --test <actual new offline test files>
- git diff --check
Record exact test file paths, command results, commit SHA and failures; do not claim tests ran if not executed. Resolve original Codex thread only after verified regression, request re-review of latest head. Do not change runtime dependencies or deploy just to get tests to pass.

PR A merge gate: no outstanding blocking measurement/reconciliation defects, both builds and focused regressions pass, verified scope and no order behavior regression; no automatic merge. Full benchmark (L0.8): after fixes, use isolated sandbox/fake broker, same hardware/Redis topology, fixture, order mix, debug sampling settings and process lifetime per window; verify clocks before enabling opt-in, record uncertainty. Capture before/after without restart within window, drain and reconcile all expected events; repeat at least five runs per parent plan, report cold/warm and role-specific histograms and counts. Compare telemetry on/off with same load. Do not infer savings from PR A; no HTTP calls eliminated. PR B metadata cache starts after reliable role baseline is collected.

## 8. Explicit non-goals and open decisions

No Binance metadata cache, no account GET elimination, no credential TTL/refresh change, no history polling change, no compiled VM, no checkpoint deferral, no event reordering/coalescing, no changes to ACK/retry/OMS, financial calculations or FULL history. L1 durability/fencing/reconciliation and production approval remain separate mandatory gates. Clock gauge names, manifest schema/exit codes and optional process identity strategy are proposed design decisions; implementation may choose equivalent behavior with documented tests. Same-reference verification and actual benchmark uncertainty remain operator evidence; local Redis probes alone do not prove global clock alignment. This documentation commit does not edit the PR's runtime code, execute tests, deploy or place orders.
