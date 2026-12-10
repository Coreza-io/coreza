# PR #1035 — single-serialization completion and hardening

**Status:** proposed follow-up, not implemented. **Target:** update the existing PR #1035 branch `perf/backtest-single-serialization` against dev; this document is committed to dev. **Reviewed PR head:** `746a872b5a153b5295f329c3f97882a4853ca5a5`. **Reference implementation:** `85478701676e3d3353aefaf43b896176d7b054a1` (before the optimization). See [original S0–S4 plan](backtest-single-serialization-history.md). The existing W5/cutover gates remain in force.

## 1. Review findings and scope

The draft implements the essential S1–S3 pipeline: frozen per-invocation JSON snapshots, shared row assembly and a one-shot bound frame consumed by both journal backends. No confirmed critical normal-path defect was identified in the static review. It is not yet a verified performance improvement. No CI runs or test results were available at the reviewed head; PR description reports only git diff --check.

| Finding | Priority | Required action |
|---|---|---|
| No deterministic reference parity suite | High, merge validation gate | F1: prove old/new semantics and frame admission |
| Added per-property observer work may offset parse savings | Medium | F2: measure and optimize only if evidence warrants |
| One exceptional snapshot materializes a whole row | Medium | F2/F3: quantify exceptional paths, retain depth safety |
| Row assembly depends on serialized property-order marker | Low, defensive hardening | F3: replace positional search with explicit structural assembly |
| No controlled benchmark, build or native validation | High, release gate | F4: execute acceptance matrix and publish evidence |

Keep the existing generic approach, immutable strings, private WeakSet snapshot authenticity, WeakMap frame identity and one-shot binding checks. Do not introduce another history writer, optional persistence modes, node-specific shortcuts or a new archive format. No runtime or database changes are made by this plan. Implementation should be scoped to the existing PR; rebase/merge the latest dev without rewriting unrelated commits. Do not treat a successful normal backtest on the pre-PR commit as evidence for PR #1035.

## 2. F1 — reference equivalence and safety tests (first)

Add a focused script, proposed `coreza-backend/scripts/test-backtest-history-serialization.ts`, using node:test and the existing tsx convention (or equivalent established backend test location). Build a test-only reference from the pre-PR source, independently of the optimized frame builder: stringifyNodeResult -> JSON.parse per observation -> readNodeResult/toPublicNodeResult -> construct complete row -> JSON.stringify({p_rows:[row]}) and slice -> LF and byte bound; on RangeError, preserve original serializeWorkflowRunResult fallback and retry. Preserve original observed byte accounting, not final normalized bytes. Do not implement the oracle by calling the new production encoder on both sides. Freeze fixture clocks/elapsed timings, binding and sequence, avoid stateful getters being called twice on the same fixture instance when comparing separate paths.

Tests must exercise the real captureJournalNode and encodeCapturedJournalRow path, including BacktestBarCapture/BacktestBarHistory integration with a bounded in-memory test sink, not merely encodeJournalRow(makeRow()). Decode actual frames, compare every public field and bytes where deterministic, and compare exact failure/diagnostic outcomes. For security issues found in the pre-existing reference, document separately rather than silently widening the public contract.

Minimum matrix:
- Ordinary success, error, skipped, cancelled, not-executed, warmup suppression, control removal and filtered details; invalid statuses, missing/undefined data, extra fields, invalid error types and unsupported-output vs invalid-envelope diagnostic precedence. Workflow error cause excluded.
- Dates, undefined properties/array slots, sparse arrays, null, -0, nonfinite values, BigInt, symbols/functions, shared and cyclic references, class/Buffer instances, custom toJSON and getters (including changing return values), raw JSON when supported by Node; Unicode/emoji/lone surrogates, escaped quotes/newlines/backslashes. Cover getters and traversal side effects with separate identical fixture factories. Preserve observed stringify metric semantics even when envelope normalization or serialization failure changes stored JSON.
- Reused and mutated result/data/arrays immediately after observe and between repeated node IDs; ensure previous immutable snapshot survives, last-result-per-node map and every executionOrder entry/timing count remain correct. Numeric IDs, __proto__, constructor, quoted/unicode IDs, null-prototype maps; no injected properties or fragments.
- Payload depths 63/64/65 and deeply nested cases near native serializer limits on supported Node versions. Test a deep snapshot that forces materialized row and actual RangeError fallback, including successful diagnostics and rejection. Vary nested error metadata too; do not use a fixed depth cutoff as proof of native stack-limit parity. No silent acceptance of previously failed rows.
- Exact byte cap: 8 MiB envelope including original +2 accounting, boundary below/equal/above with multibyte data and escaped keys; single LF frame, no truncation. Reject malformed frame, invalid node snapshot (forged object or raw string), wrong run/workflow/user/sequence, forged token, double take, and status mismatch. Confirm tokens can be consumed only by the correct binding and sequence; no failure can be acknowledged as success.
- Verify replay path readSealedReplayFrames preserves exact validated bytes and rejects corrupt seal/hash, malformed row and incorrect binding; ensure no replay of unvalidated bytes. Confirm existing readSegment and archive readers accept decoded optimized frames.

Exit F1: all targeted tests pass on the actual supported Node versions used for deployment (include user's Node 22), no known semantic difference in normal and exceptional cases, or documented reviewed correction for any discovered pre-existing bug. Run backend typecheck/build with repo dependencies; inspect all HistorySink/EncodedHistoryRow/capture.result callers. Keep test-only reference, no new runtime legacy writer.

## 3. F2 — instrument and profile without adding hot-path overhead

Relevant source: `JournalNodeSnapshot.ts:17–50` tracks envelope and parent stack in replacer; `JournalFormat.ts:245–310` selects materialized fallback and splices shell; `BacktestBarHistory.ts:170–180,243–270` records aggregate observe/build/encode timers.

Introduce bounded per-run aggregate metrics, proposed names:
| Counter | Meaning |
|---|---|
| nodeStringifyMs | stringifyNodeResult, inclusive of public projection, replacer validation and traversal tracking |
| snapshotNormalizationMs | exceptional parse + public envelope normalization only |
| snapshotBookkeepingMs | snapshot construction, byte accounting, authenticity registration (separate if measured) |
| snapshotFastPathCount | canonical snapshots whose initial serialized JSON is retained |
| snapshotNormalizationCount | snapshots requiring parse and normalization |
| snapshotReferenceRequiredCount | snapshots flagged for deep/raw reference path |
| encodedFastPathRows | rows successfully built using direct fragments |
| referenceEncodingRows | actual full materializations |
| referenceEncodingReasonCounts | fixed reasons: deep/raw, shell/assembly uncertainty, RangeError diagnostic fallback (define mutually exclusive primary reason; retries counted separately) |
| metadataEncodingMs / fragmentAssemblyMs / utf8BufferMs | timed sub-stages of rowEncodingMs |
| referenceEncodingMs | materialized path inclusive time |

No raw node data or credentials in logs. Aggregate counters only, fixed cardinality. Optional detailed timing in benchmark-only instrumentation, not per property or per node logging; no production setting for legacy serialization. Reuse existing timers where possible. Avoid labeling nodeStringifyMs as exclusive of replacer time; if envelope/depth cost needs isolation, use an isolated microbenchmark/CPU profile with and without the callback, not performance.now for each property. Keep original observeMs/resultBuildMs/rowEncodingMs definitions comparable. Keep counts internally consistent (snapshot classes sum to observations, row classes sum to produced rows; failures tracked separately). Report overhead of instrumentation and compare like-for-like. OFF must allocate no capture metrics or fragments.

Profile canonical payloads of representative size from the existing fixture/benchmark and actual SNPS/CDNS workload, plus a complex dynamic workflow. Compare original native stringify+parse and new callback+assembly under same Node/CPU/settings; profile GC and allocations. Track fast-path rates without assuming all 190,540 snapshots qualify. If savings are insufficient, simplify callback bookkeeping or byte-counting only after F1 passes and profiling identifies it. Do not remove depth tracking, weaken envelope/value validation, or cache by mutable object identity. Consider eliminating duplicate scans/allocations in normal path while preserving getter/toJSON and diagnostic precedence. Shared live serializer no-observer path must remain semantically unchanged; regression-test it and avoid broad changes to live history.

## 4. F3 — remove marker dependence and bound exceptional encoding

Current spliceJournalNodes looks for the unique literal marker `,"nodeResults":null,"executionOrder":` in a serialized shell and falls back when absent/ambiguous. This works with the current field order but is fragile under future envelope changes. A unique text match alone does not prove it refers to the intended structural slot; harden the design even though no normal-path failure has been demonstrated.

Replace marker search with a small structural composer:
1. Destructure the typed result envelope and row metadata into known fields; build the nodeResults JSON object only from checked JournalNodeSnapshot entries. JSON.stringify each key; maintain existing key enumeration/order and omission semantics. Serialize non-node fields using the native serializer; never splice arbitrary user-supplied strings as raw JSON. Preserve result and row property order where deterministic and preserve existing wrapper depth behavior for exceptional cases.
2. Assemble result and row from explicit structural boundaries rather than searching inside serialized content. Validate serialized metadata (including actual status, success, resultFinalized, executionOrder, nodeOutcomes, timing and scope), and validate every snapshot token. Ensure the exact metadata validated is the metadata written to the frame, without pretending a null placeholder validates the node map. Do not evaluate getters/toJSON twice. Bind frame bytes, run/workflow/user/sequence and success using the existing private token mechanism. Keep full decode/checkRow during segment recovery and publication. Do not add a full payload JSON.parse to the normal path just for structural assembly.
3. Enforce exact original max row bound incrementally using UTF-8 byte accounting before final Buffer allocation; include all commas/keys/braces/separators and LF. Keep encoded bytes and metric semantics exact. Reject oversized rows, not truncate. Preserve ordinary failure behavior and native JSON depth diagnostic precedence. If structural change cannot prove reference equivalence for unusual inputs, use the bounded materialized path; measure its frequency.
4. Test altered envelope field order and nested content containing the old marker, quoted strings, malicious node IDs and omitted fields. Confirm optimized nodeResults is always the intended top-level result slot; no silent fallback due only to property ordering. Preserve old exceptional behavior where required. Avoid new serializer dependencies, public APIs or database/format changes.

Deep/raw fallback: retain whole-row materialization when required to reproduce native wrapper nesting and legacy RangeError diagnostics. Do not automatically change to per-node materialization or raise the 64-depth threshold based on speculation; that can change previously rejected row outcomes. If fallback frequency is low, retain it. If profiling proves it dominates, design and test a more targeted path separately with exact old/new decoded and error parity; no silent degradation.

F3 exit: no marker search in normal encoder; reference and adversarial tests green; frame ownership/status checks and byte bounds unchanged. If structural composer proves slower or cannot preserve semantics, document evidence and retain reviewed existing safe path until corrected; do not sacrifice correctness for speed.

## 5. F4 — integration, benchmark and release gates

Run existing TypeScript build, serialization tests, config tests, existing backtest warmup/engine tests, codec/pack/replay checks and actual native W5. Use disposable private test directories and test account, not production spool or history. Both compiled and dynamic, FULL and OFF, warmup/strategy, cancellation/error/empty, exact independent expected event count, failed append before/after commit, shutdown/restart, seal, corruption, quota/low disk, owner lease and remote upload/reclaim. Ensure FULL remains fail-closed. Both SQLite Windows and supported Linux persistent filesystem; no changes to batching 256 rows/1 MiB/250 ms, WAL FULL, Linux sync, local seal, archive V2, remote hash/readback and retention. Full remote decoded payload readback is required; metadata counts alone insufficient.

Controlled reference: pre-PR commit and final PR head, >=5 runs each per matched config, same dataset digest (enable benchmark digest for both), dates, symbols, graph, fees/slippage, environment, Node version, debugger disabled, same hardware/storage, same warm/cold policy, comparable spool utilization and background archiver. Alternate runs or explain order effects. Report median, range and p95 (small sample caveat); compare measured snapshot stages, history total, after-init wall, memory, fast-path rate, fallback rate, OFF and initialization separately. Do not sum nested/concurrent counters. Benchmark synthetic exact-frame replay separately from real capture; replay does not exercise observer serialization.

| Criterion | Acceptance |
|---|---|
| Snapshot time median | >=25% faster than controlled baseline; stretch 35% |
| Historical illustrative baseline | 3,955.60 ms -> <=2,966.70 ms for 25%, <=2,571.14 ms for 35% |
| After-init time | Aim ~1 s improvement versus matched baseline; historical 13.434 s -> ~12.44 s illustrative, not guaranteed |
| History counts | Expected/produced/submitted/acknowledged/local/remote all 15,018 in reference; no missing/unconfirmed/failures |
| Observations | 190,540 invocations, 88,962,591 observed bytes for identical deterministic payloads; explain any time-dependent byte variation |
| Financial parity | 7,488 strategy bars, 1,838 trades, 1,253 equity rows plus exact trade/position/cash/equity/metric parity on same dataset |
| Memory | No unexplained >10% sampled RSS regression; compare equivalent sample method and concurrent workloads |
| OFF | No unexplained >5% median regression; zero capture work |
| Storage correctness | Exact decoded reference parity, existing format and full verified readback/reclaim, fault suite passed |

If performance target missed, retain draft, profile first, choose lower-risk measured improvement or defer optimization. Do not merge solely because the architecture looks cleaner. Document actual test commands/results, commit, platform, dataset digest and benchmark table in a sanitized report; no raw sensitive node outputs in git. If native fault tests or release gates cannot be run, clearly state pending status rather than claiming production readiness.

## 6. Implementation order and deliverables

- F1: add independent reference fixture suite and address any parity failures before further changes.
- F2: add focused aggregate diagnostics and obtain controlled measurements; record fast/reference counts and actual callback cost.
- F3: structural encoder hardening, measured optimization only where necessary; rerun F1 after each change.
- F4: integration/build/benchmark evidence and existing cutover gates. Update PR body with actual results; keep draft until merge acceptance verified.

Expected modified files: JournalNodeSnapshot.ts, JournalFormat.ts, BacktestBarHistory.ts, focused serialization test and benchmark scripts, optionally nodeResult.ts only if justified by profiling. Existing sink interfaces remain unless a proven defect requires change. No SQL migrations, runtime config compatibility modes, data deletion, financial engine changes, or new dependencies. Do not create a second PR with overlapping runtime work while #1035 is open without explicit decision.
