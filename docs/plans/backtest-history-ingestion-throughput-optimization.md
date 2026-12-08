# Backtest execution history — ingestion throughput regression and optimization

## Scope

Target: dev. Baseline repository commit `3175b2aceeea02c278f8ada83e0fedf7f9b6d7fb` (PR #1020 brought #1018/#1019 history writer and recovery into dev). Follow-up to [original performance plan](backtest-execution-history-performance.md), [hardening plan](backtest-history-writer-hardening.md), and [lifecycle recovery plan](backtest-history-lifecycle-recovery-and-validation.md). This is a plan only; no migration, data changes or runtime fix applied.

Retain the existing compiled/dynamic engines, immutable full node snapshots, deterministic sequence/UUIDs, bounded writer, transactional write fence, direct-run ownership lease, atomic terminalization, final drain, retry/rejection accounting, recovery and clear semantics. Do not sacrifice history completeness or trade/financial correctness to improve speed. No new Redis per-bar queue, storage redesign, custom transport, or financial logic changes in initial phases.

## 1. Actual benchmark and database evidence

User-supplied compiled SNPS/CDNS run, 7,488 strategy timestamps plus 21 warm-up timestamps, two symbol events per timestamp:

| Metric | History OFF | History ON |
|---|---:|---:|
| Initialization | 39.408 s | 39.422 s |
| Runtime after initialization (includes finalization) | 5.3048 s | 88.8052 s |
| Strategy bars/sec | 1412 | 84 |
| Symbol executions | 15018 | 15018 |
| Reported return | 148.21% | 148.21% |

History ON: 1838 trades, 190540 observed node invocations, all 15018 rows acknowledged, 0 retries/failed batches/rejections/unconfirmed/missing rows. Financial parity beyond total return is not yet proven. Earlier reported run OFF 4.30 s, ON 54.35 s, write attempts 40.91 s. Current ON is 63.4% slower than that reported baseline, OFF 23.4% slower; not controlled comparisons until workload, environment and commits verified.

| Current history metric | Value |
|---|---:|
| Producer capacity wait | 73.546 s (82.8% of elapsed) |
| Writer attempts | 86.657 s (overlaps producer; not additive) |
| Writer permit wait | 6.7 ms |
| Observer time | 2.686 s |
| Row result build | 0.847 s |
| Row encoding | 1.089 s |
| Final drain | 2.294 s |
| Total encoded rows | 125582487 B = 119.76 MiB |
| Average row | 8362 B (8.17 KiB) |
| Largest row | 13335 B (13.02 KiB), no oversized rows |
| Acknowledged batches | 144 (104.3 rows/batch average) |
| Age-triggered flushes | 62 |
| Average client write attempt | 601.78 ms |
| Batch latency upper bounds p50/p95/p99 | 512/2048/4096 ms |
| Peak buffered payload | 5.48 MiB |
| Peak in-flight payload | ~1 MiB |
| Peak charged session capacity | 16 MiB |
| Peak sampled heap/RSS | ~253 / 446 MiB |

Writer ingestion ~173 rows/sec, ~1.38 MiB/sec by encoded row bytes; OFF strategy throughput 2831 symbol invocations/sec. Bounded queue is saturated because sink throughput is much lower than producer; more memory alone moves the waiting to final drain. RecordMs contains wait and build/encoding; do not add overlapping measures.

### Read-only Supabase inspection (2026-12-08)

Project: Coreza-io's Project, ap-south-1, PostgreSQL 17. Live catalogs confirm both fence and lease migrations' functions/guards present. pg_stat_statements and uuid-ossp installed in extensions schema. Query statistics (cumulative, track=top, reset 2026-09-07 05:17:17 UTC):
- PostgREST leased history RPC statement: 144 calls, total execution 40370.6 ms, mean 280.35 ms, max 2227.87 ms; 651912 shared buffer hits, 32 reads, 60870596 WAL bytes. Returned rows=144 reflects RPC responses, not history child row count.
- Recovery RPC: 41 calls, total 494.4 ms, mean 12.06 ms; renewal RPC: 16 calls, total 170.2 ms, mean 10.64 ms. These are not attributed to a single run without deltas.
- 144 statement calls match benchmark's 144 write attempts. Strong alignment, not proven exclusive attribution: counters are cumulative. If matched, server execution ~40.37 s vs client request duration 86.66 s, gap ~46.29 s (321 ms/request). Gap is not pure network latency: planning, serialization, request upload, gateway/pool wait, transaction/commit, response and other measurement boundary differences may contribute. Server timing is ~47% of client attempt time; neither SQL-only nor network-only explanation is sufficient.
- High shared hits and few reads do not prove CPU is the bottleneck. WAL generation and transaction commit/locking need independent measurement. track=top does not isolate nested PL/pgSQL helpers.
- workflow_runs: 228 MB total, 15 MB indexes, 165 MB TOAST, ~59940 estimated live rows / 28 dead rows, 12 indexes. Lease table 40 kB. Snapshot only, not per-run storage cost. Catalog query found zero publications containing workflow_runs at inspection time; do not prioritize Realtime WAL fanout without confirming environment and actual subscription path.
- Performance advisor reports RLS initplan warnings on various tables including backtests; not proof that service-role RPC insertion is affected. Do not make unrelated global RLS changes. Consult [advisor documentation](https://supabase.com/docs/guides/database/database-linter?lint=0003_auth_rls_initplan).
- No production SQL writes, config resets, EXPLAIN ANALYZE of writes, or migration performed. Source: read-only Supabase catalog, pg_stat_statements and table-stat queries; see reproducible queries below.

## 2. Phase 0 — establish reproducible bottleneck attribution (P1)

Files: BacktestHistoryWriter.ts, BacktestBarHistory.ts, BacktestSession.ts, benchmark scripts, migrations `20261208070000_fence_backtest_history_writes.sql` and `20261208080000_direct_backtest_leases.sql`.

1. Use identical candle inputs, graph/revision, warm-up, symbols, resolutions, payload contract, DB compute/region, backend location, Node version and network. Record actual running backend commit and deployed migration versions. Repeat same 7488-timestamp case at least 3–5 times, alternate OFF/ON and old/new variants to reduce drift. Compare isolated test database with identical schema/indexes, not production data manipulation.
2. Snapshot pg_stat_statements before/after each test; calculate deltas by queryid/dbid/userid/toplevel (account for counter resets/eviction), do not reset shared production statistics. Include planning time if enabled, calls, total_exec_time, rows, shared/local/temp blocks, WAL bytes and timings available on deployment. Top-level PostgREST call covers nested SQL; nested breakdown requires test-only track=all, track_functions or auto_explain with nested statements, only if available/approved. Instrument elapsed phases in test RPC separately if needed; avoid per-row telemetry writes.
3. Collect gateway request/response duration, request bytes including RPC wrapper, SDK encode/fetch duration, connection reuse, upload latency, pool/lock wait, server statement time and transaction commit where available; use request IDs or narrow benchmark time windows. Inspect PostgreSQL wait events, locks, CPU, I/O, WAL/commit, pg_stat_user_tables, pg_stat_user_indexes and TOAST. Use Supabase query_logs read-only with bounded time window. Do not log owner tokens or payloads.
4. Compare current RPC on a test instance with direct insert baseline (isolated benchmark only, never route real histories to unfenced writes), optimized fenced RPC, and transport-only mocked writer. Profile current per-row fence trigger and workflow_runs_validate_contract trigger. Compare same rows, including duplicate retries, representative large snapshots and concurrent backtests. EXPLAIN (ANALYZE, BUFFERS, WAL) for mutating paths only in disposable test DB/controlled transaction; note rollback does not undo WAL/sequence side effects.
5. Separate producer CPU, true admission blocking, write service and final drain; distinguish client timing, server statement timing, commit/transport gap. Baseline actual row distribution, batch fill/flush reason and memory. Polls: ON 126 queries/10.178 s cumulative, OFF 41/5.458 s, asynchronous and include initialization. Measure actual contention, don't add poll duration to wall time. Preserve lease renewal and cancellation correctness.

Read-only inspection examples (no mutation):
```sql
SELECT queryid, dbid, userid, toplevel, calls, total_exec_time,
       mean_exec_time, max_exec_time, rows, shared_blks_hit,
       shared_blks_read, wal_bytes
FROM extensions.pg_stat_statements
WHERE query ILIKE '%write_leased_backtest_history_batch%'
  AND query NOT ILIKE '%pg_stat_statements%';
SELECT stats_reset FROM extensions.pg_stat_statements_info;
SELECT current_setting('pg_stat_statements.track', true);
SELECT tgname, pg_get_triggerdef(oid)
FROM pg_trigger WHERE tgrelid='public.workflow_runs'::regclass AND NOT tgisinternal;
SELECT indexname,indexdef FROM pg_indexes
WHERE schemaname='public' AND tablename='workflow_runs';
SELECT pg_size_pretty(pg_total_relation_size('public.workflow_runs'));
SELECT pubname FROM pg_publication_tables
WHERE schemaname='public' AND tablename='workflow_runs';
```
Use installed extension schema; inspect versions and privileges first. Reference [Supabase inspect](https://supabase.com/docs/guides/observability/inspect).

## 3. Phase 1 — optimize database fence without weakening it (P1)

Current leased path: SDK RPC write_leased_backtest_history_batch sets transaction-local owner token -> write_backtest_history_batch validates size/row shape, computes UUIDv5 using extension schema lookup, locks owner/workflow/parent, checks lease, inserts ON CONFLICT DO NOTHING, checks conflicts. BEFORE INSERT guard_backtest_history_insert calls lock_backtest_history_parent again for each child. Additional validate_workflow_run_contract trigger runs for every row. For 15018 children, potential ~15018 redundant helper invocations plus 144 batch-level locks. The repeated calls are confirmed source behavior, their exact cost is unmeasured.

### Preferred candidate: batch-level fencing for actual inserted rows

- Preserve initial RPC ownership checks and lock order (user -> workflow -> parent, lease coordination). Parse/validate batch once or as few times as justified; whitelist columns, derive parent/user/workflow scope, validate sequence, deterministic UUID, timestamps/status/result and semantic conflict identity. Avoid repeated dynamic extension schema discovery if stable schema-qualified UUID call can be generated safely during migration; handle existing installation schema and fresh setup. Do not remove row validations on assumption input is trusted.
- Evaluate replacing only the expensive child BEFORE INSERT fence with an AFTER INSERT FOR EACH STATEMENT transition-table trigger (REFERENCING NEW TABLE AS inserted_rows), grouping actual newly inserted child rows by parent/workflow/owner and invoking lock_backtest_history_parent once per distinct tuple. PostgreSQL statement rollback prevents inserted rows becoming visible if fence fails. RPC still prelocks parent before insertion; legacy direct insertion may acquire FK/index locks before the AFTER trigger, so thoroughly analyze lock order/deadlock/recovery interactions. A direct duplicate-only ON CONFLICT DO NOTHING statement may insert zero rows and therefore skip statement fence; cannot resurrect rows, but must not be reported as a valid leased acknowledgment via RPC (RPC prechecks parent and verifies conflicts). Check ON CONFLICT DO UPDATE, multi-parent batches, cascades, clear/delete, existing trigger semantics and INSERT privileges. Do not deploy statement-level replacement unless all invariants and concurrent behavior verified; keep old guard if risks/cost outweigh benefit. Consider restricting child writes to narrowly authorized RPC after mixed-version rollout instead, with defense-in-depth for direct service-role writes. Do not introduce a client-controlled GUC/flag bypass; existing owner GUC is not proof of holding parent lock.
- Preserve terminal guard and direct-backtest owner guard, lease expiry/renewal/recovery, idempotent finalization and cleared parent result protection. Test lease expiring within a long batch; define behavior under lock consistently and preserve stale-owner fencing. Check no late writes after terminal or clear, including lost responses and previously timed-out requests. Maintain service-role-only grants, restricted search_path, ownership validation, schema qualification and RLS. No SECURITY DEFINER workaround without security design/review.
- Alternative optimization if trigger replacement not safe: keep row trigger but simplify repeated work only with proven database-enforced trust/locking (never disable trigger in production, never rely solely on caller-set token to bypass eligibility); profile contract trigger separately and remove only proven redundant work without changing live/manual contracts.
- Test PostgreSQL actual timing and contention under current and candidate path with 200-row and larger batches. Report helper invocations, CPU/buffer/WAL, p50/p95, lock waits and deadlocks. Revert independent changes if no meaningful improvement. New additive migration, update setup schema/contract and types where needed; fresh install and mixed-version rollout tests. Do not edit already-applied migrations.

## 4. Phase 2 — batch sizing and round-trip amortization (P1)

Current normal cap 200 rows/1 MiB, 500 ms partial age; row ceiling 8 MiB; actual 144 requests, 104 rows/batch, 62 age flushes. Average 8.17 KiB rows. Theoretical fully packed minimum ~120 batches at 1 MiB, ~60 at 2 MiB, ~30 at 4 MiB. Real counts will be higher due to row boundaries/timers; latency is not constant with payload. Optimize both DB per-row work and per-request overhead.

| Experiment | Row limit | Normal payload | Age | Consumers/session |
|---|---:|---:|---:|---:|
| Baseline | 200 | 1 MiB | 500ms | 1 |
| A | 500 | 2 MiB | 500ms | 1 |
| B | 1000 | 4 MiB | 500ms | 1 |
| C | 1000 | 4 MiB | 1000ms | 1 |
| D | 1000 | 4 MiB | 2000ms | 1 |

- Run A/B first, then timer tuning if age flushes still materially underfill batches. Consider high-water or writer-idle policy with maximum visibility delay; avoid leaving a partial batch indefinitely while producer waits for capacity. Record flush reasons, row/byte fill, latency, time-to-first-history/visibility, final drain and throughput.
- Coordinate SDK writer limits and SQL RPC row/byte checks (currently row_count <=200, SQL JSONB text limit 2 MiB for multirow/16 MiB singleton). Client JSON bytes and JSONB text size differ; measure expanded worst-case JSONB and full RPC envelope. Validate gateway request size, DB statement timeout, lease duration and oversized-single-row behavior. Configure server-enforced maximum and client validated settings; no arbitrary caller-controlled unlimited size. Deploy SQL upper-bound support before enabling larger client batches. Keep rollback to 200/1 MiB; test legacy calls.
- Larger batches must not monopolize process permits or break capacity admission (16/64 MiB), lease renewal, cancellation or live workload. Keep one ordered writer/session and two global permits initially. Only test two writers/session if single-writer throughput remains limiting AND database locking permits useful parallel execution. Current parent FOR UPDATE serializes same-parent writes, so extra writer can add contention. Any compatible lock change must still conflict with terminal/recovery/clear and enforce owner lease; test out-of-order acknowledgment/error/drain if concurrency added.
- Target reducing requests and measured wall time, not hitting max batch size at any cost. Keep actual per-attempt 15 s timeout / 3 attempts initially; adjust only from latency evidence and bounded shutdown/lease policy. Do not trade correctness for speed.

## 5. Phase 3 — actual-size bounded admission and memory (P2)

Current HistoryCapacity.reserve requests 8 MiB before buildRow, then releases unused weight; charge rounds to 8 KiB. Largest observed row 13.02 KiB, ~629x smaller than reservation. Peak charged 16 MiB but buffered payload 5.48 MiB and in-flight ~1 MiB (peaks may occur at different times). This supports measuring improved effective utilization; cannot eliminate 86.66 s sink service by expanding buffer.

- Preferred experiment: build immutable row and measure once, acquire actual rounded weight with a bounded pending-capture/build budget (max one pending row per producer, process-wide cap on pending build bytes/active producers). Keep explicit max supported row, no truncation. If row exceeds max, record diagnostic and fail history explicitly. Account for observation-time snapshots, row object, temporary encoded string and SDK buffer separately; encoded budgets are not a strict heap bound.
- Alternative incremental reservation with guaranteed expansion without deadlock. Avoid holding session allocation while waiting for global allocation in ways that starve others; fair cancellable admission, weighted queue, release reservations on all error/cancel paths. Avoid unbounded tasks/promise arrays. Preserve FIFO and pendingAdmissions drain. Keep oversized batches exclusive if needed based on measured memory and global permit policy.
- Maintain initial 16 MiB/session and 64 MiB/process budgets; make combined pending/partial/queued/in-flight/reserved charged and actual bytes visible, true blocked vs immediate admission, per-run versus process-lifetime peaks (already correctly labeled), GC/event-loop/RSS. Test 8 KiB rounding, tiny/large rows, no admission after close, fairness, capacity exhaustion, cancellation and global saturation. Increase budget only if RSS/heap under concurrent workloads permits and wall time benefit shown.
- Compare baseline vs new admission with same optimized writer/batch settings, not just producer speed. Include final drain, measure actual blocked time and batch utilization. Queue change should not introduce memory pressure for workloads with unusually large node results.

## 6. Phase 4 — payload and transport optimization (conditional P2/P3)

Snapshot totals 88962591 B (~84.84 MiB); GetCDNSData 18781529 B, GetSNPSData 18749226 B, RollingWindow 15717175 B = ~59.9% of node snapshot bytes. UpdatePortfolio 4955191 B, no longer dominant. Full row payload ~119.76 MiB. These are cumulative observed serialization counts, not disk size; actual persisted results/duplicate values need inspection.

- Measure repeated exact candle/window data across aligned symbols and timestamps using sanitized fixtures. Consider lossless run-scoped content-addressed deduplication or versioned chunked payload representation only if profiling shows material benefit after batching/fencing improvements. Preserve complete node outputs, variable inputs, order/timing, original selection, authorization, deterministic retry and terminal/clear semantics. No omission of redundant-looking candles without reconstruction contract. Measure compression ratio, CPU, DB/TOAST/WAL, network and read latency; account for reference integrity, collision handling, cleanup, retention, versioning and bounded decompression. Requires separate approved schema/UI/storage plan; no automatic conversion of existing history.
- If client/server gap remains high, profile HTTP connection reuse, gateway/pool wait, backend-to-Supabase region and actual SDK encoding/bytes. First prefer correct existing SDK RPC with larger batches. Evaluate colocating backend and DB only if measured network path warrants; no paid resource changes without approval.
- Optional pre-encoded JSON request path or direct pooled PostgreSQL RPC only if measured transport overhead justifies complexity. Preserve authentication, service-role security, ownership fence, transaction semantics, TLS, pool limits/timeouts, retries and typed payloads. Benchmark SDK versus candidate using same rows and SQL. Do not send compressed request bodies unless gateway explicitly supports them. Direct DB connections/COPY are separate design choices; never bypass fenced transaction or expose credentials.
- Realtime: live catalog has no workflow_runs publication, so not a confirmed contributor here. Confirm before changes. Cancellation/lease polling: measure contention and avoid adding per-bar DB work; keep durable ownership. Do not remove heartbeat or cancellation for throughput.
- Indexes/TOAST: evaluate actual index usage and write cost, duplicates, history queries/clear performance. No blind index drops, vacuum/full table rebuild, unsafe durability changes, or global RLS rewrite. Test any proposed index change independently.

## 7. Correctness and acceptance gates

Use new tests plus prior plans' tests, actual Supabase/Postgres integration in isolated environment. No validation gate may be waived merely because benchmark return matches.

- Capture: compare public JSON semantically with current path, immutable snapshots, repeated node IDs, Unicode/depth/invalid values. All 15018 expected logical rows including warm-up/no-order events, no missing/duplicate sequences or altered timestamps/node outputs; normalize parent IDs/timing across runs.
- Database: wrong user/workflow, malformed input/UUID, mismatched conflicts, duplicate retries, lost response, lease expiry/stale token, simultaneous recovery/terminalization/clear, direct legacy insert/upsert including multi-parent and duplicate-only batches, privileges, transactional rollback, no late write or result resurrection. Check actual persisted rows, not only acknowledgments. New batch limits and deployment compatibility tests.
- Writer: slow DB, queue full, exact boundaries, timer flush, large row, mixed sizes, pending admission, retries/exhaustion, cancellation while waiting, shutdown deadline, final drain, multiple sessions/replicas, no unhandled promises, resource leaks or deadlocks. Preserve explicit rejected/unconfirmed/unsent counts. No false success.
- Lifecycle: validate existing ownership lease, renewal, recovery, atomic finalization/activation release and non-history workflows; no regression to live/manual/order/fill persistence or clear/delete/UI history behavior.
- Financial parity: deterministic OFF vs ON across compiled and dynamic (Switch/joins/Loop), exact orders/fills/trades, position/cash/equity curves, metrics, fees/slippage, timestamps. Current 148.21% match is only partial evidence.
- Performance: 7488-timestamp fixture and 100k symbol events, both engines, repeated trials (median/p95), concurrent sessions and live traffic, with initialization separately and final drain included. Compare current 88.805 s, original 54.35 s only if comparable. Initial recovery target <=54.35 s on controlled equivalent 7488-bar benchmark, stretch <=40 s; original goal >=25% median ON-time reduction against reproduced pre-optimization baseline on representative 100k-event workload. These are provisional targets, not promises. Investigate >5% OFF regression. Report DB service/transport deltas, requests, actual bytes, row counts, latency, memory/RSS, queue waits, throughput and final drain. Correctness gates mandatory even if target missed.

## 8. Delivery order and rollback

1. Phase 0: baseline + controlled DB/gateway profiling and targeted tests.
2. Phase 1: safe batch-level fencing optimization only after tests prove same guarantees, benchmark independently; retain current fenced fallback.
3. Phase 2: coordinated client/SQL batch and age tuning (separate experiment/commit), select measured winner.
4. Phase 3: bounded actual-size admission; validate concurrent memory and full-drain speed.
5. Phase 4: only if evidence warrants, separately scope lossless payload/transport changes.
6. Run full regression, parity, migration/fresh install, rollout and performance gates before declaring production readiness. Apply additive migrations first, retain legacy safeguards during rollout; revert tuning by bounded configuration and revert DB function/trigger only to previous safe fenced version. Never roll back to unfenced writes or allow old owner to bypass lease. No production migration/deletion in this planning task.

Primary recommendation: address both server-side repeated work and request-path amortization, not more JavaScript serialization or memory alone. Keep reliability features. Report measured evidence and blockers rather than optimistic speedup.

## 9. Implementation and rollout

- Apply migration `20261208090000_backtest_history_batch_limits.sql` before enabling batch profiles A–D. Set `BACKTEST_HISTORY_BATCH_PROFILE` in the backend environment to `a`, `b`, `c`, or `d` for the corresponding experiment in section 4. An unset or unrecognized value selects `baseline` (200 rows, 1 MiB, 500 ms). Client byte limits apply to the JSON row array. A row that reaches 1 MiB on its own stays in a singleton request under every profile and uses the 16 MiB expanded JSONB allowance. Multirow requests use the 8 MiB expanded JSONB limit.
- Set `BACKTEST_HISTORY_ADMISSION=actual` to compare measured session admission against the default `reserved` mode. A session can build one pending row at a time in actual mode. The build reserves up to 8 MiB of the existing 64 MiB process budget before encoding. Measured rows acquire space in the 16 MiB session queue after encoding. The process budget covers the pending row and admitted rows together. The session queue budget covers admitted rows. V8 objects and temporary encoding buffers affect heap usage separately.
- History metrics now record the selected profile, flush reasons, full RPC request bytes including retries, largest request and batch, pending and combined writer payload peaks, and elapsed time from the first buffered row to the first acknowledged batch. Acknowledgment timing measures the writer response.
- The RPC skips the conflict identity scan when every input row was inserted. Any skipped insert still runs the complete conflict check. The existing row-level write fence stays in place. Replacing it with a statement-level trigger remains subject to concurrent lock and rollback validation.
- Roll back the experiments by restoring `baseline` and `reserved` and restarting the backend. Payload, transport, and storage changes remain conditional on profiling. No measured speedup or production payload ceiling is established by this implementation.
