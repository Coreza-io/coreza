# Backtest history — single-serialization snapshot pipeline

**Target:** dev. **Status:** implementation plan, not implemented. **Reviewed baseline:** `85478701676e3d3353aefaf43b896176d7b054a1` (merged PR #1034). This expands P2 in [backtest-next-performance-optimization.md](backtest-next-performance-optimization.md) for the journal-only architecture. It does not supersede the [journal-only cutover gates](backtest-history-journal-only-cutover.md) or native W5 requirements.

**PR #1035 follow-up:** [Completion and hardening plan](backtest-single-serialization-pr1035-completion.md) specifies remediation and acceptance for the reviewed implementation. Read both plans; the original S0–S4 invariants still apply.

## 1. Objective and measured baseline

Freeze each observed node output at invocation time, retain its validated public JSON representation, and assemble the existing journal row without reconstructing and serializing every nested payload again. Apply the same generic mechanism to compiled and dynamic backtests and both local journal backends. No change to trading logic, data fetch, report persistence, history scope, UI contract or archive format.

Reference run supplied on 2026-12-10: report `2aa14d99-f290-44a2-9f47-331280b973a1`, parent execution `1e751ac4-622c-4e4a-82fe-43953e1acee1`, compiled, Windows sqlite_wal, journal/local_seal, success. Fresh native setup succeeded; separate read-only Supabase inspection confirmed capture complete, 15,018/15,018 remote events, 121/121 segments and local_removed=true, no missing/error/quota-blocked flags. Full object readback and W5 fault coverage remain outstanding.

| Measurement | Latest baseline |
|---|---:|
| Initialization | 37,899 ms |
| Execution after initialization | 13,433.8 ms |
| Combined benchmark | 51,332.8 ms |
| History total | 6,919.2 ms |
| Observe | 2,442.3867 ms |
| Result construction | 388.3183 ms |
| Row encoding | 1,124.8983 ms |
| Observe + result build + row encode | 3,955.6033 ms |
| Record (inclusive) | 4,398.8141 ms |
| Producer wait | 2,621.6396 ms |
| Journal append (inclusive) | 1,814.0226 ms |
| Journal sync | 1,588.7144 ms |
| Strategy timestamps / warmup timestamps | 7,488 / 21 |
| Source and locally durable events | 15,018 / 15,018 |
| Observed node invocations | 190,540 |
| Observed node bytes | 88,962,591 |
| Encoded row bytes (excluding separators) | 125,596,529 |
| Raw journal bytes (including framing) | 125,669,218 |
| Acknowledged batches | 121/121 |
| Trades / equity rows | 1,838 / 1,253 |
| Peak sampled RSS | 435,118,080 B (~415 MiB) |

Counters overlap: record includes build/encode/wait, append includes sync, and worker time is not additive to producer wall time. Previous single-run after-init benchmark 10.402 s versus latest 13.434 s is not proof of regression caused by the cutover. No dataset digest in the latest supplied log; do not claim identical financial outputs from counts alone. Top three observed payloads GetCDNSData (18,781,529 B), GetSNPSData (18,749,226 B), RollingWindow (15,717,175 B) account for 53,247,930 B (~59.85%). Optimize generic serialization, not those nodes individually.

## 2. Reviewed implementation and constraints

Paths below are relative to coreza-backend/src unless noted.

- `backtest/session/BacktestBarHistory.ts:163–205`: BacktestBarCapture.observe invokes stringifyNodeResult, JSON.parse, stores last result per node, records each execution-order occurrence, aggregates timing and metrics. result() shallow-copies the map, rechecks readNodeResult and toPublicNodeResult on each parsed envelope, constructs outcomes.
- Same file :239–294: record builds BarRow within sink admission callback, deterministic historyBarId, exact scope/owner/bar sequence/timestamps, result and error_message; encodes via sink, retries RangeError via serializeWorkflowRunResult, records metrics and failures. close verifies independently counted source events.
- `contracts/nodeResult.ts`: stringifyNodeResult uses public projection and a JSON replacer validating original values (including toJSON behavior). readNodeResult checks status/data/allowed keys; toPublicNodeResult strips control, filters details. Invalid envelope and unsupported payload diagnostics are different. Initial stringify alone does not establish equivalence to the later parsed-envelope checks.
- `utils/workflowRunResultContract.ts`: stringifyWorkflowRunResult already assembles encoded fragments for live history; use as a pattern only. Its synchronous identity cache does not freeze mutable results across invocations. Do not change live serialization in this PR.
- `backtest/session/history/HistorySink.ts`: encodeRow and enqueue callback currently return object plus optional frame; both local sinks call checkRow on producer object. MAX_HISTORY_ROW_BYTES=8 MiB.
- `backtest/session/history/JournalFormat.ts:38–53,132–174`: checkRow verifies shape, status, binding and deterministic sequence ID. encodeJournalRow stringifies legacy p_rows wrapper then slices it; preserves byte limit and newline frame. readSegment decodes UTF-8 JSON, checks row, counts events and verifies footer/hash. Existing archive readers depend on the decoded format.
- `backtest/session/history/SqliteHistorySpool.ts:283–305` and `DurableHistoryJournal.ts:517–534`: encodeJournalRow, bounded admission callback, sequence check, frame accepted; Linux uses row status. SQLite store append(:293+) forms segment/footer and writes batches; leave transaction, lock, capacity, durability, sealing and reclamation intact.
- `backtest/session/BacktestSession.ts:695–722,737–776`: compiled runBar and dynamic executeFromEntries use same capture observer on FULL. OFF uses neither capture nor encoded-row builder. Failure/cancellation observer cleanup and history completion remain unchanged.

Current: public node serialization -> parse into independent object -> envelope revalidation -> entire row serialization -> UTF-8 buffer -> local journal.
Target: public node serialization + equivalent envelope normalization -> immutable trusted fragment -> assemble row metadata and node fragment object -> UTF-8 buffer -> existing local journal.

## 3. S0 — isolate costs and lock reference semantics

Before replacing implementation, add focused fixture tests and stage timings. Separate stringify+public validation, JSON.parse, node metrics/byte accounting, result envelope projection, row assembly/UTF-8 conversion, producer admission wait, worker commit and GC/allocations where observable. Use aggregate counters or bounded sampling; avoid per-node logs, secret/payload logs and excessive performance.now calls in normal execution. Compare instrumented vs uninstrumented overhead; record counters as nested or exclusive. Capture existing reference encoder outputs privately from a fixed deterministic fixture (freeze timing, UUID/run binding, status, source data). Keep a test-only reference implementation before deleting production parse path. Do not retain a second production writer.

Run >=5 paired baseline trials with same commit/config/data digest, Node/OS/CPU/storage, no debugger, same log/benchmark flags and comparable spool occupancy/background archival. Run >=5 optimized trials alternating or randomizing order where feasible. Separate initialization from after-init time; same compiled workload plus dynamic and OFF controls. Use same input data, not counts as proof; prior raw row byte totals may differ due to timestamps/timings. Record median, range and p95 with small-sample caveat. Enable BACKTEST_BENCHMARK_DATASET_DIGEST=true only for controlled validation. Use isolated test project/spool for destructive fault tests.

## 4. S1 — immutable encoded node capture

Proposed internal type: a module-private opaque/brand-backed EncodedNodeSnapshot containing a trusted JSON string and measured UTF-8 byte length. Construct only inside the canonical public serializer or a reviewed helper; not an externally supplied raw JSON field. Strings are immutable; never retain an executor-owned result, object reference or shared mutable array. Store last encoded result per node in null-prototype map (preserve existing enumeration semantics including integer-like keys), while pushing every executionOrder entry and accumulating timing/metrics for every invocation. Preserve status/outcome for skipped/failed/cancelled nodes as currently represented, including repeated node IDs. No cross-node/event identity cache.

Important: the current observer metrics measure the initial stringify result, but result() then revalidates the parsed envelope. An invalid status, unexpected key, missing data, error type, omitted undefined, filtered details, Date transformation or JSON shape change can change the final output. Preserve both observed byte metric semantics and final canonical output. Do not replace stringifyNodeResult(result) with stringifyNodeResult(readNodeResult(result)) blindly: it changes diagnostic precedence and behavior for unusual outputs. Design a proven fast path for canonical envelopes; for uncertain shapes, preserve current stringify -> parse -> readNodeResult -> public projection -> encode path for that node only. Keep initial serialization's unsupported-output diagnostic precedence; preserve exact public projection after JSON semantics. Do not evaluate arbitrary getters/toJSON twice merely to check eligibility; if safe equivalence cannot be proved, keep reference behavior. No widening of public result contract or weakening of value-policy validation. Review `__proto__`, constructor, prototype, numeric IDs, malicious-looking strings, escape sequences, surrogate pairs, undefined object fields/array entries, -0, nonfinite numbers, BigInt, cyclic/shared references, deep payloads, Date, Buffer/class instances, custom toJSON and accessors. Ensure public control and error cause remain excluded. Avoid leaking sensitive raw values via error strings.

Keep capture.result-compatible object materialization only when needed for exceptional diagnostics/test reference, not normal bar encode. If any caller outside BacktestBarHistory needs it, verify call sites before removal. Keep metrics.observeNode semantics (count, size, largest snapshot, bounded cardinality); reuse exact byte count if already computed, do not confuse UTF-16 length with UTF-8 bytes.

## 5. S2 — shared trusted journal envelope encoder

Add an internal encoded-row builder (proposed `backtest/session/history/EncodedHistoryRow.ts` or focused functions in JournalFormat). Serialize all metadata/keys using JSON.stringify; embed only trusted fragments generated by S1, not arbitrary strings/user input. Preserve decoded BarRow shape and values: id, workflow_id, initiated_by, scope_snapshot, started/completed times, status, result success/resultFinalized, nodeResults, executionOrder, nodeOutcomes, timing, sanitized workflow error and error_message. Preserve property omission semantics for undefined, null, node result metadata and ordering if existing consumers rely on it. No schema/SQL, archive version or reader change.

Prefer constructing a typed row envelope with nodeResults represented as trusted fragments, then composing JSON once; use an explicit helper that cannot accidentally double-quote the fragments or inject extra keys. Decide the object/frame boundary before changing sink interfaces: both producers currently call checkRow on a materialized object. Retain checkRow or split into common metadata/envelope validation and trusted node-map validation with equivalent checks. Do not pass a fabricated placeholder result to checkRow as if it validated the actual frame. Bind validated metadata and encoded bytes in one immutable produced-row value; sinks must consume the exact frame generated from that metadata. Verify run/user/workflow, sequence ID, status and expected source count before append; retain full readSegment validation for recovery and archive. If needed initially validate one full decoded row, measure its cost; do not claim elimination of all parse work until actually removed. Avoid Buffer.toString + JSON.parse + reserialize of every row as the default. Frame is a bounded UTF-8 Buffer with a single LF, no embedded raw LF from string values. Enforce existing 8 MiB limit with exact boundary semantics (existing json byte length +2); reject oversized rows, do not truncate. Bound intermediate allocation, batch memory and oversize handling; don't create unbounded concatenations for pathological outputs.

Depth semantics: current encoder intentionally uses p_rows wrapper nesting and catches RangeError then serializeWorkflowRunResult (may replace overdeep outputs with OUTPUT_NOT_SERIALIZABLE). Fragment splicing bypasses that native nesting constraint. Establish fixture behavior on supported Node versions, preserve existing diagnostic/failure behavior for deep/uncertain payloads with a bounded compatibility path; do not silently accept rows previously rejected or replace ordinary failures with success. Keep exceptional fallback lossless where possible and fail the run if exact safe encoding cannot be guaranteed. Do not catch unrelated errors as a successful row. Tests must exercise fallback itself, malformed fragments rejected at the internal boundary, and row-limit edges with multibyte strings.

## 6. S3 — integrate both journal sinks without changing durability

Refactor HistorySink encodeRow/enqueue contract only as necessary after S2. Keep one common frame encoder for SQLite and Linux; no backend-specific serializer. Ensure one row built per admitted sequence within existing bounded callback; preserve exact count checks, pending row/close constraints, abort handling, producer failure propagation and source event accounting. Linux success flag must derive from same metadata encoded in frame. SQLite worker transfer, 256 rows/1 MiB/250 ms batching, WAL synchronous FULL, transaction/ack/space checks; Linux filesystem sync, segment rotation, recovery and hash; all unchanged. Keep seal and parent completion exact. Do not reduce flush/sync frequency, skip hash verification, or alter remote publication/retention/quota/cleanup to achieve benchmark gain.

Use a short-lived internal development comparison path or test harness if necessary, not a new user-facing history sink or compatibility mode. No added environment switch by default; if a rollout flag is necessary, it controls only equivalent serialization and must be fixed for a run, documented and retired after acceptance. No fallback to database/direct archive or FULL->OFF. Do not remove shared read/cleanup compatibility as part of P2.

## 7. S4 — correctness, performance and fault acceptance

Required implementation tests:
- Compare decoded row against reference encoder with deterministic clocks and binding, for every field; byte-identical where deterministic property order/format allows. Compare unsupported/invalid diagnostics, RangeError fallback and oversize rejection; distinguish observed bytes from stored bytes. Freeze fixtures at invocation time, mutate same object/nested arrays between calls and after observation, repeated IDs and loops; verify last-result semantics and every order/timing count.
- Canonical and edge values in S1/S2, unusual node IDs including __proto__, quotes, control characters, Unicode, status/error/outcome shape, Date, undefined, NaN/Infinity, cyclic/deep, unsupported instances; no injection, prototype pollution or private controls/cause in persisted output. Preserve existing semantics even if counterintuitive; report any pre-existing flaws separately instead of silently changing behavior.
- Both engines with FULL/OFF; successful/error/cancelled/empty and warmup/strategy cases; verify exact independent source count, deterministic sequence/IDs, no skipped events; dynamic loop/switch repeated results. Keep financial results identical for same dataset: actual trade order/fills/quantity/fees/cash/positions/equity/performance, not just rounded metrics or counts.
- Both actual Windows SQLite and supported Linux persistent filesystem, same frame decoder; existing segment footer/hash/pack validation, corrupt-frame rejection, batch byte/row caps, backpressure, failure after enqueue/before commit/after commit/before seal, restart, cancellation, owner lease, remote upload/verify/reclaim, quota and low disk. Use disposable isolated spool and test account; no production data deletion. Read back all retained reference events through existing readers and compare exact decoded public payloads; do not treat archive metadata counts as full readback.
- OFF no extra history work; no change to live/manual serialization; TypeScript build and existing config/codec/pack/history tests; run native W5 as required for release, not assumed complete from successful setup.

Performance acceptance (proposed thresholds, not guarantees): median observe+resultBuild+rowEncoding improvement >=25% against matched baseline; stretch 35%. At current 3.956 s, illustrative savings 0.99–1.38 s, after-init ~12.44–12.05 s if other costs unchanged. Target at least ~1 s lower median after-init on reference, explain variability; if snapshot metrics improve but overall time does not, investigate allocations/GC and waits before approval. No unexplained >5% OFF median regression or >10% sampled RSS increase; compare actual peak memory with equivalent sampling, sustained capture and multiple concurrent runs within existing limits. No regression in complete history coverage, financial outputs, archive/recovery or error handling. If alternative design yields same performance with lower risk, document and choose it.

## 8. Deliverables and rollout

1. S0 profile and fixture/reference suite, baseline summary.
2. S1–S2 canonical fragment representation, shared encoder, exact semantic equivalence tests.
3. S3 integration into both sinks, remove redundant production object reconstruction only after equivalence demonstrated.
4. S4 controlled benchmark report, native recovery and remote readback results; follow existing cutover gates before production approval.

Expected files: BacktestBarHistory.ts, contracts/nodeResult.ts (only if needed for a shared safe helper), HistorySink.ts, JournalFormat.ts and both sink implementations, focused tests under existing project test conventions. Keep changes scoped to backtest capture; avoid rewriting node executors, live serialization, setup or report persistence. Existing public API and V2 storage stay unchanged. No new dependencies, SQL migration, data format migration or data deletion authorized by this plan. No W5/production approval implied.
