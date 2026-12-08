# Backtest history: lifecycle recovery and final validation (PRs #1018/#1019)

## Scope

Target: dev. Follow-up to [performance plan](backtest-execution-history-performance.md) and [writer hardening plan](backtest-history-writer-hardening.md). This document records implementation work still required after the second static review; it is not a runtime change.

Reviewed dev: `6dc079122ff416654dfb1f0fcec9a56a1c097e3f`. [PR #1018](https://github.com/Coreza-io/coreza/pull/1018) head `a951b1de05db29b1dff8c035dd444e06a866dfdb` (unchanged code); [PR #1019](https://github.com/Coreza-io/coreza/pull/1019) head `61398b5766e49ce5e9ca2317e9295eae4c398b19` (stacked on #1018). Both open drafts. Implement on the combined stack, then merge #1018 and retarget/rebase #1019 to dev; avoid duplicating implementation. Reinspect head before coding.

Retain #1018 snapshot serialization and #1019 bounded FIFO asynchronous writer, transactional RPC, rollout insert guard, terminal result guard and drain mechanism. Do not modify strategy calculations, warm-up behavior, VM routing or full-history payloads. Do not introduce per-bar Redis writes, custom HTTP transport, object storage or independent persisted history product status in this follow-up. Lifecycle recovery is distinct from resuming an interrupted strategy or recovering uncommitted in-memory history: the latter remain deferred. Scope includes testing shared lifecycle changes for non-history backtests, manual/live workflows and existing clients.

## 1. Remaining findings and priority

| Finding | Status / priority |
|---|---|
| Serialization and depth fallback | Implemented; regression evidence missing (P1 gate) |
| Database write fence | Implemented in migration 20261208070000; transaction and rollout evidence missing (P1 gate) |
| Direct backtest recovery | Startup recovery excludes direct backtests; dead owner may leave active workflow and nonterminal parent (P1) |
| Parent finalization failure | Activation released in finally even if terminal transition not confirmed (P1) |
| Shutdown deadline | Bounds initial local drain, not all later cleanup; forced exit has no durable reconciliation (P1) |
| Writer failure, retry, cancellation, cleanup | Implementation improved; deterministic and integration tests missing (P1 gate) |
| RPC and trigger overhead | Parent helper repeated for each row, multiple JSONB scans; measure before changing (P2) |
| Capacity reservation | 8 MiB reservation before row build; measure actual stalls before changing (P2) |
| Memory | Encoded queue bounds exist; capture/SDK heap and per-run global high water attribution unverified (P2) |
| 8 MiB row limit | Diagnostic added; deployment support and exact boundaries unverified (P2) |
| Performance, parity, production readiness | Not demonstrated; mandatory acceptance gates |

## 2. P1 — Recover abandoned direct backtest lifecycles safely

### Source and failure scenario

`coreza-backend/src/workers/WorkflowRecoveryService.ts` filters out executionMode=backtest because direct backtest activations are not BullMQ jobs. This correctly prevents one replica from falsely interrupting a backtest on another replica. But an actual process crash can leave the parent queued/running/cancelling and workflows.is_active / active_execution_id stuck. Aged started_at, missing BullMQ job, a missing local session or an unreachable Redis service are not sufficient proof of abandonment.

`WorkflowLifecycleService.ts`, `WorkflowRepository.ts`, `WorkflowRunRepository.ts`, `BacktestLifecycleAdapter.ts`, `jobQueueManager.ts`, `BacktestSessionManager.ts` and the database fence migration are the ownership/finalization boundaries to audit.

### Recommended minimal reliable design

Prefer a durable per-activation lease with a unique owner token and expiry in PostgreSQL, since the parent fence and terminal transition already use PostgreSQL. An additive migration (lease fields on parent or a small run-keyed ownership table) is acceptable if needed; choose the least invasive typed design. Redis may be used for optional notifications/heartbeat acceleration but must not be the sole authority for recovery/fencing: TTL expiration or Redis unavailability alone cannot authorize a terminal transition. Avoid a new service or separate durable log queue.

- Owner identity: unique random token for this activation attempt/process generation; bind to run ID, workflow and user. Register lease atomically with parent creation/activation claim/start or explicitly protect the pre-start gap using a queued claim deadline and guarded transition. A process cannot start a run whose claim has been recovered. Do not allow two owners or reuse a lease from a previous activation.
- For started direct runs, renew periodically throughout initialization, strategy execution, capture backpressure, final drain and terminal finalization. Use server-side database time for expiry; provisional heartbeat every 10 s with a 60–120 s lease, tune with measured event-loop lag, network and shutdown durations. Use bounded requests, no overlapping renewal requests, observable renewal failures. Ensure CPU-heavy chunks yield often enough. Keep heartbeat alive after strategy stops until terminal commit is confirmed, unless ownership is definitively lost.
- Enforce owner token and eligible lease/state at the database write boundary and at terminal/finalization/release boundaries. Reuse parent row locking order from write_backtest_history_batch; handle token mismatch as permanent failure, abort the stale producer, never let it renew a recovered lease. An expired lease alone need not be called proof of process death: expiry authorizes an atomic takeover/recovery under the same lock, invalidating the old owner. A still-live but partitioned producer must be fenced before any new writes/finalization. No restart/resume of strategy on takeover.
- Recovery: separate direct-backtest reconciler, on startup and at bounded intervals (not the BullMQ recovery path). Query candidate expired leases/abandoned pre-start claims in bounded pages; lock and recheck eligibility, token, expiry, workflow ownership and current activation ID inside transaction. Concurrent recoverers must be idempotent. For a genuinely expired/fenced run, preserve committed history, mark failed (or cancelled if durable cancellation was requested) with an explicit interruption/unconfirmed-history diagnostic; release matching workflow activation and reconcile linked backtest report only if nonterminal. Never fabricate final trades or mark incomplete history complete. Use existing terminal statuses compatible with Clear History (success/failed/cancelled); if using interrupted, explicitly update and test all clear/status consumers. Prefer existing failed/cancelled states.
- Recovery must not clear a newer activation, change a completed financial result to a fabricated result, or truncate committed history. Handle queued-before-claim, claimed-before-start, running, cancelling, writer drained but parent finalization failed, and terminal parent with stranded activation. Cover history ON and OFF direct activations explicitly, but do not impose per-bar history overhead on OFF.
- Preserve existing backtest RPC, legacy insert guard and terminal guard. Add ownership fencing without opening a bypass for old callers. Plan deployment: additive migration first, mixed-version handling, drain old processes, then enforce token/lease requirements and enable recovery for leased runs. Do not infer abandonment of legacy unleased active runs during rollout; document a safe operator reconciliation procedure after verifying old owners have stopped. If token-aware RPC is introduced, update generated backend/frontend types and setup/database-schema.sql + database-contract.sql. Keep previous RPC/guard available only for controlled rollout, reject legacy direct writes once a run requires a token. No destructive migration or automatic replay of abandoned runs.
- Emit structured metrics/logs for lease acquisition, renewal failures, lease loss, expired candidates, recovered runs and unresolved reconciliation; no secrets, raw history payloads or per-bar logs. Document bounded operational recovery for unavailable DB.

Acceptance: kill owner mid-initialization, execution, capacity wait, DB write and final drain; run recovery on another replica; prove active live owner is never prematurely recovered, expired owner cannot append or finalize after recovery, committed rows stay visible, matching activation is released, next run works and clear/delete is allowed. Test two recoverers, network partitions, delayed heartbeat, lease renewal vs recovery race, pre-start claims and rollout with unleased old runs. No claim to recover unsaved memory.

## 3. P1 — Parent finalization and activation release reconciliation

### Problem

In WorkflowLifecycleService activation, finishBacktestRun is attempted and releaseBacktestActivation runs in finally even when terminal persistence fails. A parent can remain running/cancelling with the workflow inactive; the inverse can occur if terminal commit succeeded but release failed. Lost HTTP responses can make either outcome ambiguous. Existing backtest recovery exclusion compounds the issue.

### Fix

- Trace outer setActivationState error cleanup as well as inner activation finally, deactivation, WorkflowExecutionService.cancelManualRun, runPreparedBacktest, report finalization and deletion. Do not unconditionally release an owned started activation when its terminal state has not been established. Avoid double finalization that changes a prior success into failed just because its response was lost.
- Preferred design: one service-role transactional terminalization RPC or equivalent atomic guarded operation that locks in the consistent workflow/user/parent order, verifies owner token and current activation, transitions eligible parent from running/queued/cancelling exactly once after client writer drain, persists final public result/diagnostic, and conditionally clears only the matching active_execution_id. Use existing result serializer and preserve cancellation precedence. Idempotent retries acknowledge an already-terminal outcome without writing cleared result or modifying timestamps/error metadata, even after Clear History.
- If retaining separate calls, use a durable reconciliation protocol that enforces the same invariants: read back parent status on lost response, bounded retry of transient failures, release only on confirmed matching terminal transition, recovery of terminal-parent/stale activation. Do not treat an absent update row as cancellation success without checking durable status. Never overwrite a newer activation.
- Maintain existing financial reporting policy: report result/status is a separate write path; do not publish financial completion for an unfinished strategy or discard completed financial results due to a history failure. Keep current public parent error semantics; report history completeness accurately in diagnostics. Reconcile nonterminal report status on abandoned run without recomputation. Persist failure details safely; if both strategy and history failed preserve both. Avoid adding independent history status UI in this phase.
- Keep lease active until outcome confirmed; if retries fail, leave recoverable durable ownership state and structured diagnostic, not silent success. On recovery an unknown result is explicitly failed/interrupted, not recreated from guesses.
- Review legacy backend terminal cancellation and activation release during migration rollout; no old owner can release or terminalize a token-fenced run. Maintain parent insert guard and clear/prune locking. Test finish vs cancel/clear/recovery and conflicting updates; ensure ownership predicates are atomic.

Acceptance: simulate DB failures before/after commit of parent terminal update, activation release and report update; retry after Clear History, concurrent cancellation/finalization, stale owner, new activation and crashed owner; verify no parent/activation contradiction remains after reconciliation and no result resurrection. No success returned unless durable result is known.

## 4. P1 — Overall graceful shutdown deadline

Files: GracefulShutdownHandler.ts, index.ts, jobQueueManager.ts, BacktestSessionManager.ts, lifecycle ownership code.

- Current Promise.race bounds initial localDrain only. worker.close, strategy stop, queue/Redis close, RunSyncService/FillSyncWorker flush and websocket shutdown still follow. Define one overall monotonic shutdown deadline for all steps, aligned with deployment termination grace period; reserve time for critical DB finalization and transport close. Validate positive configured timeout and expose remaining budget.
- Stop accepting HTTP/activation/session/work admissions first; retain a single signal handler. Track in-flight parent creation and activation claim as well as initialized sessions; stop local BullMQ intake without affecting other replicas. Cancel producers, let accepted history drain while dependencies/lease renewal remain available; await parent terminalization and activation release. Close shared services only after dependent work settles or deadline is reached.
- Bound each later cleanup by remaining budget; use explicit cooperative cancellation/timeouts where possible. Promise.race alone does not cancel underlying operations. Ensure forced shutdown does not continue background writes while closing transports; stop renewing lease, abort requests where possible and rely on DB fencing/expiry recovery for unresolved outcomes. Do not announce clean shutdown or successful history on deadline expiry; log owned run IDs/counts and acknowledged/unconfirmed state safely, choose explicit forced exit behavior. No durable replay promise.
- Audit both history-enabled and disabled direct runs, manual/live queue jobs, startup-before-signal-registration and repeated signals. Ensure run/position/fill sync cleanup is not accidentally removed or applied to remote replicas. Test dependencies unavailable, pause/close hanging, DB request timeout/retry, active initialization, final drain and parent finalization. Assert elapsed shutdown bound (with measured runtime tolerance) and restart reconciliation.

## 5. P1 — Complete mandatory correctness tests before tuning

Neither reviewed PR adds test files or supplies passing CI/benchmark evidence. Implement focused tests and run backend build/typecheck, existing VM/adapter/portfolio/warm-up/history tests, and relevant live/manual/lifecycle regression tests. Use isolated test database; never run destructive tests against production. Add reproducible test commands and results to PRs.

### Serialization (#1018)
- Compare semantic persisted JSON against pre-optimization serializer for mutable/reused objects, repeated node invocations, Date/undefined/Unicode, nonfinite values, unsupported types, cycles, invalid envelopes, internal control/error cause, variableInputs and node outcomes/timing/order.
- Native encoder vs recursive-validator depth difference is now documented; test valid native-serializable deep payload and fallback diagnostic when final RPC encoding exceeds supported depth. Explicitly define acceptable diagnostic difference, not untested claim of exact parity.
- Test actual JSONB representation and exact UTF-8 row size, including RPC envelope overhead where applicable.

### Writer (#1019)
- Inject transport, capacity, timer or deterministic mocks. Slow write overlaps producer; row count 199/200/201, byte threshold, 500 ms flush, partial batch, one standalone oversized row, exactly below/at/above 8 MiB ceiling. Verify exclusive permits and diagnostic (run/bar/symbol/bytes), including real deployed request limits and JSONB expanded-text SQL limit.
- Queue fairness and per-session/process capacity, concurrent sessions, cancellation while waiting for capacity/permit, build-row failure, pending admissions, duplicate close, no late enqueue, no unhandled rejection, no leaks/deadlocks. Retain acknowledged rows on exhaustion, count rejected/unconfirmed/unsent/missing correctly. Network timeout with committed response lost, retry same deterministic IDs/payload, permanent rejection. Confirm no successful history with missing accepted rows.
- Real database migration tests (fresh install and existing migration path): service-role-only functions, wrong owner/workflow/parent/state, malformed row/UUID/scope/result, duplicate batch, ID collisions, running/cancelling insert, terminal rejection, clear vs delayed insert and parent finalization lock races. Test legacy direct upsert guard and terminal result guard, privileges, setup contract and mixed-version rollout. Confirm no history resurrection after clear.
- Lifecycle tests per sections 2–4; validate clear/delete and UI scope/pagination/selection/filters. No changes to live execution or manual workflows from new shared shutdown path.

### Financial parity
Compare logging OFF, previous ON and optimized ON on identical deterministic candles/graph/config for compiled (Switch/joins) and dynamic (Loop). Compare exact ordered orders/fills/trades, timestamps, positions, cash/equity, drawdown and performance statistics, warm-up readiness, no-order/failed/cancelled and multi-symbol cases. Normalize wall-clock timing/run IDs across distinct runs; retry IDs must be identical within the same run. Validate OFF fast path and no extra per-node work. Do not equate absence of direct financial-code changes with proven parity.

## 6. P2 — Measure RPC cost before optimizing

Source: migration 20261208070000_fence_backtest_history_writes.sql, write_backtest_history_batch and guard_backtest_history_insert. RPC validates JSONB, UUIDv5, locks owner/workflow/parent, inserts and verifies conflicts; legacy BEFORE INSERT trigger also calls parent-lock helper per inserted row. For 200 rows this can mean up to 200 extra helper invocations even though the transaction already holds locks.

- Profile actual request latency and DB-side execution using test Supabase/representative PostgreSQL, statement statistics/EXPLAIN where available, and controlled comparison of prior direct writer vs fenced writer vs async writer. Separate JSONB validation/scans, UUID checks, trigger queries, index/TOAST writes, network and lock wait where instrumentation allows. Do not disable production guards for a benchmark.
- If material overhead is measured, consolidate validated input parsing and reduce repeated lock/validation work with a safe transaction-aware design. Preserve direct legacy insert safety and service-role authorization; do not trust a caller-controlled session GUC/flag as sole bypass. Prefer retaining guard if improvement is insignificant; after legacy rollout, consider dedicated fenced path and restricted direct child writes only with audited permissions and migration strategy.
- FOR UPDATE on same parent serializes batches. Test lock contention/deadlocks with parent finalization, lease renewal/recovery and clear; only consider weaker compatible lock mode if it still conflicts with all terminal updates and recovery fences. No speculative weakening of safety.
- Coordinate lease renewal with writer locks and long batches; measure contention rather than treating lease misses as proof of abandonment.

## 7. P2 — Capacity, memory and batch tuning

- Keep current baseline: 200 rows / 1 MiB normal batch, 500 ms partial flush, 16 MiB session + 64 MiB process encoded reservation budgets, 8 KiB charging, maximum 8 MiB standalone row, one ordered writer/session and two write permits/process.
- Measure true admission stalls, reservation versus retained bytes, combined partial/queued/in-flight/reserved rows and bytes, per-session/global utilization, semaphore wait, age/size-triggered flush counts and sampled RSS/heap. Current peakProcessReservedBytes is a process-lifetime high-water mark; label it accurately or collect a run-window high-water metric without resetting global state for concurrent sessions. Separate current-bar capture and SDK temporary memory where feasible; do not claim queue byte limits are strict heap limits. Add stress sampling of GC/event-loop delay and concurrency. If memory pressure occurs before admission, bound simultaneous captures/producers.
- Current 8 MiB upfront reservation can stall even small rows after ~8 MiB retained capacity in a 16 MiB session. Benchmark before modifying. Evaluate bounded actual-size admission or incremental reservation with exclusive expansion; ensure pre-admission captures are accounted for and no lock ordering/deadlocks or unlimited buildRow promises. Preserve full outputs and explicit oversize rejection; document actual supported deployment limit (RPC request envelope, SQL JSONB text expansion and server/gateway limits).
- Benchmark 200/1 MiB, 500/2 MiB and 1000/4 MiB with one consumer first. Application and RPC currently enforce 200-row/size limits, so test configurations require consistent SQL/client configuration changes and validation, not just changing constants. Measure UI visibility and latency for different partial flush ages.
- Only evaluate two concurrent batches per session if measured benefit and lock semantics permit; preserve bounded global permits, out-of-order acknowledgment/error accounting and final drain. Two existing permits apply across sessions, not two writers for one run. Do not assume proportional speedup. Check cross-replica DB capacity and live workload interference.

## 8. Performance evidence and merge gates

Reported baseline: 7,488 compiled bars, OFF 4.30 s, ON 54.35 s after initialization; write attempts 40.91 s. This is supplied evidence, not a reproduced result. Repeat identical benchmark OFF, original ON, #1018 ON, initial #1019 ON and latest hardened ON; record commit, graph/data/config, hardware, database region, initialization separately and total elapsed including drain. Then test representative 100k symbol events, stress/concurrent sessions, warm-up/multi-symbol, scalar and large payloads, both engines, history panel open/closed. Repeat trials, report median/p95, actual rows/bytes, throughput, capture/encoding time, producer stall, writer permit/service/drain, retries and DB resource/latency, peak RSS/heap, live workload effects. Do not double count overlapping writer time.

Original provisional target: at least 25% lower median end-to-end logging-enabled time on representative 100k-event workload; investigate >5% logging-disabled regression. Correctness is non-negotiable even if performance goal is missed. If RPC overhead or DB ingestion dominates, revise based on measurements rather than increasing complexity. Publish actual evidence, not theoretical estimates.

## 9. Delivery order and rollback

1. Add #1018 contract/depth tests and benchmark; merge prerequisite once validated.
2. Validate existing #1019 RPC/guards/writer; implement direct-run lease and recovery, atomic/idempotent terminalization and activation reconciliation. Keep reviewable commits and schema/setup/types aligned.
3. Fix overall shutdown deadline and shared lifecycle regression tests; run concurrent database fencing and failure simulations, including rollout/rollback.
4. Demonstrate financial parity and baseline performance. Add missing diagnostic measurements; tune RPC/batch/capacity only when warranted. Repeat tests and publish full-drain metrics.
5. Retarget stacked PR to dev after #1018. Apply fence migration before backend rollout, deploy additive ownership changes in stages, drain legacy owners before strict token enforcement/recovery. Rollback must retain terminal/write fencing and compatible ownership checks; do not re-enable old unfenced writes. Maintain operator instructions for stuck legacy runs and forced exit.

Do not mark production-ready until lease/recovery, finalization/clear safety, shutdown, writer/serialization tests, real DB integration, financial parity and performance evidence are satisfied. No changes to strategy logic or unrelated optimizations. Optional Phase 2B/4/5 work remains deferred.
