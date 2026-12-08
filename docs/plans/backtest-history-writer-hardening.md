# Backtest execution history — PR #1018/#1019 hardening and performance follow-up

## Scope and baseline

Target: `dev`. This is a follow-up implementation plan, not runtime changes.

- Original plan: [backtest-execution-history-performance.md](backtest-execution-history-performance.md).
- Current dev reviewed: `c1884fb323f7a0d1f13e6b1ed3f2bfacc44eb164` (Phase 1 instrumentation, PR #1017).
- [PR #1018](https://github.com/Coreza-io/coreza/pull/1018), head `a951b1de05db29b1dff8c035dd444e06a866dfdb`: Phase 2A.
- [PR #1019](https://github.com/Coreza-io/coreza/pull/1019), head `2c7c9b3651fdb409a4417e5e4f450bff72381371`: Phase 3, stacked on #1018. Both are open drafts at review time. Implement fixes against the combined head; do not assume either PR is already merged into dev. Keep the stack reviewable, merge #1018 before #1019 or rebase the combined fix onto dev after the prerequisite is merged. Do not duplicate changes.
- Reported baseline (PR description, 7,488 compiled bars, after initialization): OFF 4.30 s; ON 54.35 s; attributed history 47.74 s; write attempts 40.91 s. These are not independently reproduced measurements. Write-attempt time includes SDK encoding, network, server and response, not pure PostgreSQL time.
- No test additions or post-optimization benchmark evidence in the reviewed PRs. Preserve the existing architecture: observation-time snapshots, SDK-compatible serialization, bounded FIFO asynchronous writer, deterministic IDs, retry/idempotency. Do not rewrite the VM, change financial calculations, reintroduce cumulative portfolio trades, truncate outputs, or change history defaults.

## 1. Review disposition

| Area | Current implementation | Follow-up |
|---|---|---|
| Phase 1 instrumentation | Existing counts, capture/write timings, latency histogram and sampled RSS | Clarify overlap, add true admission/semaphore waits and combined capacity metrics; benchmark |
| Phase 2A | Removes second recursive payload walk; retains SDK and exact JSON sizing | Contract parity tests, including deep nesting fallback |
| Phase 3 writer | One ordered consumer/session, two permits/process, 200 rows/1 MiB, 500 ms partial flush | Retain; validate queue, retries and lifecycle |
| Capacity | 16 MiB/session, 64 MiB/process; 8 KiB units; reserves 8 MiB before every row | Measure conservative admission and unaccounted capture memory; tune only with bounded alternative |
| Oversized rows | Exclusive write permits, 8 MiB hard ceiling | Verify supported transport/DB limit, actionable diagnostics and boundaries |
| Local/remote cancel | Durable cancelling status and one-second DB poll, producer-owned drain | Audit every terminal/cleanup path, initialization races and shutdown |
| Late DB commit | Client attempt settlement, no DB fence | Critical: transaction-level fencing with parent status/ownership |
| Tests/financial parity/performance | Unverified | Mandatory gates |
| Phase 2B / Phase 4 / Phase 5 | Deferred | Do not expand scope without measurement or product approval |

## 2. Fix A — Phase 2A correctness and regression coverage (P1)

Files: `BacktestBarHistory.ts`, `nodeResult.ts`, `workflowRunResultContract.ts`, new focused capture tests.

- Preserve #1018's observation-time stringify/parse and shallow envelope validation; no second full recursive walk in the normal path.
- Compare canonical persisted JSON against the pre-#1018 serializer. Test mutated/reused outputs across and within a bar, repeated node IDs (last result, complete order and timing counts), Date/undefined/Unicode, nonfinite values, circular references, unsupported instances, invalid envelopes, internal control stripping, error cause and safe diagnostics, variableInputs, and deeply nested outputs.
- Explicitly test the RangeError fallback and the distinction between native encoder and recursive validator stack limits. If exact behavior differs, define and test an equivalent diagnostic policy or a narrow fallback; do not silently discard an otherwise valid output or change live/public serialization globally.
- Test byte thresholds with UTF-8 multibyte content, array brackets and separators. Preserve actual JSONB object result, not a quoted JSON string. Preserve graph/version, sequence, bar time and node outcomes.
- Run existing backend build and relevant tests; add a focused benchmark comparing Phase 1 baseline vs Phase 2A. No custom pre-encoded transport in this fix.

## 3. Fix B — Database-side late-write fence (P1, correctness blocker)

### Problem

The writer retries ordinary PostgREST upserts with a 15-second client timeout. A lost response or timed-out attempt can leave a commit unconfirmed. Client-side close/drain cannot prove that every database transaction stopped. The existing clear RPC locks the parent, checks terminal status, deletes child rows, and clears the parent result. Ordinary child upsert does not acquire the parent lock or test its status. A late transaction could insert rows after terminal status/clear. This is a possible race, not a reproduced incident.

### Required design

- Add a narrowly scoped service-role-only transactional RPC (e.g. `write_backtest_history_batch`) in a new migration. This is an explicit justified exception to the initial no-migration constraint in the original plan: strict no-late-write correctness cannot be guaranteed solely by client code. No table redesign is required.
- RPC inputs: parent run ID, workflow ID, owner ID and typed/validated batch rows. Lock the authoritative parent row in the same transaction using a lock mode conflicting with terminal updates and clear (e.g. FOR UPDATE; evaluate FOR SHARE if concurrency later warrants). Check ownership, parent identity, executionMode, backtestStarted, barHistory and eligible state (running or cancelling so already accepted records can drain). Reject missing, unstarted, terminal or mismatched parents.
- Validate child rows belong to that parent/workflow/user and have expected child scope, sequence, status and fields. Whitelist insert columns, derive ownership/parent metadata where practical, preserve UUIDv5 identities and full JSON payload. Verify deterministic ID/sequence invariants at the appropriate boundary. Never allow generic arbitrary workflow_runs writes through this RPC. Use explicit schema qualification, restricted search_path, revoke public/anon/authenticated access and grant only service_role.
- Insert batch transactionally with ON CONFLICT (id) DO NOTHING, retaining existing retry idempotency. Verify conflicts are consistent with the same logical parent/sequence; unexpected conflicting IDs must surface an error. Return acknowledgment semantics, not a false inserted-row count. Keep bounded input size/count policy compatible with standalone oversized rows.
- Update BacktestHistoryWriter to call this RPC via existing SDK, retain timeout/retry/backoff and deterministic payload. Classify fence rejection as permanent; network response loss remains unconfirmed until acknowledged. Do not report unknown rows as definitely absent.
- Verify all terminal parent updates conflict with the same parent lock (including finishBacktestRun, cancellation and any administrative/recovery transitions). The current clear RPC already uses FOR UPDATE; ensure all scoped clear/prune paths are compatible and review parent deletion/workflow deletion. A write acquiring lock first must commit/rollback before terminal transition; one arriving after terminal must be rejected. A terminal parent is never reopened for retry. Avoid lock inversions (existing start RPC locks workflow then run; avoid acquiring workflow lock after parent lock).
- Protect parent result from late terminal rewrites after clear: audit finishBacktestRun's cancellation branch (currently allows cancelling/cancelled) and use conditional ownership/state transitions so retries cannot repopulate cleared terminal data. Retain idempotent terminal acknowledgment without rewriting history.
- Regenerate DB types, include migration deployment order (RPC first, then backend), and explicitly account for old backend instances still performing direct upserts during rolling deploy. Do not claim fencing until legacy writers are drained/disabled or prevented by a narrowly scoped database guard. Do not revoke general live-history access or break existing live/paper persistence.
- Test real PostgreSQL/Supabase transactions with a delayed writer, concurrent terminal update/clear, response loss/retry, duplicate batch, wrong owner/parent, queued/unstarted/terminal/missing parent and cancelling drain. Verify no post-terminal insert or post-clear resurrection. Test deployment compatibility and lock/statement timeouts. Benchmark RPC overhead and lock contention. If DB changes are not approved, explicitly accept the weaker client-only guarantee rather than declaring this invariant complete.

## 4. Fix C — Writer reliability, capacity and lifecycle (P1)

Relevant combined-head files: BacktestHistoryWriter.ts, BacktestBarHistory.ts, BacktestSession.ts, BacktestSessionManager.ts, BacktestLifecycleAdapter.ts, runPreparedBacktest.ts, jobQueueManager.ts, WorkflowExecutionService.ts, WorkflowLifecycleService.ts, WorkflowRunRepository.ts, GracefulShutdownHandler.ts, backtest routes.

### C1. Writer lifecycle and error handling

- Keep FIFO and single consumer per session initially. Test slow write overlap, partial flush, exact row/byte boundaries, timer races, final partial batch, repeated close and no enqueue after close. Ensure close resolves only after all accepted work is acknowledged or explicitly accounted for, including active writer and any outstanding admission operations.
- Audit capacity reservation release on every path: abort while waiting for session/global capacity, buildRow throwing, oversize rejection, queue flush, semaphore wait, retry exhaustion and close. Keep pending producers from hanging. Avoid deadlock between local and global reservations, including many sessions and exclusive oversized writes. Verify no unhandled background promise rejection.
- Make the failure policy explicit and consistent. Current write exhaustion stops admission, releases/discards pending unsubmitted rows, keeps acknowledged rows, reports unconfirmed/missing rows; row-build failure is recorded by facade and previously accepted rows can drain. Test both. Preserve first history error and original strategy error. Do not silently return success for incomplete history.
- Expose exact outcome counts (eligible/captured/produced/submitted/acknowledged/unconfirmed/unsent/missing); distinguish ambiguous commit from confirmed rejection where possible. Do not introduce independent persisted history/financial status in this phase; preserve original phase 1–3 parent failure policy.
- Use injectable transport/timers/capacity or narrowly scoped mocks so failure/timeout/race tests are deterministic. Retain existing 3 attempts, transient SQL codes, HTTP/network handling and idempotent payload. No unlimited promises or fire-and-forget persistence.

### C2. Session disposal and cancellation

- Trace all callers of deleteSession, stopBacktest, stopAll, cleanup, initialization failure, replacement, editor expiry, delete routes and terminal-status methods. Existing deleteSession performs synchronous cleanup; ensure a persisted session cannot be destroyed while initialization, batch completion, capture or writer drain is active. Centralize persisted-session disposal around idempotent awaitable stop-and-drain. Keep editor behavior separate where no history writer exists; do not introduce unnecessary changes for logging OFF.
- Make ownership and handoff explicit for concurrent stop/delete, runPreparedBacktest finally, session replacement and shutdown. Prevent new run from replacing a still-draining previous session, and ensure resource destruction occurs once. Cover exceptions before the main runBatch try/finally (compile, initialization, early abort). Ensure no history-enabled run can settle before accepted rows are drained or accounted for.
- Retain durable cancelling state and producer-owned finalization. Audit requestCancellation, markRunCancelled, finalizeQueuedCancellation, cancelActiveRuns, finishBacktestRun and all other status/recovery paths. Use atomic guarded DB predicates rather than check-then-update alone for started-history runs; cancellation of a truly queued/unstarted run may be acknowledged immediately, but a running producer retains terminal ownership. Test queued-to-started race, local cancellation and remote cancellation from another backend instance.
- Preserve the one-second remote DB poll initially; instrument query count/errors/latency. Review failures and cleanup of timers/in-flight polls. Consider Redis cancellation notification with DB reconciliation only if measured overhead warrants it; do not send per-bar history to Redis.
- On shutdown: stop admitting new sessions/activations before snapshotting tracked work; cancel running producers, await session drain and parent terminal finalization, then release resources. Audit activation registration races and existing shutdown timeout/hosting termination grace period. Three 15-second attempts plus backoff and queued batches can exceed a 30-second grace period. Define bounded shutdown deadline and explicit interrupted/unconfirmed handling without falsely declaring complete history. Crash recovery/durable spool remains out of scope; DB fence protects against late writes, not loss of uncommitted memory.
- Preserve financial result finalization and workflow status semantics, including cancellation during final drain. Do not release activation/allow clear until accepted writes have settled and terminal fencing applies. Test existing UI cancellation/clear behavior with no frontend changes unless required for correctness.

## 5. Fix D — Capacity measurement and tuning (P2)

- Current writer reserves the maximum 8 MiB weight per row before building it, then releases unused capacity after charging rounded actual size. For 2 KiB rows, retained charge is 8 KiB; reservation is intentionally conservative. This is not a leak, but an otherwise small row may stall when retained capacity exceeds roughly 8 MiB of the 16 MiB session budget.
- Measure reservation pressure, actual blocked time vs immediate admission overhead, combined queued+partial+in-flight+reserved bytes/rows, global utilization, semaphore wait, largest capture/row, peak heap/RSS, GC and event-loop delay. Report sampled memory as sampled, not a strict heap bound. Track current-bar snapshots and SDK temporary buffers: capture occurs before writer admission, so encoded queue budgets do not bound all memory.
- Keep current reservation strategy as the reference. Only if measured stalls or memory justify a change, evaluate actual-size admission with a bounded single pending capture per producer and process-wide cap, or incremental reservation with a guaranteed exclusive expansion path. Explicitly model pre-admission row/capture memory and prevent circular waits/hold-and-wait deadlocks. Never build an unbounded queue just to learn row sizes.
- Validate the 8 MiB application row ceiling against actual Supabase/PostgREST request limits, realistic maximum node outputs and memory budget. Define supported limit and include parent/bar/symbol and measured bytes (not payload) in failure diagnostics. Test exactly below/at/above ceiling; rows above normal batch cap go alone and hold both writer permits. Do not truncate or silently skip a row. A new hard rejection must be documented as a behavior constraint compared to the old writer.
- Add load tests for concurrent sessions, many tiny rows, large rows, slow database, retrying writers, cancellation and fairness. Keep 16 MiB/session, 64 MiB/process, 8 KiB charging and two permits as baseline until evidence supports adjustment. All process limits are per process, not deployment-wide; measure multi-replica DB contention and add deployment-wide control only if needed.

## 6. Fix E — Performance tuning and benchmark acceptance (P2, after correctness)

- Repeat the reported 7,488-bar run using identical graph, candle data, dates, symbols, config, engine, hardware and DB region. Record OFF, pre-#1018 ON, #1018 ON, #1019 ON and hardened ON independently. Record exact commit, settings and output parity.
- Run representative 100k-symbol-event and stress workloads, warm-up/multi-symbol, scalar/large outputs, compiled and dynamic engine separately, with/without open history panel; repeat trials and report median/p95. Include actual DB ingestion (not mock only). Record wall time including final drain, initialization separately, capture/serialization, true producer stall, writer semaphore wait, writer service, retries, bytes, batch fill/age flush counts, heap/RSS, throughput and concurrent live workload impact. Do not add overlapping writer time to producer elapsed.
- Initial experiment matrix: 200 rows/1 MiB/one ordered consumer (current), 500 rows/2 MiB/one consumer, 1000 rows/4 MiB/one consumer. Keep request/row limits valid and memory bounds intact. Evaluate changes to 500 ms partial batch age based on UI latency and batch fill. Benchmark batch-size changes individually before combining them.
- The two global permits allow two backtests to write concurrently, not two writers within one backtest. Consider two in-flight batches per session only if single-consumer throughput remains limiting and DB contention/latency measurements support it. Maintain deterministic IDs/sequences, failure accounting, bounded global/per-session permits, drain all accepted in-flight writes, test out-of-order acknowledgment and errors. If DB fence serializes same-parent requests, do not expect linear concurrency gains; evaluate compatible lock mode or retain single writer. Do not enable four concurrent writers or larger batches without evidence.
- Report actual ingestion throughput; async overlap cannot remove the 40.91 s baseline write service by itself. Do not promise a speedup. Original target: >=25% reduction in median end-to-end ON time on representative 100k-event workload and investigate >5% OFF regression. If target missed, document bottleneck and revise tuning, not correctness guarantees.
- Phase 2B pre-encoded transport, realtime changes, independent history status, optional warm-up exclusion, object storage/deduplication and durable Redis/spool remain separately scoped and deferred unless benchmarks justify them.

## 7. Mandatory test and merge gates

| Gate | Evidence |
|---|---|
| Serialization | Old vs optimized persisted JSON parity, immutable snapshots, invalid/deep output diagnostics and byte sizing |
| Queue | Slow writer overlaps producer; 199/200/201 rows, byte threshold, 500 ms timer, oversize, limits, fairness, backpressure, drain |
| Failure | Retry same IDs/content; rejected fetch, timeout/ambiguous commit, permanent error, producer/consumer failure, cancellation while full; no unhandled promise or deadlock |
| DB integration | Real JSONB shape, ownership, fence lock ordering, retries, no late writes after terminal/clear, run-scoped reads and cleanup |
| Lifecycle | Normal/failure/cancel, pre-start and cross-process race, replacement/stop/delete, initialization, shutdown, no late finalization/activation release |
| Financial parity | Logging OFF/current ON/optimized ON for compiled (Switch/joins) and dynamic (Loop); exact ordered orders/fills/trades, positions, cash, equity, statistics and relevant timestamps |
| Performance | Repeated post-fix 7,488-bar/100k-event/stress benchmarks, full drain, concurrency/RSS, log-disabled regression, measured target |
| Build | Backend build/typecheck, relevant history/VM/adapter/portfolio/warm-up tests; frontend tests if touched; DB migration integration and rollout validation |

For distinct runs, compare logical sequence and normalized outputs rather than UUIDs generated from different parent IDs. Retry within a run must retain identical IDs and content. Report actual test commands/results and any unverified scenario; do not mark a phase complete based on static review alone.

## 8. Delivery order and rollback

1. Add focused Phase 2A tests and baseline evidence to #1018; merge/rebase prerequisite only after validation.
2. Harden #1019 writer and session/cancellation lifecycle with regression tests; include transactional DB fence as a separately reviewable migration/RPC change (coordinate rollout, keep existing client path until safe). Complete correctness gates before performance tuning.
3. Add missing metrics and capacity/oversize diagnostics, run representative benchmarks, tune batch limits or concurrency only if proven beneficial.
4. Keep optional later phases deferred. No unrelated refactor, no trading logic changes, no frontend contract changes unless required for correctness. Retain existing history rows and live/paper behavior.

Rollback: keep the DB fence migration additive where possible; revert writer changes to a safe blocking implementation that still respects fencing. Do not roll back to unfenced direct writers while advertising strict no-late-write guarantees. Do not drop the RPC while deployed callers still depend on it. Record known limits and deployment steps in PR descriptions.

Final acceptance: complete and correct history for every intended capture on normal completion, explicit partial/unconfirmed accounting on failure, no terminal/clear race, bounded resource usage, tested financial parity and measured end-to-end improvement. This plan does not itself implement or validate any fix.
