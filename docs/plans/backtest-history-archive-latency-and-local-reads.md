# Backtest execution-history availability and archive throughput

Status: proposed implementation plan (documentation only)
Target: `dev`, baseline `f7851ffb12e84b7a49e4709b6ccda8ffc2443ec4`
Date: 2026-12-26

## 1. Problem and scope

A completed SNPS/CDNS backtest reported success after 54.1 seconds with 16,704 history events. Screenshots showed the archive counter progressing from 1,950 to 5,819 while the result was already terminal. The user needs to inspect the complete execution history promptly, not wait for background cloud archival.

These are separate clocks:
- Strategy execution, local durable history capture, portfolio finalization and parent terminal commit.
- Local seal to remotely verified archive availability.
- Local seal/parent terminal commit to a usable first history page and node detail in the UI.

Optimize the latter two independently. Do not make successful backtest execution wait for the network archive. Do not change simulated orders, fees, fills, statistics, bar processing, strategy results, history selection semantics or capture fidelity. No changes to live/paper execution, Redis, broker integrations or credentials. FULL history remains lossless; OFF stays unchanged. Existing historical formats remain readable.

A second independent UI issue is the Trade Log rendering all 2,111 closed trades at once. Add ten-trade paging in P1T while retaining the complete dataset and existing trade calculations.

## 2. Verified current implementation

| Component | Behavior at baseline |
| --- | --- |
| `WorkflowLifecycleService.ts` (254–367) | Reserves journal, opens v2 archive with `p_direct: false`, requires exact complete local seal for successful FULL execution and commits terminal state separately from remote archival. |
| `BacktestSession.ts` (737–782, 979–995) / `BacktestBarHistory.ts` | Captures each eligible symbol/bar invocation and its node result/timing; closes and seals at batch completion. |
| `HistoryArchiveConfig.ts`, `openHistorySpool.ts` | Native Windows uses SQLite WAL, Linux uses file journal, both behind LocalHistorySpool. |
| `SqliteHistorySpool.ts`, `SqliteHistoryStore.ts` | 256 rows per block, 1 MiB batch bytes, 250 ms batch age; smaller blocks are possible. |
| `ArchivePack.ts` | Gzip/raw fallback, max 8 blocks, 32 MiB raw, 12 MiB data budget and 4 MiB index; pack object maximum 16 MiB. |
| `HistoryArchiveWorker.ts` (224–243, 257–312, 382–453) | Upload sweeps page up to 16 inactive runs, process each sequentially, publish at most two v2 packs per run (eight segments in legacy path), and wait 5–6 seconds after every successful sweep. |
| `ArchivePublisher.ts`, `JournalStorage.ts` | Per new pack: claim RPC, upload, GET full bytes (range response for v2) and verify length/hash, publish RPC. Retries and quota/generation checks protect durable data. |
| `20261209090000_backtest_history_archive.sql` (531–639) | Claim/publish use contiguous archived segment and event cursors; arbitrary same-run parallel publication is not valid. |
| `HistoryReadService.ts`, `PackedHistoryRead.ts` | Owner-scoped remote metadata; lists read published packs, detail uses validated sequence and ID, signed cursors and bounded range reads. No local journal history read path. |
| `useExecutionHistoryScope.ts`, `useExecutionHistory.ts`, `ExecutionHistoryPanel.tsx` | Five-second polling plus refresh on archive progress; pages of 20 rows; remote archive count doubles as visible availability. |

For native Windows, an ideal fully filled pack holds 8 × 256 = 2,048 events; two packs per sweep hold at most 4,096. 16,704 events require at least five per-run turns, introducing at least four 5–6 second inter-turn delays (20–24 seconds), before initial wait, actual IO, partial blocks or contention. The 3,869-event observed increment fits these limits but does not prove the exact pack count. The actual wall time and throughput must be measured; screenshot timestamps alone cannot establish the exact upload bottleneck distribution.

## 3. Target architecture

    strategy -> lossless local journal -> complete seal -> terminal result
                                             |              |
                      owner-authorized local read API       |
                      (sealed, immutable snapshot)          |
                              |                             |
                              v                             v
                      execution history UI       wake archive scheduler
                                                  | bounded, fair turns
                                                  v
                                      build -> claim -> upload -> verify -> publish
                                                  | exact remote coverage
                                                  v
                                        remote fallback + local reclamation

Remote database remains authoritative for owner/generation, retention and clear/discard, terminal status and publication progress. Local data is not an alternate authorization authority. A local read must come from the spool owning that exact run; cloud deployments without local access continue to use the verified remote path.

## 4. Implementation phases (independent reviewable PRs against dev)

### P0 – baseline / instrumentation

Files: HistoryArchiveWorker, BacktestBarHistory, existing history benchmark scripts under coreza-backend/scripts, frontend scope/list hooks.

1. Capture reproducible FULL and OFF runs using the same fixture, workflow, historical market data, dates and platform. Include 16,704 source events or an equivalent deterministic fixture; include larger 100k-event and two-run contention cases.
2. Use existing archive metrics (archiveEncodeMs, archiveUploadMs, archiveVerificationMs, archiveUploadBytes, archiveVerificationBytes, archiveRpcAttempts, newlyPublishedEvents, estimatedBacklogAgeMs, publicationComplete) plus timestamped per-run parent commit, first/last publish, sweep scheduled/actual delay, sweep outcome and pack/block count. Measure queue wait separately from service time. Record seal/capture/final drain, archive reclamation, UI first summary and first detail, peak RSS, SQLite WAL/disk growth, API request counts/errors. Structured sanitized logs only; no payloads, credentials, file paths or run/user IDs in metric labels.
3. Repeat at least five times for controlled tests. Report median/range and p95 where enough samples exist; capture remote region/network conditions and journal backend. Add no high-cardinality telemetry. Use node-result/timing parity and exact capture counts as correctness baseline.

Exit: benchmark evidence distinguishes idle gap, encode, upload, verification, RPC, cleanup and UI delay; results are comparable before/after.

### P1 – work-aware archival scheduling (highest priority, no schema migration)

Files: HistoryArchiveWorker.ts, WorkflowLifecycleService.ts; narrow tests for scheduler/worker.

1. Make the upload-sweep result explicitly indicate runnable progress/backlog versus idle or waiting. Propagate progress from archivePacked/archiveLegacy through archive and archiveBatch to sweepLocal; include whether the scan has additional pages or a run remains eligible after progress. Do not treat quota-blocked, retry-deferred, active, expired, corrupt, missing, unregistered, discarded-only or failed/no-progress runs as runnable backlog. Do not repeatedly schedule an empty scan.
2. Preserve existing two-pack v2/eight-segment v1 turn limits and 16-run page bound initially. Finish the existing scan page and resume its cursor before revisiting earlier runs; after scan exhaustion, start a new scan promptly if eligible work progressed. Avoid starvation by round-robin scan progression; preserve existing cleanup and retry health tracking.
3. On eligible backlog or unvisited pages, use a short event-loop yield (proposed 50 ms, not a mandatory network-rate setting) rather than idle 5–6 s. For idle scans keep current 5 s + jitter; for failure retain capped exponential backoff and per-run archive_retry_at. Persisted retry timestamps, claims and quotas cannot be bypassed by wakeups. Distinguish sweep errors from individual archive failures. If an entire scan yields no eligible work/progress, use idle/backoff, not a hot loop.
4. Add a coalesced upload-only wake signal after confirmed parent terminal commit with durable seal in WorkflowLifecycleService. Never wake pre-commit as the only notification: SQL rejects journals still capturing. On a wake during a sweep, record one pending wake; don't create a second concurrent sweep or reset failure backoff. Wake once at finish, not per bar. Startup/periodic scan remains authoritative for crashes, other processes and lost wakeups. Terminal outcome must not depend on successful wake.
5. Keep cleanup sweep cadence separate; do not accelerate expiry/removal scans simply because upload work exists. Shutdown clears timers, aborts in-flight work and awaits worker teardown. Keep existing exact source coverage, quota, generation, claim, verification, immutable object key, retries and reclaim authorization unchanged.
6. Do not tune journal batch limits, pack size, raw limits, upload verification or SQL in this phase. Preserve legacy v1 behavior and old archives. Use bounded memory and one upload sweep at a time.

Tests: fake clock idle delay, immediate eligible continuation, partial scan/17+ runs and fairness, mixed retry-blocked/healthy runs, repeated no-progress, wake while idle/in-flight/backoff, lost wake/restart recovery, final pack/cleanup, quota failure, abort/shutdown and no overlapping timers/sweeps. Verify zero busy spin and no concurrent same-run claims.

Exit: no 5–6 s artificial waits between productive turns; post-terminal eligible work starts promptly via wake; no extra capture/network overhead in OFF. Proposed objective: eligible inter-turn delay p95 ≤ 250 ms in controlled environment excluding other run service/backpressure, and no material regression in strategy/capture timing. For one 16,704-event fixture compare total archive wall time; report actual improvement, not a guaranteed percentage. Rollback restores scheduling only, without data migration or loss.

### P1T – Trade Log pagination (independent quick win, frontend only)

Problem: the example completed backtest has 2,111 trades. `src/components/backtest/TradesTable.tsx` currently renders `trades.map(...)` across the entire array, mounting every trade row and making the table unnecessarily long. `src/components/backtest/EquityHistoryChart.tsx` already implements the requested pattern using tablePage, a clamped tableStart, sliced tableRows, and small outline Previous / range / Next / Latest controls (25 equity buckets per page). Reuse that interaction, not its page size. This task is independent of history archive scheduling and can ship alongside P1 without waiting for P2/P3.

**Required behavior**
- Backtest Trade Log shows exactly 10 top-level trades per page (or the remaining count on the final page); default to the first page, preserving the current chronological order (exitTime then id from the existing loader). No sorting reversal, truncation, or change to the equity bucket table.
- Place Previous, range text, Next and Latest controls below the table, matching the existing equity-bucket control styling/layout and wrapping on narrow screens. Keep the full trade count badge. Example: 1–10 of 2,111 → 11–20 of 2,111; Latest → 2,111–2,111 of 2,111 (212 pages). Previous/Next disabled at their respective boundaries; Latest goes to last page and may be disabled there.
- Preserve trade columns, currency/price formatting, quantities, P&L, fees, result and existing expandable order/fill rows. Expanded child rows do not count toward the ten trades; only mounted page trades can render their children. Use stable trade IDs, keep expansion state page-local or clear on navigation, and reset when run identity changes. Keep empty state intact (no misleading range or clickable paging).
- Set a single constant page size of 10. Derive clamped effective page/start/end from array length during render; use sliced visibleTrades before mapping. Reset page/expansion for a different backtest/user scope (e.g. keyed table by the run identity in BacktestResults.tsx), clamp on count changes/refetch, never show a blank out-of-range page. No mutation of the input array. Preserve keyboard access and native disabled semantics.

**Files and scope**
- `src/components/backtest/TradesTable.tsx`: page state, bounded slice, existing UI Button controls, count/range and expansion handling.
- `src/pages/BacktestResults.tsx`: ensure run-scoped paging state, only enable new pagination for backtest results; this component also serves live results, whose behavior must not change inadvertently. Use existing isBacktest prop or a narrowly scoped opt-in.
- `src/components/backtest/EquityHistoryChart.tsx`: reference only, no modifications to its 25-bucket paging.
- `src/hooks/useBacktestResults.ts`: currently fetches all trade rows via reportingPages ordered by exitTime/id, alongside portfolio snapshots. The minimal client-side implementation limits DOM rows, not network transfer or array memory. Keep this loader and reporting/statistics/export behavior unchanged in P1T. If measured initial result loading is still slow, separately assess authenticated server-side 10-row pages with exact total count, stable exitTime/id ordering, stale-request cancellation and lazy Trades-tab fetch; first verify all consumers and preserve full dataset semantics for export/statistics. Do not introduce a DB migration or API changes just for the requested table UI.

**Validation:** 0, 1, 10, 11, 20, 21 and 2,111 trades; initial/next/previous/latest navigation and final one-row page; correct boundary disabling and range, all trade IDs reachable exactly once in order across pages, state reset/clamping during run switch/refetch, order expansion on visible page, currency/P&L/badge parity, keyboard/small screen layout, unchanged live results and unchanged equity table. On 2,111-trade fixture verify at most ten main trade rows mounted instead of 2,111 (about 99.5% fewer main rows), no loss of records or calculations, and measure render time separately from network load. Rollback is frontend-only.

### P2 – local-first read path (primary UX improvement)

Files: LocalHistorySpool.ts, SqliteHistorySpool.ts, SqliteHistoryStore.ts, SqliteHistoryWorker.ts, DurableHistoryJournal.ts, JournalFormat.ts, HistoryReadService.ts, PackedHistoryRead.ts, WorkflowRunRepository.ts, workflow routes, frontend scope/list hooks and panel.

2A – access and lifecycle:
- Introduce minimal bounded owner-local sealed-read API using the existing spool abstraction, not a second SQLite connection from the frontend or HTTP service. Reuse worker requests and verified sealed blocks; on Linux reuse safe sealed file reads. Require terminal parent + complete or explicitly identified sealed partial capture, matching run/user/workflow/generation/spool ID and authoritative expected seal counts. First release can serve complete seals only; partial/legacy remote behavior must not regress.
- Do not expose active/open blocks, filesystem paths, internal secrets, raw database service credentials or arbitrary range reads. No access merely by knowing a run UUID or signed cursor; verify authenticated owner, generation, retention, clear/discard and archive readability each request. Recheck after IO before response, including cached hits; fail closed if authority is unavailable.
- Coordinate local readers with reclaim via a bounded per-run read lease, acquired atomically with local eligibility and released in finally/abort; defer physical deletion while readers hold a lease, reject new reads after discard/expiry or reclaim starts. Revalidate generation/retention after IO. Reclamation remains driven by verified remote coverage or explicit discard; never retain indefinitely for stuck clients, bound request duration and abort. A crash loses volatile leases only when readers are also gone. Never delete or acknowledge history on a read error. Validate exact local coverage before advertising full availability.
- Only use spool-local capability with the same spool ID and matching identity; no cross-tenant or cross-instance paths. In multi-instance deployment, a request reaching the wrong host uses remote history (or explicit future owner routing); no mandatory new routing system.

2B – list/index/detail:
- Start with a benchmark of bounded sealed block parsing and use existing ArchiveSummary/row validation helpers. SQLite stores raw blocks, not one indexed SQL row per event. If scans cannot meet latency across large runs and selective filters, add compact per-sealed-block summaries/bounds and lookup metadata in the existing spool, versioned and rebuilt lazily/at seal with measured cost. Avoid duplicating full payloads or loading entire history into RAM. Do not put cloud-style compression on the read critical path. Limit decoded bytes, blocks, page size, concurrent reads, cache bytes, per-owner cache, and cancellation. Reader work must not delay active captures unboundedly; prioritize writer requests and yield between bounded reads. Keep Linux and Windows behavior equivalent or explicitly feature-gate unavailable platform with correct remote fallback.
- Use identical filters (status, symbol, bar time, execution time, warmup), ascending/descending order including stable ID tie-break, parent/init row inclusion/exclusion, and same 20-row pagination contract as PackedHistoryRead. Full local snapshot covers complete journal; don't merge overlapping local/remote lists unnecessarily. Return existing deterministic historyBarId, sequence, elapsed_ms, node-level result shape and public result sanitization. Verify node details by ID and sequence; support current locator behavior. Handle empty captures, first/last block and sparse filters.
- Sign snapshot/continuation tokens with explicit source kind, owner, generation, filters, ordering, immutable coverage and cursor bounds. Validate existing remote tokens unchanged. Do not switch sources mid-snapshot silently: while local is present, maintain local through-bound; after reclaim, either translate only a proven equivalent full remote snapshot and keyset cursor, or return explicit restart-required response. Frontend resets pagination once while preserving selected event by stable ID, filters, order and run scope. No holes/duplicates or cross-source cursor replay. Fall back to verified remote read after local unavailable/reclaimed; distinguish source unavailable from no matching events.
- Use request-local consistency checks, bounded cache invalidation on clear/expiry/generation changes, abort in-flight reads, and fallback only for expected unavailable/reclaimed local states, not authorization failure. Corruption is diagnosed and retained per existing policy, not silently marked complete.

2C – frontend/API contract:
- Keep existing journal.state, archivedEvents, expectedEvents, retention and retry semantics for compatibility. Add optional local availability/readableEvents/readSource metadata from server capability, never optimistic count from expectedEvents. Distinguish strategy status, local capture completeness, viewable history and cloud sync progress. Example: 16,704/16,704 available from sealed local journal; 5,819/16,704 remotely archived.
- On successful seal/terminal detection, local first page and detail work even when upload paused or quota blocked; selected row remains stable as cloud counts rise. Do not auto-reset local list on every remote publication when full local snapshot already shown. Handle scope changes/source transition and cancellation. Remote-only instances retain progressive remote list.
- Keep manual refresh and auto-refresh behavior for active/remote backlog; stop/reduce redundant list refresh once immutable full snapshot is available, and poll only archive metadata while sync pending. Stop upload-progress polling once terminal archive settled/cleared/expired, respecting hidden tab and reactivation. Use current polling mechanisms; no WebSocket requirement.

Tests: exact event count and local-vs-remote summary/detail equality, all filter/order combinations including equal timestamps and parent row, 20-row pagination across source transition, random detail lookups, large/sparse/empty runs, workspace/tenant/generation mismatch, forged cursor/IDs, clear/expiry mid-read, canceled request, local corruption, wrong host, active/partial/nonsealed run, seal-before-commit race, reclaim while reading, retry/quota/unavailable Storage while local readable, restart and old client/server contracts. Verify OFF has no capture or local read exposure.

Exit: full local history accessible after confirmed terminal seal independent of archive completion, with no missing/duplicate rows, no weakened authorization, no unbounded scans or memory growth. Proposed targets for warm controlled fixture: first 20 rows p95 ≤ 1 s and selected detail p95 ≤ 500 ms after request; measure cold and larger runs separately. Report terminal-to-usable UI lag including polling. No Supabase migration planned in P2; any new local index/schema must be backward-compatible, versioned and separately verified for SQLite recovery/upgrade. If schema/index needed, document exact disk/capture overhead before implementation.

### P3 – optimize per-pack service time after P1/P2 measurements

Files: ArchivePack.ts, ArchivePublisher.ts, JournalStorage.ts, HistoryArchiveWorker.ts; benchmark scripts.

1. Measure encode, DB calls, upload/download and worker waits under realistic WAN and local spool contention. Keep existing pack max block/byte/index limits and verification in initial improvements.
2. If encode/read is significant, prebuild at most one next pack while current pack is publishing, using immutable known segment/sequence coordinates and a bounded memory budget. Publication remains serial per generation; claim/publish use confirmed contiguous cursor. Discard prefetched work on cancel, clear, retry conflict, quota error or changed identity. Do not issue a later claim before prior publication completes. Abort/join prefetch on shutdown; maintain deterministic bytes/descriptors so retries reuse the same object.
3. If multiple runs are backlogged, evaluate bounded concurrency across independent run IDs only (start at 2, lower when spool/DB constrained). Existing quotas may serialize per user. Preserve fairness, per-run claim ownership, global memory and storage request bounds, writer priority and retry health semantics.
4. Only if benchmarks justify, evaluate larger pack or block sizes. SQL enforces 8 blocks, 4,096 events, 16 MiB stored and 32 MiB raw; changing protocol caps requires coordinated readers, writer, migration, object limits, benchmarks and rollback compatibility. Not part of P1/P2 and no unreviewed migration.
5. Existing full remote GET verification remains required. Any future replacement must independently prove remotely stored bytes and required range support, equivalent SHA-256/length integrity and safe ambiguous-upload reconciliation; upload response or local hash alone is insufficient. Treat as separate design review.
6. Do not increase SQLite write batch or change compression level blindly: compare strategy wall time, read latency, stored bytes, memory and CPU; preserve exact result semantics.

Exit: show measurable additional throughput above P1 without increasing failure/retry rate, loss, peak memory beyond agreed budget or degrading new captures; if no meaningful gain stop rather than add complexity.

## 5. Acceptance matrix and release gates

| Scenario | Required result |
| --- | --- |
| SNPS/CDNS fixture, 16,704 events | sourceEvents = sealedEvents = archivedEvents after sync; UI can inspect all sealed events earlier after P2 |
| FULL vs OFF | Same strategy/portfolio/trades/orders/statistics, no unexpected captures in OFF |
| Windows SQLite and Linux file journal | Same visible history semantics, recovery, bounded usage |
| Trade Log, 2,111 trades | 10 main trades per page, accurate range/count, 212 pages, one trade on final page; all trades reachable in original order |
| Larger history and multiple backtests | Fair progress, no timer spin or unbounded retries, bounded memory/IO |
| Network interruption and restart | Resume exact contiguous coverage; no duplicate events or lost journal |
| Upload succeeds but response lost | Verify immutable key, idempotent publication |
| Quota blocked / Storage unavailable | Accurate state; retained journal; P2 local history still readable when authorized |
| Clear/discard/expiry and concurrent reader | No stale disclosure, no unsafe reclaim, no read after authoritative clear |
| Auth boundary and token misuse | No cross-account or cross-workflow reads |
| Old archives and rolling deploy | Legacy behavior unchanged; optional API fields; no destructive migrations |

Compare before/after: strategy/capture elapsed time, local terminal to first usable page/detail, local terminal to first/last remote publish, pack and event throughput, intentional wait time, network bytes, request count, encode/verify/RPC timing, retries, peak RSS and spool size. Aim for no material regression (>5% median strategy/capture time under controlled repeated trials is a review trigger, not a guarantee); report variance and investigate regressions. Require complete source coverage and exact history parity, not merely faster partial upload.

## 6. Deployment and rollback

- P0/P1 ship first in a small PR to dev; no SQL change. Measure on the user’s Windows setup and Linux CI/fixture. Preserve idle scanner and existing recovery as fallback.
- P1T ship as a separate small frontend PR in parallel with P1; no schema/API change; verify equity and live results unaffected.
- P2 ship backend read capability before frontend uses optional metadata. Gate local-first reads until parity/security/reclaim tests pass for each platform. Remote-only fallback is baseline-compatible. Disable local reads to rollback without discarding the journal or changing retention. If a local index is introduced, keep it disposable/rebuildable and compatible with spool recovery.
- P3 separately reviewed, only after latency measurements identify bottlenecks. Any future SQL changes require readers/guards first, explicit migration and compatibility tests.
- Do not promote to main until the acceptance matrix and performance comparison pass. Do not bundle unrelated live history changes.

## 7. Completion checklist

- [ ] P0: capture baseline and per-stage timing
- [ ] P1: work-aware scheduler, fair continuation and terminal wake
- [ ] P1: scheduler tests, recovery and comparative archive benchmark
- [ ] P1T: 10-trade paging with equity-style controls, scope reset and regression tests
- [ ] P2A: secure spool-local sealed access and reclamation coordination
- [ ] P2B: bounded list/detail read, stable pagination, remote transition
- [ ] P2C: independent availability and upload progress; polling optimization
- [ ] P2: platform, authorization, recovery and regression matrix
- [ ] P3: profile, then implement only justified bounded pipeline/concurrency
- [ ] Re-run 16,704-event and larger fixtures; document measured gains and remaining tradeoffs

This plan deliberately keeps the local durable journal + Supabase Storage architecture. It changes when archive work is scheduled and when already durable data becomes viewable, not the strategy engine. All performance targets are proposed acceptance objectives, not measured results. No runtime code or migration has been changed by this plan.
