# Coreza — L1, L3 and L6 completion plan

**Status:** Proposed implementation plan; documentation only.  
**Date:** 2026-12-29. **Target:** `dev`. **Reviewed baseline:** `6ec9ec7b565ddead15a7bb150af71b61358c775f` (PR #1135 merged).  
**Scope:** Complete the remaining reliability integration, result-capture optimization and indicator checkpoint improvements identified in the dev-only review. No runtime change, deployment, schema change or broker operation is authorized by this document.

## 1. Objective and priorities

Improve safety and performance without creating a second execution engine, financial ledger, history writer or checkpoint subsystem. Preserve existing strategy behavior, backtest/paper/live parity, exact FULL history and provider economics. Complete the safety boundary before attempting to remove waits.

| Workstream | Original phase | Priority | Dependency | Delivery |
|---|---|---|---|---|
| A. Propagate indicator checkpoint uncertainty and fence ordinary execution | L6 / L1 | P0 | Baseline inventory; current L5 gate and journal | PR A |
| B. Protected native broker dispatch and reconciliation | L1 / T4 | P0 | Verified A contract; independent synthetic and provider qualification | PR B1–B3 |
| C. Protected graph admission and normal activation | L1 / F9 | P0 | B, qualified state/checkpoint and lifecycle contracts | PR C1–C2 |
| D. Remove redundant backtest serialization, evaluate shared immutable capture | L3 | P1 performance | A contract and reference parity; independent of B/C implementation | PR D1–D2 |
| E. Checkpoint frequency and Redis latency optimization | L6 | Conditional | A, verified source recovery and applicable B/C gates; measured bottleneck | PR E (only if warranted) |
| F. Cross-cutting qualification and controlled rollout | L8 / L5 / L1 | Mandatory | Relevant completed workstream | Evidence with each PR; separate release gate |

A and B/C design inventory can proceed in parallel, but do not enable native dispatch before the applicable A, B and F safety gates. D may proceed independently after the reference/benchmark baseline; do not delay a safer ordinary checkpoint boundary in order to optimize serialization. E is not a commitment to periodic writes. If the evidence does not justify periodic checkpoints, keep per-event persistence and close the conditional item with a documented decision.

This is a consolidated delivery and traceability plan, not a replacement for the detailed parent specifications:

- [Live performance and reliability](live-market-data-workflow-performance-and-reliability.md), §§5–7, 9–10 and 12.
- [Native broker activation](live-market-l1-native-broker-activation.md), phases A–E, including F8/F9/T4, R3 and provider qualification.
- [L1C stateful workflow execution](live-market-l1c-f3-stateful-workflow-execution.md) and [F8 completion](live-market-l1c-f8-pr1096-completion-plan.md).
- [L4 implementation status](live-market-l4-implementation-status.md).
- [L5 local journal and Storage](live-market-l5-local-journal-and-supabase-storage.md), [journal replay runbook](live-market-l5-journal-replay.md), [qualification evidence](live-market-l5-qualification.md).
- [Backtest single-serialization plan](backtest-single-serialization-history.md) and [PR #1035 completion review](backtest-single-serialization-pr1035-completion.md). Rebaseline implementation from current dev; do not assume the draft's previously described fragment encoder or results exist in this checkout.

## 2. Current dev evidence and corrected assumptions

All source anchors below refer to the reviewed baseline. Reopen actual implementation and applicable AGENTS.md before each PR; line numbers are navigation aids, not replacements for call-path verification.

| Area | Verified source and present behavior | Remaining change |
|---|---|---|
| Graph reference (L4) | [WorkflowRunner.ts:119–168](../../coreza-backend/src/services/WorkflowRunner.ts#L119-L168), [workflowRunnerManager.ts:340–381](../../coreza-backend/src/services/workflowRunnerManager.ts#L340-L381), [WorkflowLifecycleService.ts:98–140](../../coreza-backend/src/workflow/WorkflowLifecycleService.ts#L98-L140): activation pins the executed graph, uses version/revision and avoids repeat graph serialization on reference path. | Preserve; do not reimplement graph storage as L3. Historical readers and non-reference paths remain compatible. |
| Ordinary live result capture (L3) | [workflowRun.ts:355–490](../../coreza-backend/src/engine/workflowRun.ts#L355-L490), [nodeStoreV2.ts:165–232](../../coreza-backend/src/engine/nodeStoreV2.ts#L165-L232): builder uses cached result references, execution order, timing and outcomes; it is not a demonstrated redundant deep copy. [workflowRunResultContract.ts:38–65](../../coreza-backend/src/utils/workflowRunResultContract.ts#L38-L65): synchronous per-serialization WeakMap and public node JSON fragments. | Preserve current live semantics; do not replace builder or duplicate its serializer without measured need. |
| Live journal (L5) | [WorkflowRunner.ts:593–632](../../coreza-backend/src/services/WorkflowRunner.ts#L593-L632), [LiveJournal.ts:375–505](../../coreza-backend/src/live/history/LiveJournal.ts#L375-L505), [LiveHistoryCodec.ts](../../coreza-backend/src/live/history/LiveHistoryCodec.ts): exact serialized FULL bytes become framed, digest-bound, validated durable receipts. Journal frame validation parses JSON; single-pass encoding is not zero traversal. #1135 makes ordinary journal built-in for eligible new reporting-linked streaming activations. Unlinked/non-enrolled path still exists, uses random run IDs where no reservation. | Keep frame, scope and digest guarantees. L5 receipt proves outcome bytes, not independently the broker's effect or the ordinary indicator checkpoint. One activation per configured volume remains a limit. |
| Backtest capture (L3) | [BacktestBarHistory.ts:162–205](../../coreza-backend/src/backtest/session/BacktestBarHistory.ts#L162-L205): stringify then JSON.parse per observed node invocation, envelope projection in result(). [BacktestBarHistory.ts:240–286](../../coreza-backend/src/backtest/session/BacktestBarHistory.ts#L240-L286), [JournalFormat.ts:164–174](../../coreza-backend/src/backtest/session/history/JournalFormat.ts#L164-L174): later stringify the complete row; deep fallback retained. [BacktestSession.ts:740–781](../../coreza-backend/src/backtest/session/BacktestSession.ts#L740-L781): compiled and dynamic FULL modes both use capture.observe. | Reduce parse/re-encoding for stored snapshots after independent parity, no default loss of detail. |
| Identity and ordinary broker | [eventIdentity.ts:158–165](../../coreza-backend/src/live/eventIdentity.ts#L158-L165), [LiveJournal.ts:375–445](../../coreza-backend/src/live/history/LiveJournal.ts#L375-L445), [WorkflowRunner.ts:462–499](../../coreza-backend/src/services/WorkflowRunner.ts#L462-L499): journal reservation yields deterministic event/run identity. [BrokerExecutor.ts:408–461](../../coreza-backend/src/nodes/executors/BrokerExecutor.ts#L408-L461): ordinary order cache still derives key from context run ID, checks cache then writes intent. | Native financial action/attempt identity, independent order lifecycle and replay gates still need normal integration. Never treat stable run ID plus cache as complete exactly-once order control. |
| Protected financial authority (L1) | [orderIntentState.ts](../../coreza-backend/src/live/redis/orderIntentState.ts), [redisOwnershipAuthority.ts:2058–2206](../../coreza-backend/src/live/redis/redisOwnershipAuthority.ts#L2058-L2206): canonical intent, reservation, fence, durable attempt, one-use dispatch permit and independent witness exist. [redisOwnershipAuthority.ts:3618–3672](../../coreza-backend/src/live/redis/redisOwnershipAuthority.ts#L3618-L3672): protected callback returns simulated_submission, not a native broker request. | Qualify real account/adapter and authenticated read-only observation; implement native submission, accepted/rejected/unknown lifecycle and reconciliation with retained reservations. |
| Protected recovery / graph | [RunSyncService.ts:38–49](../../coreza-backend/src/workers/RunSyncService.ts#L38-L49), [RunSyncService.ts:385–459](../../coreza-backend/src/workers/RunSyncService.ts#L385-L459): trusted isolated callback, independent grants, observation and projection. [protectedOutcomeWorkflow.ts:198–259](../../coreza-backend/src/live/protectedOutcomeWorkflow.ts#L198-L259): financial graph restricted to two nodes and one terminal slot. [index.ts:318](../../coreza-backend/src/index.ts#L318): ordinary startup calls RunSync without protected roles. | F9/T4, real brokering/recovery and approved normal activation; no claim of protected production behavior. |
| Ordinary indicator state (L6) | [indicatorStateManager.ts:174–347](../../coreza-backend/src/engine/indicatorStateManager.ts#L174-L347): process-local dirty generations, serialized writes/read coalescing, pipeline individual confirmation, failed/unknown entries retained, no-op timestamp filtering. [engineConfig.ts](../../coreza-backend/src/engine/config/engineConfig.ts): ordinary on-success, backtest never. [workflowRun.ts:393,492–516](../../coreza-backend/src/engine/workflowRun.ts#L393-L516): awaited flush but errors logged; successful execution result can survive unconfirmed state. | A: exact per-invocation checkpoint disposition and fail-closed ordinary progression. A pipeline OK is logical command confirmation, not automatically local fsync or replicated durability. |
| Protected stateful (L6) | [protectedOutcomeWorkflow.ts:476–593](../../coreza-backend/src/live/protectedOutcomeWorkflow.ts#L476-L593): local-only manager, never flush policy, predecessor restoration, validated successor before store disposal. [protectedOutcomeState.ts](../../coreza-backend/src/live/protectedOutcomeState.ts) v4, [outcomeLedger.ts:21–22](../../coreza-backend/src/live/redis/outcomeLedger.ts#L21-L22) 64 KiB checkpoint / 128 KiB protected FULL limits. | Preserve supported codecs, budgets, graph restrictions and independent recovery. Ordinary cache and protected durable checkpoint are not interchangeable. |
| Protected Portfolio views | [PortfolioManager.ts:588–645](../../coreza-backend/src/simulation/PortfolioManager.ts#L588-L645), scoped verified views with authority revision/digest, frozen state and invalidation. | Preserve; this is financial read integrity, not generic node-result capture. |

No test runs, build, native broker operation, migration, runtime profile or hosted validation were performed in this review. State-specific and performance gaps are source findings, not observed incidents or measured speedups.

## 3. Non-negotiable invariants

1. Preserve exact public execution result semantics and full history. Independent financial/audit evidence must not be dropped, downgraded or used as a reason to repeat external effects. History visibility is not proof of order execution; ACK is not proof of economic settlement.
2. Separate terminal workflow execution, order/effect disposition, checkpoint disposition, archive publication and source ACK. A confirmed broker submission cannot become a proved no-effect failure because Redis/cache/history persistence fails. A successful result alone does not prove its indicator checkpoint persisted.
3. Owner/activation/version, source/entry/consumer, request fingerprint, stable ID, financial revision, capacity and receipt must agree at relevant mutation boundaries. On ambiguity, preserve evidence and fence the affected path; no blind replay, new IDs, forced ACK, purge, TTL discard or silent legacy fallback. No universal exactly-once claim.
4. Coreza AGENTS.md variable contract: new activations start empty; live/backtest variables are immutable RAM overlays, not serialized registries. Lost variable-dependent RAM interrupts activation and requires a fresh activation. No checkpoint, SQL/Redis handoff or durable registry resurrection for $vars. Do not conflate Store/$state, rolling windows, indicator state and portfolio exposure.
5. No new database, worker process, queue, separate OMS, external service, SDK or broad refactor just to implement these fixes. Reuse existing runtime, journal, gate, history, reconciliation and archive primitives. If a hard gap truly requires a schema change, require review and use only the active Supabase baseline's dated forward upgrade section; preserve legacy scripts. No migration execution is authorized by this plan.
6. Never log credentials, raw sensitive payloads, provider headers, account IDs or unrestricted run IDs in metrics. Keep existing safe error/transport contracts. Preserve ordinary mode, offline backtests and manual/scheduled/editor semantics. New protected and optimized behaviors need scoped tests and qualified rollout; no live-money testing authorized.

## 4. A — Ordinary indicator persistence safety (L6/L1, first PR)

### A0. Freeze and quantify the actual path

- Trace WorkflowEngine/WorkflowRun, IndicatorStateManager, IndicatorsExecutor normal/sync/async/warmup, WorkflowRunner journal and legacy/reference paths, gate, receipt reads, stop/restart, RunSync cleanup. Catalogue flush policy per mode and distinguish direct writes (cold/warmup), dirty writes, generation supersession and rolling window/DataContext state.
- Baseline the existing L0 timing fields: indicator_dirty_keys, indicator_serialize, indicator_redis_write, indicator_flush, runner_cycle, event queue/ACK and order decision-to-submit. Measure cases with zero, one and many dirty keys; do not infer broker submission latency from runner completion. Use actual metric names and labels from liveTiming.ts, with isolated synthetic workload or authorized paper evidence. Record matched samples before changes.
- Establish the intended fault model and which state is required for safe next-event execution. Ordinary cache command confirmations do not prove cache server fsync; market journal WAITAOF covers the dedicated market Redis socket, not the separate cache gate/indicator writes. Determine supported cache durability/identity and discontinuity detection. If evidence cannot establish a required state, fence and preserve evidence rather than fabricate durability.

### A1. Bind a checkpoint disposition to the exact execution

- Reuse existing dirty-generation and serialized Redis operation ordering; no parallel writes to the same key. Define a small typed result for the current invocation's checkpoint boundary (e.g. confirmed, no_write_needed, unconfirmed, not_applicable). Use existing types/internal metadata where possible rather than a second externally visible result schema. Bind to execution/run identity and generation, capture once when run begins/ends, prevent reading stale lastFlushOutcome from a previous bar. Determine how immediate write errors and skipped flush policies affect required state; no-write-needed requires evidence that no required dirty generation remains, not an arbitrary empty pipeline response.
- Keep the computed WorkflowExecutionResult and actual broker status intact. Propagate flush error, incomplete reply, unresolved dirty generation, stale/superseded writes and transport uncertainty as a separate checkpoint disposition returned by or explicitly bound to the exact executeFromEntries invocation. Only allow a newer generation to discharge an older obligation if its exact scope/revision and superseding write are verified. Never use a catch-and-warn as permission to proceed. Preserve current non-streaming and backtest result contracts; avoid making every callers' ordinary result a failure because of unrelated execution-policy differences.
- Inspect all executor exits including failing/cancelled runs, initialization/warmup, no changes, failure when building result, reset/clear/destroy and missing timing. Protect against deletion/late reply overwriting newer state; do not change current ordering or remove dirty state on serialization failure.

### A2. Gate ACK and continuation, without changing completed financial facts

- Thread the bound disposition through WorkflowRunner. For journal-enrolled reporting activations, write the exact FULL terminal outcome using the existing journal reservation/receipt, retain an independently inspectable checkpoint-unconfirmed obligation associated with that exact event and gate (use compatible existing lifecycle/evidence boundaries; do not embed the variable registry or silently redefine FULL status). On unconfirmed required checkpoint, use current recovery-required path before ACK, close/fence progression, retain the pending event, journal/gate evidence and owner context. Do not tell the broker to cancel/retry just because a local write failed. If recording fails too, retain both unknown obligations; do not rewrite an executed success into failed.
- Extend the same invariant to supported non-enrolled managed streaming/reference paths using their existing terminal storage and guard. If a route cannot preserve sufficient evidence, keep it fenced on uncertainty and document its supported restart disposition. Do not silently ACK a required unconfirmed checkpoint simply because the journal is not enrolled. Legacy compatibility and invalid input handling must remain explicit; do not attempt to retroactively infer missing state.
- Ensure stop/restart, startup verification, RunSync publication/cleanup, expiry and clear cannot erase the sole recovery evidence or unlock/advance a blocked event. Retain required evidence through archive publication and acknowledge only after an authorized exact reconciliation or a proved safe disposition, according to the existing scope contract. No automatic replay/restart of interrupted ordinary execution; if state cannot be recovered safely, require explicit retirement/fresh activation, preserving independent order reconciliation. For variable-dependent RAM loss use existing AGENTS.md behavior.
- Record bounded reason codes (checkpoint_error/pending/required_unconfirmed etc., choose names consistent with existing metrics) and operator-visible recovery state using current activation error/status interfaces. Do not add a feature toggle that disables safety. If durable indicator state and source gate are on different authorities, explicitly test the race and document the guarantee; do not present source ACK as a distributed transaction. If a new evidence field/codec is required, version it compatibly, prove read/write/rollout contract and preserve prior journal bytes. No destructive upgrade.

### A3. Acceptance and fault matrix

| Case | Required result |
|---|---|
| Successful event, no dirty keys | Normal exact outcome and ACK; no unnecessary network write; no stale disposition from prior event. |
| All expected replies are OK | Only the confirmed current generations clear; valid event progresses subject to durability and existing ACK guards. |
| Partial/malformed reply, exception, timeout, failed serialization | Dirty/unconfirmed state retained; exact workflow outcome preserved; affected event remains pending/reconciliation required, no later executable admission. |
| Immediate cold-state write uncertain or superseded generation | Current required generation verified or fenced; never conflate success with unknown. |
| Newer update while older flush in flight, delete/clear/reset | Old reply cannot clear or overwrite new generation; do not drop required obligations during teardown. |
| Broker accepted before indicator flush failed | Preserve broker/order status and actual FULL payload; no blind resend or false no-effect; explicit recovery state. |
| Crash after execution before flush, after flush before result, after durable journal before ACK, lost ACK response | Exact identities and retained evidence; no unsafe replay, cleanup, release or false duplicate success. |
| Market Redis separate from cache Redis, Redis restart, AOF uncertainty | Verify target identity and configured durability; fail closed on missing evidence; do not assume market WAITAOF covers cache. |
| Failed/cancelled node or workflow; on-success/never policies | Correct result and required state treatment; backtest/protected policy unchanged; no unexpected flush of local-only state. |
| Variable-dependent RAM loss | No restoration from history/cache; explicit interruption and fresh activation required. |

A exit: focused regression tests with injected pipeline/command failures and controlled effect counters; actual mocked runner handoff and source pending assertions; supported Redis/journal integration and recovery checks in disposable scope; exact result contract and no ordinary successful-path regression beyond measured noise. Capture before/after stage metrics; no claim of lower latency unless measured. Do not proceed to E if A is unqualified.

## 5. B — Native protected financial dispatch and reconciliation (L1/T4)

Use the existing [native broker activation plan](live-market-l1-native-broker-activation.md) as the detailed implementation contract. The following is the ordered integration delta against current dev.

### B1. Define a narrow native paper contract and adapter bindings

- First target Alpaca paper only, proposed subject to provider/account/asset capability verification. Do not force Alpaca equity/crypto behavior into synthetic spot GTC accounting; verify actual order fields, symbol/asset, quantity/price precision, account/environment, time-in-force, fee and opening/cumulative economics against official provider documentation and paper observations at implementation time. Reject unsupported combinations before permit creation.
- Extend existing enrollment/request codecs and physical account/credential binding only as necessary. Keep the synthetic isolated fixtures and schema lineage valid. Use a provider-compatible stable client order ID derived from the protected action and bound to account/environment/route version; persist mapping, exact fingerprint and native IDs. No new random run-derived idempotency key. No provider request containing credentials in results or logs.
- Reuse existing BrokerExecutor and provider adapter transport without entering the ordinary cache-intent/order-owner side path a second time. Add/authenticate native read-only lookup by persisted client order ID and native ID, fill/position/account evidence as capability requires. Scope independent inspector/recovery principals. No dispatch in inspection, and do not authorize real send from a synthetic fixture or a “paper” selector alone.

### B2. Wire actual protected HTTP dispatch and durable evidence

- At existing protected callback boundary, after verified intent/reservation and durable attempt plus independent witness, consume the one-use permit and revalidate current owner, fence, lease/phase budget, bound request and destination. Network work stays outside Redis CAS. Use the existing adapter with exact persisted canonical request/client ID; disable blind POST retries and separate read from submit capability. No extra permit after loss/uncertainty; a fence cannot retract a request already sent.
- Extend supported outcome/economic contract to represent accepted/open, partial, definitive rejection and unknown with durable remaining obligations. Actual provider response evidence, native identifiers and amount/status must be confirmed and recorded; HTTP timeout, network disconnect, lost/invalid response are potentially submitted, not rejection. Mark unknown via existing financial authority and preserve hold. No speculative reservation release, reminted attempt or simulated success returned for native dispatch.
- Reconcile the existing synthetic timing profile before any native authorization. The 120 s synthetic profile is not a native SLA; existing theoretical 74 s prepared-abort branch and 70 s execution allowance plus separate 16 s ACK budget require resolution using actual provider, Redis and disk timings. Enforce event age/lease/deadline and bounded transport; cannot “fix” latency by weakening witness/CAS/retention or raising clocks without documented approval.
- Preserve one economic owner and consistent owner routing for WS fills. Prevent ordinary FillSyncWorker/Portfolio handling and the protected recovery lane from both settling the same order. Keep independent financial evidence outside history retention. Explicitly represent acceptance before final fill where the profile can prove remaining obligations; do not wait for indefinite final fill just to ACK an accepted, durably tracked order.

### B3. Native reconciliation, release and restart

- Replace or extend fixture observation callback with authenticated read-only provider evidence under existing RunSync bounded lifecycle/independent recovery roles; use exact scope, identity, route version, canonical requests and retained receipts. Reuse orderRecovery and Portfolio projection, exact partial fills, Decimal economics, cumulative status and dedup checks. Do not project simulated responses or let response timing invent a fill.
- Broker-confirmed accepted-but-unrecorded order must be recoverable by stable ID after process death. A provider “not found” or absent history alone is not proof of no submission. Conflicting payload/ID, incomplete fill facts, lookup delay and unknown effect retain risk/hold and fence new effects, with actionable operator disposition. Repeated Recovery must not create an authorized send.
- Complete late contradictory evidence after previously released prepared-abort (R3 explicitly deferred by #1098) before native rollout. Do not waive existing independent witness or financial retirement gates. Reconcile external commitments and opening/closing cash, quantity, fees, position basis, realized/unrealized reporting under the qualified account ownership model.
- Bind native order/effect disposition and verified remaining obligations to L1 outcome/checkpoint/receipt/ACK and correct cleanup eligibility. Recover lost reply/ACK through retained exact facts only, never re-run side effects. Stop/retire must distinguish unfinished financial settlement from history publication. Preserve recoverable evidence across restart, provider outage and archive cleanup.

B exit: all native plan phase A–C criteria and relevant existing V/Q/X/Y/A qualification gates satisfied for the exact route; tests cover before prepare, after prepare, after authorization before/after HTTP, accepted before response persistence, response unknown, owner death/lease expiry, lookup absent, partial fills, cancel/reject, late contradiction, duplicate/out-of-order fills, stale approvals, crash while recovering and rollback. Demonstrate one logical approved action, no unauthorized duplicate submission, exact provider evidence or explicit durable fence. Run mock/fixture tests before any approved isolated Alpaca paper qualification; no live-money operation. If contract cannot represent safe native ordered progress, hold B incomplete and document precise remaining blocker, not a fake success.

## 6. C — F9 protected admission and activation cutover

### C1. Eligible graphs and successor state

- Start native qualification with existing two-node streaming trigger → terminal Broker profile. Expand only inspected and supported graph shapes using existing WorkflowPlan, protectedOutcomeWorkflow, effect/slot inventory, checkpoints and graph pin. Add approved indicator, RollingWindow/Consolidator, control and calculation branches incrementally. Validate named references/static/dynamic routing, result bounds, exact execution order and predecessor/successor states. Keep one terminal broker action initially; repeated/loop financial nodes, multiple slots and arbitrary effects are not implicitly qualified. Add only deterministic invocation identity and reservation changes needed for each additional supported shape.
- Validate exact state codec, symbol/timeframe, node ownership, state budget (existing protected 64 KiB checkpoint / 128 KiB FULL), graph identity, source/watermark and eligibility before dispatch. No arbitrary graph deserialization or unsupported Store/$state/variable checkpoint contract. Preserve RSI marker, current v4 codec rejection and supported variable overlay rules. A request exceeding the supported envelope is visibly ineligible before effects, not truncated.
- Share existing engine/result contract, approved graph compiler and portfolio views. Keep synthetic/no-effect tests and deliberately reject unsupported cases rather than silently run ordinary path on rejected protected activation.

### C2. Normal activation, role binding, retirement and rollout

- Integrate existing isolated initializer, ordered publisher/reader, ownership/renewal, RunSync protected options, controls and cleanup into current WorkflowLifecycleService/WorkflowRunnerManager normal activation only for an explicitly selected, qualified paper route. No duplicate activation service, graph store or engine. Use existing owner-scoped approval/readiness providers and independent roles; do not bootstrap approval from user-provided labels, missing records or a fixture. Preserve graph reference and L5 history enrollment/volume exclusivity, durable journal receipts and authenticated reads. Account and workflow activation must be mutually exclusive with legacy/other owner.
- Keep ordinary journal default for eligible existing streaming route; protected native cutover off by default until all required paper gates pass. Offer honest status/ineligible reason, blocked/reconciliation/stop states via existing APIs/UI with minimal product change. Avoid automatic fallback or silent legacy dispatch when protected admission fails. Keep scheduler, manual, cluster, backtest and unlinked behavior stable.
- On stop/restart/rollback fence ingress, settle or retain owner/financial/checkpoint/ACK/archive obligations, preserve compatible readers and retention. A stale or uncertain predecessor remains fenced; no route mix, duplicate runner, loss of pending PEL or implicit restoration of missing volatile variables.

C exit: normal eligible paper activation (not direct fixture entry) demonstrates supported graph result/financial parity, verified state continuation, single owner/effect, recoverable interruption and bounded stop; unsupported graph/account/operation rejects before dispatch. Native broker availability, protected readiness, financial role, real volume and qualified timing must all be proven. Stage release separately from development merge. Broader capability and production live activation require separate authorization and evidence.

## 7. D — L3 backtest serialization and shared immutable result capture

### D1. Rebaseline and build reference tests first

- Measure and trace current BacktestBarCapture.observe, result, BacktestSession compiled and dynamic observers, writer enqueue/encodeRow, JournalFormat and both native journal backends. Pin current dev result implementation as independent test oracle: per-node stringifyNodeResult → JSON.parse → public envelope validation → full row stringify (native wrapper nesting), existing RangeError diagnostic fallback. Compare decoded exact public result and bytes for deterministic fields with fixed clocks; not two invocations of the new encoder. Preserve last result per node, *all* executionOrder/timing invocation counts, errors, warmup, pinned outputs/control removal, cancellation, nodeOutcomes and the applicable scope/result envelope. Do not change ordinary live last-result semantics just to match per-invocation backtest capture.
- Test mutated and reused object/array between observations, repeated node ID, getters/toJSON (distinct test object factories), circular, deep, BigInt, nonfinite, undefined, functions/symbols, dates, arrays/sparse, unicode/lone surrogates and hostile IDs. Keep the existing public encoder/diagnostic precedence, error cause redaction, depth/oversize policy, exact UTF-8 limit (MAX_HISTORY_ROW_BYTES and original wrapper accounting), LF/framing, row identity and sequence. Test unsupported result rather than serialize arbitrary raw input. Preserve existing error/refusal semantics; if reference has a real defect, report it separately and approve a correction rather than silently changing behavior.
- Add baseline metrics for observed node encoding, normalization/parse, result assembly, row encoding, bytes, fallback rate, process RSS/heap and GC where available, FULL/OFF/strategy/warmup counts. Reuse BacktestHistoryMetrics and existing timing boundaries; no per-property logging, no high-cardinality telemetry or raw payload. Measure before deciding whether to retain a more complex optimized architecture.

### D2. Preserve immutable encoded snapshots and avoid redundant normal-path work

- Use shared existing node public encoder; retain validated immutable JSON strings/bytes at observation boundary (private representation, not trusted caller raw JSON). Compute/preserve existing observed bytes and timing metrics. Only the last encoded result per node is stored, while actual invocation order and timing/counts remain unchanged. Avoid mutable object identity caches across invocations/bars/events. Reuse ordinary live serializer helpers only when contract and measurements support it; live already uses a synchronous per-write identity cache and exact journal bytes.
- Build final backtest row from validated node fragments and separately serialized known metadata, with explicit structural composition (not brittle marker search or untrusted raw string insertion). Preserve key enumeration order where significant, wrapper-depth and old fallback semantics for deep/exceptional input. Bind encoded bytes to exact run/workflow/user/sequence/status within existing HistorySink ownership/validation boundary. Ensure no double consume, forged token, wrong binding or malformed row; if necessary use minimal private token/receipt with validated invariant, not a generic new serialization framework. Validate metadata exactly once and emit that value, not reevaluate getters. Maintain byte caps before large allocations, single LF, no truncation. Use validated materialized reference fallback only where required and record rate/reason; readers/replay/verified archive/reclaim remain compatible.
- Preserve bounded enqueue/backpressure, durability (Windows SQLite WAL / supported Linux volume), history OFF no capture overhead, FULL fail-closed (no detail drop). Keep existing on-disk format, codec, object archive and readback unchanged unless a separately proven reason requires a versioned change.
- Assess ordinary live generic immutable capture only after reference/profile evidence. Current builder uses cached mutable result map, but execution is sequential and synchronous serializer runs before next reset on the reviewed path. Do not assert a confirmed bug or performance cost merely from buildExecutionResult(). If an actual mutable-output race or redundant traversal is measured, capture at final public semantic boundary or reuse validated snapshot primitive with exact last-result, preload, boundaryOutputs, nodeOutcomes, timings and variable revision parity. Protected FULL result/checkpoint codec has separate limits and verification; do not replace it with an ordinary history serializer unless exact contract and approved version migration are demonstrated. No per-invocation serialization of ordinary live paths just for symmetry.

D exit: both compiled/dynamic and OFF/FULL controlled runs; reference parity tests for normal and adversarial inputs, end-to-end local journal and remote archive decode/verification; native Windows/Linux qualification. Repeat ≥5 matched reference/optimized runs, same graph/data digest/dates/symbols/hardware/Node/storage/mode and controlled archive concurrency. Report median/range/p95 with small-sample caveat, actual counts, bytes, fallback frequency, heap/RSS/GC, order/trade/equity/cash/position/fee parity and FULL counts expected/produced/local/remote. Use prior PR #1035 proposed 25% snapshot-time improvement as a *target*, not a result; investigate >5% OFF or unaffected p95 regression and >10% RSS growth using like-for-like observations. If no material gain beyond noise or weaker safety, simplify/defer fragment approach. Protect default FULL and no extra OFF capture work. No runtime parameter enabling the discarded reference writer.

## 8. E — Conditional indicator checkpoint latency optimization (L6)

After A is verified, run controlled measurements on actual indicator-heavy and no-indicator ordinary/protected eligible graphs (no-order, mock-order and separately approved paper). Separate hydration/warmup, state calculation, serialization, pipeline/Redis I/O, event-to-order submission, runner cycle, ACK and queue wait. Check whether per-event flush is a meaningful measured bottleneck and whether same-machine backtest/resource load contributes. Awaited final flush primarily affects event cycle/next-event latency, not necessarily same-event broker submission.

### E1. Lower-risk improvements first

- Keep existing per-event confirmation policy. Review zero-dirty early return, duplicate dirty writes, compatible state hydration/cache, allocation/encoding and byte/command batch limits. Preserve serialized generation/order fences, per-command confirmation and A outcome semantics. Never use stale state/readback as confirmation; no additional async queue that can overtake state.
- Instrument bounded dirty counts, bytes, stages, failed/unconfirmed writes and cycle/queue. Reuse existing metrics; keep telemetry overhead small and quantify on/off. No broad Redis reconfiguration, weakened persistence or no-op detection based on mutable object identity alone.

### E2. Periodic checkpoint only if source recovery is proven

- Formal approval gate: required pure/recomputable state is explicitly classified; immutable pinned graph/parameter and state codec revision; exact last-applied event ID/ordered source watermark and checkpoint identity; retained durable input prefix covers every uncheckpointed event. Bound by observed event/byte/age, memory, replay budget and available storage; define behavior when capacity or source retention is insufficient (pause/fence before loss). Do not implement a blind timer or fixed every-N events that could ACK beyond durable recoverability.
- Reuse protected predecessor/successor, source retention and reconciliation primitives where supported. For ordinary path, design explicit checkpoint vs effect ledger handoff and ACK proof; cannot treat local RAM, market Redis fsync alone, a separate cache write or history receipt as an atomic multi-authority commit. Keep trading-critical reservations, orders, broker effects, variables and non-recomputable Store/$state separate from indicator replay. If exact provider/event order, warmup or deterministic recomputation is not available, retain per-event state confirmation; no default async flush.
- Only replay recorded source inputs into pure state reconstruction under a verified checkpoint/graph, with independent prior event disposition and recorded effect evidence. Never reissue signal-triggered broker orders during replay. Detect missing/duplicate/out-of-order input, changed graph/symbol/timeframe/DST/consolidator, invalid checkpoint, source recreation, TTL/read loss and owner change; block on unknown. Preserve input retention until verified checkpoint progression and all independent obligations permit reclamation. No variable-registry serialization or restore.
- Test every interruption boundary (before/after checkpoint, after input admission/ACK, during replay/compaction, source/Redis restart, host loss within approved model, duplicate/missing events, concurrent backtest, provider outage and recovery budget); assert exact indicator/rolling state and decisions vs per-event reference, no repeated effect. Only enable for eligible scope with explicit measured improvement in p95 flush/cycle/queue and no material parity, durability, p99 or memory regression. If not feasible, record E2 as deferred, E1 separately completed or unnecessary.

E exit: validated safety contract, recovery and retention evidence plus controlled metrics; opt-in rollout only following F. An approved conditional deferral is preferable to speeding up flush by allowing state drift.

## 9. F — Shared qualification, rollout and rollback

All proposed changes require actual verification in their relevant supported topology, not just static code review. Existing PRs #1125–#1135 include substantial L5 architecture, but no assumption that current merge or default enrollment equals production safety. Requalify the changed path including Setup and the current Supabase baseline upgrade, compatibility and grants; Windows and Linux persistent volume behavior, dedicated market Redis and separate cache/queue Redis identity/ACL/AOF, Storage HTTP upload/readback, scoped history/detail/Dashboard/export, journal pressure/outage, stop/clear/recovery and concurrent backtest. Preserve graph pins and exact archive coverage/receipts. No new destructive migrations; never clear live history or production state during experiments.

### Required integrated verification

| Gate | Evidence to record |
|---|---|
| Source/owner | Exact duplicate/redelivery, stream recreation/reconnect, stale owner/lease/role, wrong graph/account/activation, mixed topology and interleaving; no unsafe admission/ACK or lost obligation. |
| Broker/economics | Proven effect/no-effect/unknown and independent recovery; partial fills, duplicate/out-of-order fills, cancel/reject/timeout, late evidence, cash/position/basis/fees/P&L parity; no duplicate native dispatch. |
| State | A error matrix, supported protected v4 state and budget, successor/checkpoint and ACK ordering; no stale write/gen/variable reuse; E replay only after approved contract. |
| History | FULL bytes, public error/status semantics, exact expected/produced/local/remote counts, graph pin and compatible readers; local journal/Storage upload/readback, fault/pressure/reclaim and native platform tests. |
| Performance | Matched p50/p95/p99 with counts and variation, stage metrics, queue age/depth, RSS/GC/bytes, warm/cold, background upload and concurrent backtest. Separate decision/submit from cycle/ACK and external latency; report no universal speedup. |
| Security and migration | Owner/RLS/service-only ACL, credentials/diagnostics sanitization, independent role and fixture isolation, clean/upgrade install and current baseline/forward ledger if any schema is approved. Preserve rollback compatibility and private recovery evidence. |

Run the actual repository scripts/package commands from the pinned checkout (e.g. backend TypeScript build and targeted Jest suites including tests/live, workflow result contract, explicit market delivery, indicator incremental/parity, broker and relevant backtest history tests). Verify both compiled and dynamic backtests, existing ordinary mode and native platform acceptance. Add focused regressions before each change; full suite failures require attribution, not waiver. Real provider integration starts in independently approved isolated paper account after fixture/mocked safety gates; no real-money destructive tests.

### Rollout sequence

1. Merge scoped development PRs into dev only after relevant tests and review; update plan status/evidence with exact commits, test commands, results and unsupported cases.
2. A safety fix validated on current ordinary journal and reference paths before protected enablement. Qualify L5 default enrollment (current dev #1135), persistent spool, supported Redis topology, history readers and recovery under backpressure/outages. Document actionable error/recovery flow for ordinary unconfirmed state.
3. Keep native protected disabled for ordinary users until B/C/F acceptance; use explicit scoped paper rollout, monotonic owner and account enrollment, measured stop thresholds and an approved operator runbook. First verify a killed process after broker acceptance before outcome/ACK can independently find the same order and prove no duplicate, reconcile fills and safely settle or fence the event. No real-money rollout without separate approval.
4. Ship D only after exact parity, byte/durability and measured/no-regression gates. E only when its prerequisites and measured benefit justify it. Do not treat improvement of serialization or checkpoint timing as financial reliability qualification.
5. Rollback closes affected new admissions / disables new eligible modes at quiescent boundary; retain compatible readers and all pending orders, checkpoints, source entries, journal reservations, graph pins and archive receipts. Do not route uncertain protected effects into ordinary runner, force ACK, recreate stream/group, purge evidence or drop financial hold. Restart only with verified prior disposition or authorized fresh activation. Repair forward when downgrade incompatible with retained codec/authority.

## Development status

| Workstream | Implementation and outstanding evidence |
|---|---|
| A0 | Traced ordinary streaming admission, engine flush, journal and reference outcome publication, ACK and cleanup. The timing baseline and cache Redis persistence and failover model still need qualification. |
| A1 | The ordinary runner receives the checkpoint disposition from its own engine call. Unresolved dirty state, failed reads or immediate writes, partial flushes and discarded dirty generations fail closed. Confirmed cache replies establish command success only. |
| A2 | Unconfirmed checkpoints stop the reader and keep the delivery pending. The local journal commits the marker with the original FULL frame and can publish the history while retaining the affected local pack for reconciliation. The managed reference path records the gate marker even if terminal serialization fails. Managed readers refuse to restart over pending deliveries on both Redis routes. Legacy runners without a pinned graph halt in-process and retain their existing Redis history semantics. Restart on that legacy path remains unqualified. |
| A3 and F | Runtime fault injection, Windows and Linux recovery, Redis topology and paper qualification, and rollout remain pending. |
| B and C | Native protected dispatch and normal activation remain gated on provider, account, recovery and timing qualification. |
| D | The independent capture and byte parity fixtures and timing baseline are pending. Serialization remains unchanged. |
| E | Keep per-event checkpoint confirmation. Periodic checkpoints are deferred until retained inputs support exact replay and measurements justify the optimization. |

When a runner reports `Indicator checkpoint unconfirmed`, keep the activation
stopped, retain its source delivery, spool and Redis state, and reconcile any
broker effects separately. The journal reports `checkpointUnconfirmed` under
`liveJournal` in `/health` when the local marker was committed. A confirmed
workflow outcome remains available in the appropriate history store or retained
locally for reconciliation. Publication and checkpoint reconciliation are separate.
The journal retains the affected local pack, and managed reference cleanup keeps
the admitted run and gate marker. If outcome recording fails, the gate is marked
when Redis can confirm the write. The pending reservation or admitted run is
retained when that marker cannot be confirmed. Reconcile the exact activation and delivery before
authorizing retirement or a fresh activation. Retention through a cache Redis
restart and a supported operator resolution workflow still need qualification.

### PR #1136 corrective follow-up

The corrections use dev `d80f7a91` and build on the reviewed PR #1136
commit `569406af`.

- **A-R1.** Managed admissions bind run and source entry in the existing gate.
  Cleanup verifies the marker, gate membership and retained descriptor against
  the same owner, workflow, activation and graph. Earlier SQL-verified runs can
  leave the same queue while the marked run remains pending. Malformed markers,
  including markers from pre-correction draft writers that lack an independent
  entry binding, keep cleanup fenced. Unmarked legacy pending entries remain
  readable and cleanable. Retained terminal descriptors may be checked against
  SQL again on subsequent sync passes.
- **A-R2.** Per-key and scope invalidation intents remain pending until an
  ordered Redis reply confirms them. Failed and malformed replies prevent
  checkpoint confirmation. The manager tracks local operation order. It
  relies on existing lifecycle ownership to prevent writes from another
  process sharing the same scope. In the reviewed source, normal live flushes
  and backtest teardown use the indicator manager. No ordinary live node call
  to `invalidate` was found.
- **A-R3.** Corrected the ACK fixtures to report a checkpoint and added
  regression cases for missing, malformed, duplicate and rejected events,
  deletion order, and canonical marker encoding. These tests have not been run.

### Recovery and retirement gap

Current journal manifests preserve a local reservation or an exact frame and
receipt. Managed reference gates preserve the corresponding admitted run and
entry while the cache survives. Neither history representation records an
independently verified broker disposition with an authorization and revision
that survive cache loss. Ordinary broker order intent and ownership lookups
use cache entries. A terminal history row cannot establish that an unmatched
broker order did not occur. Unlinked managed activations can also lack a
reporting row, so reporting metadata alone cannot cover both normal routes.

For A-R4, the proposed schema change is one private incident record per
activation and source entry, backed by the existing Supabase database.
Use the activation, graph, stream identity, source incarnation, entry and
run or reservation as immutable identity. Store a revision, recovery owner,
phase, history receipt, and bounded references to independently verified
broker, checkpoint and source settlement evidence. Use compare-and-set
transitions and preserve the evidence through retirement. Keep incident
writes service-only. Owner inspection should return a scoped projection,
with financial reconciliation and settlement gated by a separate authorized
role and independently verified source facts. Use the existing lifecycle
for cutoff, verified retirement and fresh activation. This is a proposal
for review before any forward SQL change or retirement endpoint.

On Windows and Linux, the signed-in workflow owner can inspect the
current activation with `GET /workflows/{workflowId}/checkpoint-recovery`.
The endpoint reports a bounded status and, when a matching marker is visible,
the affected run and stream entry. For a journal, it can still report a
locally retained checkpoint marker or unresolved reservation without waiting
on cache Redis. It returns
`unavailable` for missing or unverifiable scope evidence and
`no_visible_checkpoint_marker` when the cache gate is readable but has no
marker. Neither response authorizes ACK, replay or retirement. Keep the
activation fenced and retain its source, history and broker evidence during
reconciliation.

No schema or settlement workflow is included here. Cache and source
durability, authorized recovery, runtime fault qualification (A-R5), native
dispatch (B/C), serialization measurement and optimization (D), checkpoint
latency improvements (E), and release (F) remain pending. Per-event
checkpoint confirmation remains required.

### PR #1137 source follow-up

| Item | Source status |
|---|---|
| R1 | Managed reader startup requires the prepared lifecycle owner and the recorded source route, Redis server/database, group and initial cursor. The lifecycle retains group creation and rotation. The reader can register its consumer only on that source with an empty PEL and can ACK only its exact pending entry. Lost reader connectivity fences the reader. |
| R2 | A failed admitted ordinary journal delivery records an explicit local unresolved reservation before attempting the Redis marker. A committed frame and receipt keep their original meaning. Earlier verified history remains publishable while the unresolved reservation is retained. |
| R3 | Journal pre-effect reservations and reference Redis admissions provide existing route-specific evidence. A durable incident record with revision-bound recovery ownership and independently verified order/effect disposition remains a dependent change. |
| R4 | Exact settlement and retirement remain gated on that durable record, provider correlation, and verified source, state and history disposition. No recovery command can ACK or release the hold from this follow-up. |
| R5 | Owner inspection, activation, deletion and Live history clearing respect a retained local incident even when the current link is absent. New activation also checks retained reporting history before claiming a replacement. Stop uses the existing cutoff and drain guards. A cross-process incident fence for unlinked reference runs remains dependent on R3. |
| R6 | Source and durability boundaries recorded below. Runtime qualification remains outstanding. |

Managed readers verify the lifecycle's reservation before registering,
recheck the prepared owner afterward, and revalidate the source, cursor
and consumer after the gate opens and before the first read. They also
recheck connection continuity after admission and before running any nodes. A matching group name and an empty
PEL cannot authorize a restart. In-flight activations from before the
reader-source field existed need normal verified stop and fresh activation.
The Redis gate adds the reader-source field to its existing hash, so deploy
the matching lifecycle, runner and cleanup readers together at a verified
quiescent boundary. Existing valid journal manifests remain readable.
The new reservation tag retains the existing blocked flag on disk. No
database migration is required for these source changes.

The gate binds the separately connected source's observed server, database
and cursor. Cache Redis command confirmation is separate from source Redis
durability. The journal persists its reservation, exact FULL frame and
unresolved markers under its existing volume guarantees. Losing the volume,
the gate, a source group, or a cache incarnation does not establish a clean
prior disposition. Arbitrary administrator mutation or same-incarnation
group recreation outside the lifecycle is outside the source continuity
guarantee. Cache/source restart, failover, disk fault behavior and ordinary
broker correlation still require runtime qualification. Preserve the volume,
source entries, queue descriptors, graph pins and independent broker evidence
for reconciliation. No tests or runtime qualification were performed in
this source pass.

### PR #1137 ordinary recovery follow-up

| Capability | Ordinary path and stored evidence | Remaining limit |
|---|---|---|
| Source and admission | `WorkflowRunner` uses the prepared reader binding, Redis incarnation, consumer ownership, and exact stream entry. Journal mode uses `eventIdentity.ts` and its local reservation. Reference mode keeps the original run ID and entry together in the managed Redis gate and queued run hash. | Reference run IDs are allocated at first admission. An erased reference descriptor cannot be treated as prior authorization or rebuilt from a broker lookup. |
| Outcome and cleanup | `LiveJournal.record` commits the existing FULL frame, receipt, and recorded-delivery descriptor together. It retains that frame while settlement is unresolved, with separate packs for older outcomes. The ordinary runner clears the descriptor only after guarded XACK, the existing journal WAITAOF check, and confirmed cache gate settlement. The reference gate holds the exact run from admission through XACK and terminal-run settlement. `RunSyncService` retains that hash and queue entry while clearing eligible unrelated records. | Reference mode retains its existing source-ACK durability contract. There are no new per-event SQL writes in journal mode. |
| Ordinary broker dispatch | The managed `WorkflowRunner` passes an event-local financial fence to `BrokerExecutor`. Financial operations fail before dispatch while ordinary provider authority is unavailable. Broker reads and existing fill reporting remain available. | The shared executor's place/close intent cache and owner links remain lookup evidence. Some operations lack a pre-dispatch provider ID, and modify/cancel bypass the place/close projection. |
| Protected L1 dispatch and reconciliation | `protectedOutcomeWorkflow.ts` constructs an isolated engine/executor. `redisOwnershipAuthority.ts`, `orderIntentState.ts`, and `durableOwnershipWriter.ts` bind order identity, account ownership, funds reservation, and a witnessed one-use attempt. `orderRecovery.ts` verifies account-bound order and fill evidence under a recovery grant. | The currently wired protected dispatch is isolated. Ordinary paper and real-broker paths lack the required verified account/operation mapping and independent attempt witness. Wiring these paths and qualifying exact provider lookup, open orders, partial fills, and modify/cancel requires a separate decision. Ordinary recovery remains fenced when it cannot establish effect or source disposition. |
| Lifecycle | Managed status checks the matching owner, graph, activation, gate and local reader. A retained journal or reporting graph can still identify an interrupted activation after its workflow link is missing. Journal finish, gate drain, and database lifecycle guards keep unresolved runs, receipts and graph pins. Workflow deletion uses the inactive-row guard before cleaning shared streaming keys. | Missing storage or ambiguous ownership reports unavailable. An unlinked reference activation with its workflow link and Redis evidence erased has no independent recovery index. |

After a process crash with the journal volume intact, reopening validates the
stored delivery against its reservation, receipt and FULL frame. A temporary
Redis outage interrupts managed work when continuity or settlement cannot be
verified. An intact Redis restart retains persisted records subject to its
configured persistence; the changed incarnation still fences the old
activation. Each case requires exact source and effect disposition before
retirement. A missing PEL entry by itself cannot authorize settlement. This
follow-up does not automatically replay, reconcile or reactivate an uncertain
ordinary workflow.

Drain and stop affected ordinary streaming activations before upgrading. Roll
the runner, manager, journal, gate, and RunSync worker together. Older settled
journals are readable. An older in-flight activation without the new
descriptor has unknown disposition. Keep the original volume, cache
descriptors, source entries, graph and broker evidence available for
reconciliation. After complete volume or Redis data loss, freeze affected live
execution until an operator verifies which workflows and effects were impacted.
Independent incident storage, generalized recovery and retirement (R9/R10),
ordinary protected L1 broker integration, and L8 qualification remain open.
No tests, migrations, broker operations, or runtime qualification were
performed for this follow-up.

### PR #1137 broker safety follow-up

| Adapter and environment | Source inventory | Managed ordinary streaming |
|---|---|---|
| Alpaca paper and live | Generic place sends `client_order_id`. Close and cancel (one or all) use separate DELETE endpoints. The adapter reads orders by native ID and can return IDs in responses. | Reads stay available. Place, close, and cancel require a native account enrollment and a verified attempt/lookup contract. |
| Binance testnet and live | Generic place covers spot, futures and algo orders. Close Spot reads instrument/account data before sending its sell. Regular and algo cancellation use different endpoints. | Market/account reads and listen-key maintenance stay available. Place, close and cancel are blocked. |
| Dhan configured account | Place, modify and cancel use distinct endpoints. Historical candles use read-only POSTs. | Reads stay available. All three order mutations are blocked. |
| Schwab configured account | Place and cancel use an account hash and native order paths. Place can return the native order ID in Location. | Reads stay available. Place and cancel are blocked. |
| Hyperliquid supported environments | The registered workflow broker operation uses only the candle/info read path. | Reads stay available. There is no registered workflow order adapter. |

**R13.** The shared broker executor distinguishes preparation failures from
errors after a mutating request starts. Lost replies, ambiguous provider
failures and errors after a reply preserve the pending intent and owner links.
Where available, the executor retains bounded client, native order and target
IDs and returns `ORDER_STATUS_UNKNOWN`. Cache settlement compares the
invocation's prior pending record and writes the terminal projection after
its reverse link. The cache still expires and supplies neither an exclusive
attempt claim nor durable broker authorization.

**R14.** The standard queue and nested agent tools share the current
delivery's fence. An uncertain result stays latched through error routing and
later successes. The runner records its typed failure in the existing FULL
outcome and leaves ACK and the next delivery fenced. Managed Loops execute
locally and sequentially so BullMQ child jobs cannot lose that fence.
The Portfolio executor routes provider calls through the broker executor,
blocks unverified cancellation, and leaves fill synchronization in place.
The generic HTTP executor permits GET and HEAD for managed streaming and
rejects other methods because its targets have no verified financial
contract. Fixed-provider communications remain separate. Arbitrary
third-party endpoint semantics are outside the provider inventory.

**R15 remains blocked.** `orderIntentState.ts` validates only synthetic,
isolated enrollment. `redisOwnershipAuthority.ts` binds its one-use permit to
that enrollment and retained attempt, and its consumer returns
`synthetic_consumed`. `orderRecovery.ts` verifies isolated order and fill
observations. The ordinary journal's event identity and the reference
gate's admitted run are retained, but neither carries a native provider
account enrollment, attempt witness or verified broker lookup. Native
effect dispatch and reconciliation require that integration and qualification
before enablement. The source changes add no tables, second ledgers or journal
SQL writes. Broker behavior, retained-storage recovery and L8 remain
runtime-unverified. No tests or broker operations were performed.

### PR #1137 native integration follow-up

- **R15-A and R14.** The ordinary lifecycle checks reachable broker nodes, Portfolio cancellation, and attached agent tools before claiming the activation or opening its source. It rechecks the pinned graph before source registration. A dynamic operation is resolved at the managed executor and checked before dispatch. A genuinely ambiguous result stays held through the existing journal or reference disposition. Generic HTTP still blocks non-read methods and redirects. Arbitrary third-party GET and HEAD endpoints carry no verified financial capability.
- **R15-B and R15-D.** New managed reference runs derive identity from the registered startup owner, pinned activation and exact source entry through the existing event codec. Journal runs continue using their reserved identity. Reference runs already written keep their recorded IDs. Both modes retain existing checkpoint and ACK ordering. A source identity or history reservation supplies no native order authorization.
- **R13 and R15-C.** [Alpaca’s client-order lookup](https://github.com/alpacahq/alpaca-py/blob/master/alpaca/trading/client.py) is available through the existing `get_order` adapter for an explicit paper or live environment. The executor uses the owner’s uncached credential version, reads the authenticated account, checks the exact returned client ID, and rechecks the credential version before returning. The read supplies observation evidence and does not settle a retained order. Alpaca place replies must match the original request, and a rejected response requires a confirmed zero fill. An unmatched reply remains unknown and cannot write new order-owner aliases. The legacy cache writes its pending projection after credential and request preparation and compares the exact projection before settlement. Conflicting reverse or owner aliases are preserved.

| Native operation | Exact source dependency | Still required before dispatch |
|---|---|---|
| Alpaca paper/live place | `POST /v2/orders` supplies a client ID. `GET /v2/orders:by_client_order_id` reads it in the authenticated account. | Native financial enrollment, a durable one-use attempt, cash/quantity reservation and verified fill reconciliation. A lookup miss leaves the attempt unresolved. |
| Alpaca single cancel | `DELETE /v2/orders/:id` identifies the target. `GET /v2/orders/:id` can read its status. | Bind the prior order, account, target and in-flight fills to the cancel attempt. The DELETE response alone does not establish terminal disposition. |
| Alpaca close and bulk cancel | Close creates a new order without a request client-ID field. Bulk cancellation returns attempted targets after DELETE. | Approval of a recovery contract for a lost close reply and of a fixed before-dispatch target set or a verified provider equivalent for bulk cancellation. Symbol/size correlation and an empty order list leave ambiguity. |
| Binance spot/futures/algo, Dhan place/modify/cancel, Schwab place/cancel | Existing operations use different account, market, client-ID and target-ID namespaces. Schwab place can return its ID only in the response Location. | Exact native account enrollment/reservations, route-specific attempt and observation proof, and partial-fill/replace reconciliation. |

The current L1 transition in `ownershipTransitions.ts` requires the existing
protected root, producer control and pending source entry in one atomic Redis
operation. The ordinary reader uses a cache-side gate and may use a different
market Redis server for the PEL. `redisOwnershipAuthority.ts` only consumes
synthetic permits, and `orderIntentState.ts` grants a synthetic spot limit
reservation. The ordinary reference run has no independent financial attempt
witness. The smallest native extension must bind ordinary source ownership to
the existing financial transition before permit issuance, require a retained
attempt witness in both history modes, and extend the existing order/fill
decoder to native observations. A same-target deployment for the first native
stage versus an approved durable proof across split Redis routes is a scope
decision. Native dispatch and settlement remain blocked. No partial provider
rollout, tables, migrations, tests, Redis script execution, or broker traffic
were included.

### PR #1137 native execution on one Redis target

Ordinary paper and live streaming can submit Alpaca DAY/GTC limit orders for whole shares of active US equities. A fixed order node validates the Redis target before the activation claim. The runner rechecks the pinned graph and the registered reader before creating its consumer. Dynamic Alpaca tools can use the authority when the target was verified. Read-only workflows can start without it. Native-order graphs require registered adapters for external requests.

The attempt uses the existing financial root and one-use permit. The Redis transition compares the exact gate owner, pinned graph, journal reservation or reference run hold, and the exact unclaimed-again stream entry. The ledger holds the deterministic client order ID, account and environment, credential revision, request, reservation, and disposition. The worker confirms the order attempt in Redis AOF and commits the root digest to the original journal volume before consuming the permit. The adapter sends one request to the authenticated paper or live endpoint. An ambiguous reply permits an exact client-order lookup. A missing or mismatched result keeps the attempt and source held. The existing authenticated lookup can record a verified disposition, including cumulative fills, but cannot clear a source hold or ACK it. The runner still requires its event outcome and checkpoint confirmation before ACK, and native reference ACKs also wait for Redis AOF.

| Operation | Behavior |
|---|---|
| Alpaca paper and live equity limit placement | Native path for cash-funded buys and eligible long sells. A verified open order keeps the account reserved until a later exact lookup records terminal disposition. Existing fill synchronization supplies portfolio updates. |
| Alpaca single cancellation | Denied. It requires a separate attempt bound to the prior native order and verified final disposition, including fills that race the request. |
| Alpaca close and bulk cancellation | Denied. Close lacks an input client order ID. Bulk cancellation lacks a verified set of targets before dispatch. |
| Binance, Dhan and Schwab mutations and Portfolio cancellation | Denied. Each route needs a verified account, request and target identity, and recovery of the exact order, replacement or final fill state. |
| Registered broker reads | Existing read paths remain available, including authenticated Alpaca recovery lookup. |

The cache and market clients must resolve to the same Redis process and logical database. The primary must run Redis 7.4 or newer in standalone mode with healthy AOF and `noeviction`. Both history modes require the original provisioned live journal volume. For installations covered by the implementation at this point in the roadmap, initialization used `LIVE_R15_BOOTSTRAP_REDIS_RUN_ID`. The later enrollment section records the replacement. The existing isolated financial state and native state are mutually exclusive on a target. A missing root, mismatched digest, or lost volume fences the native path. The volume holds a digest and revision, so it detects Redis loss but cannot reconstruct a missing attempt. Keep the original AOF and volume for recovery. The bounded root retains attempts without automatic compaction. Capacity exhaustion, missing evidence, and a left-over prepared record require operator recovery.

R15 remains incomplete for the denied operations, prepared-attempt retirement, and automatic source settlement after recovery. The source implementation does not establish release qualification, partial-fill accounting parity, or crash/restart behavior. No database tables or migrations were added.

### PR #1137 R15 review

- **Activation and R14.** Fixed unsupported Alpaca order settings fail before admission. Managed streaming requires a registered adapter for external requests, including GET and HEAD. Existing registered broker reads and the manual HTTP entry point remain available.
- **Order recovery.** Alpaca Get Order accepts a Client Order ID in the editor. After the provider returns matching order and fill evidence, recovery restores the order-owner aliases using the original retained run and activation. The attempt remains reserved if ownership projection or durable observation cannot be confirmed. Exact lookup can record the order disposition, while the checkpoint and source-ACK gates still govern delivery settlement.
- **Implementation limits.** The native transition reuses the financial Redis key and one-use permit helpers with a mutually exclusive native schema. The isolated intent and recovery implementations have yet to be generalized to native accounts. Alpaca close and cancellations, other broker mutations, and Portfolio cancellation remain outside the implemented path. Prepared attempts, credential rotation, capacity exhaustion, and Redis and journal watermark mismatch still require a recovery procedure. Durable fill settlement and restart qualification remain open.

### PR #1137 native live completion follow-up

| Requirement | Implemented source and remaining limits |
|---|---|
| N1 — Independent orders | Known open orders use separate per-action reservations for USD or the exact sell symbol. Admission checks gross resources against local reservations and checks provider availability separately, so provider holds are considered once. Redis repeats the exact decimal comparison and commits against the exact predecessor. An insufficient or uncertain reservation keeps the event held. The executed portion of a terminal order remains reserved pending independent accounting proof. |
| N2 — Retirement and attribution | Account and environment are retained on owner aliases, and an exact native receipt can restore an expired alias for the original owner and workflow. State size and action count are exported as `coreza_live_financial_root_bytes` and `coreza_live_financial_root_actions` with live timing enabled. Quota backpressure protects evidence. The existing fill store does not independently certify the exact native cumulative accounting and original source retirement required for safe compaction. The 256 KiB limit still applies. |
| N3 — Recovery | Explicit lookup after credential rotation still requires the same authenticated account, mode, owner, and retained order identity. The checkpoint recovery endpoint lists financial actions for the original delivery. An authenticated workflow owner can retire an exact preparation once its original gate is closed, the original pending entry is verified, and the financial record proves no attempt was authorized. A contradictory provider observation freezes the account. Financial recovery leaves the original delivery held when its FULL outcome, checkpoint, or source ACK proof is missing. |
| N4 — Retained-storage crash window | The original volume records a bounded versioned witness before Redis mutation. Recovery can confirm the exact predecessor or successor with a new AOF barrier, then atomically commit the local watermark and remove the witness. It sends no broker request and grants no permit. An unchanged predecessor does not authorize a new attempt on a recovered held delivery. A completed authorization remains potentially sent until exact lookup. Recovery cannot recreate an erased root, reopen an old source after a Redis incarnation change, or bypass checkpoint and ACK guards. |
| N5 — Native provider coverage | Alpaca paper and live support regular-hours whole-share DAY/GTC equity limit orders and individual cancellation of retained native orders. Cancellation binds the exact target to its own durable attempt and requires exact terminal evidence, including cumulative fills. A DELETE response alone does not settle it. Existing market, fractional, crypto, stop, extended-hours, close, and bulk-cancel operations lack a verified reservation or recovery contract in this path. Binance, Dhan, and Schwab mutations still need route-specific contracts. |
| N6/N7 — Concurrency and trusted reads | The common root and single journal witness still serialize writes and broker I/O. The new placement path no longer looks up every prior open order. Registered benign reads and manual HTTP remain available. Arbitrary managed HTTP remains fenced because it has no verified operation contract. |

The existing close route does not accept a client order ID. A bounded deterministic order would need to be an explicit operation with its own contract. Quantity-based market placement has no enforceable maximum execution price in its current request. Bulk cancellation still needs a complete target set whose membership can be verified before sending effects. Keep runner, journal, gate, and RunSync upgrades quiescent while changing native financial record formats. The follow-up adds no tables, migrations, or journal-mode per-event SQL writes. Broker calls, accounting parity, restart, ACK, and sustained operation remain unverified.

### PR #1137 simplified execution safety

| Requirement | Source status |
|---|---|
| S1 — Allocation boundary | The ordinary runner explicitly supplies the broker-managed policy. Native placement uses authenticated account identity and the registered request without reading buying power, margin or available positions to calculate a reservation. The protected allocation path is separate. Existing native reservation records remain immutable and block conflicting placement or close until their obligations clear. |
| S2 — Common authority | Both history modes retain the original event and source proof. Placements, single cancellation and close use the same prepared state, durable possible-dispatch witness and one-use permit. Reusing an action with a different request/account fails before dispatch. Separate known-open actions can coexist. An ambiguous overlapping action keeps its fence. |
| S3 — Alpaca placement, cancel and close | Broker-managed paper and live placement uses the registered market, limit, stop, stop-limit and trailing-stop shapes, including fractional quantity and encoded crypto, short or extended-hours requests where the broker accepts them. Individual cancellation requires a retained exact target. Close uses the existing position DELETE with the original quantity, percentage or full-position request. It sends once and validates the direct receipt. A lost reply keeps the original delivery held with a local intent ID. No provider order ID is inferred. |
| S3 — Remaining provider operations | Bulk Alpaca cancellation remains fenced because the registered collection DELETE cannot bind a complete set of before-dispatch targets. Binance spot, futures and algo routes still need separate authenticated account and order-ID contracts. Dhan has a correlation lookup in its SDK. Coreza's registered adapter still needs native account/receipt validation for that route and for modify/cancel. Schwab placement can lose its only order ID when the response Location is lost, and managed recovery lacks a verified exact-order route. These operations remain unavailable on managed streaming. |
| S4 — Retirement and recovery | After verified source ACK and normal delivery settlement, the same financial root can retire up to 16 terminal, zero-fill broker-managed records for the original reader scope. Redis checks the acknowledgement boundary and outstanding targets before saving a replay fence. Records with fills or other obligations stay protected. Exact same-account lookup, prepared-order retirement and the bounded Redis/journal transition witness remain available. Automatic settlement of held original deliveries still requires a durable outcome, checkpoint and source proof. |
| S5 — Concurrency and S6 — Delivery | Broker placement no longer needs account risk reads. Durable writes and broker effects still share the existing serialization boundary. Registered reads and manual/backtest execution keep their existing paths. No new tables, migrations or per-event journal SQL writes. Production qualification remains open. |

For a normal order, the authenticated adapter submits once after both stores confirm the attempt. A matching open receipt can proceed through the existing outcome, checkpoint and ACK checks. A matching zero-fill rejection records the broker's rejection. A missing or mismatched receipt remains unknown, and a lookup miss grants no retry. Independent broker-managed orders can share an account. Retained Coreza allocations still restrict conflicting operations. After a retained-storage restart, the exact predecessor or successor can be confirmed without recreating a permit. Missing or unrelated evidence remains fenced.

Zero-fill retirement does not eliminate the 256 KiB capacity limit for records with fills, unresolved obligations or many reader generations. The existing fill store does not independently prove terminal native accounting and exact source retirement. The draft keeps those records and preserves quota backpressure until that proof exists. Runtime order acceptance, partial fills, restart, ACK, retirement and sustained capacity have yet to be qualified.

### PR #1137 simplified execution safety review

- **Overlapping closes.** The native authority and the atomic Redis prepare transition keep a second close held while an earlier close on the same authenticated account and normalized symbol remains open. Independent placements and closes for other positions still use their existing guards. The close route accepts a single explicit position segment.
- **Close receipt recovery.** A verified direct close receipt reaches the financial ledger before the owner-cache projection. If a later write fails, the result exposes verified broker identifiers when available and the delivery stays held. Exact authenticated lookup accepts all supported Alpaca client-order ID formats. A lost reply before verification still requires manual recovery.
- **Broker cancellation and Portfolio sync.** Use the Broker node for cancellation. For a supported managed Alpaca order, the Broker node confirms the exact terminal disposition under the existing one-use permit. Route authenticated broker order updates to Portfolio `sync_order_event` to reconcile local order status and fills with the existing ownership and accounting checks. The Alpaca streaming template treats the broker quantity as cumulative. Saved graphs that call Portfolio `cancel_order` need to move that step to a Broker node.
- **Draft blockers.** Bulk Alpaca cancellation, Binance, Dhan and Schwab mutations, retirement of records with fills, recovery of the original held source delivery, and runtime qualification remain open. The PR is stacked on earlier live-history work, including the Supabase baseline changes absent from the current `dev` tip. The review fixes add no schema changes.

## 10. Delivery checklist and definition of done

- [ ] A0: Current source and failure-boundary inventory, controlled timing baseline; supported fault model.
- [ ] A1–A3: Bound indicator confirmation, durable/recoverable checkpoint-uncertain disposition, no unsafe source progression, exact financial outcome retained, focused and integration tests green.
- [ ] B1: Native paper account/route contract, stable provider-compatible IDs, exact lookup and independent role qualification.
- [ ] B2: Actual native dispatch connected to verified intent/reservation/one-use attempt; response/unknown durable evidence and provider timing gates.
- [ ] B3: Native read-only reconciliation, prepared-abort late contradiction handling, partial-fill and retirement/recovery evidence.
- [ ] C1: Eligible graph expansion and deterministic, bounded checkpoint/effect behavior; unsupported graphs explicitly denied.
- [ ] C2: Qualified normal activation, isolated owner/account roles, safe cutover/stop/rollback, honest readiness.
- [ ] D1: Independent old/new result and encoded-row parity fixtures and baseline.
- [ ] D2: Verified immutable normal fast path with deep fallback; native journal/archive/readers and OFF/FULL parity; measured benefit or documented no-go.
- [ ] E1: Measure and optimize verified per-event flush where justified.
- [ ] E2: Conditional periodic/replay checkpoint approval, tests and measured benefit **or documented safe deferral**.
- [ ] F: Full relevant parity, fault, security, platform and performance evidence, L5 integration and operator qualification; separately authorized scoped paper rollout; production release decision deferred until all applicable gates pass.

Definition of done: ordinary live execution cannot continue or ACK a required unconfirmed indicator checkpoint merely because workflow computation returned success; eligible protected paper activation uses actual qualified native broker submission and recoverable evidence instead of simulated submission, with no blind duplicate effects; supported graph/state and exact FULL history survive restart/retirement with applicable guards; L3 improvements produce measurable benefit without history/financial semantic drift; L6 advanced checkpointing is qualified or consciously deferred. Every claim must identify actual executed evidence and remaining limitations. Do not mark L1/L3/L6/L8 production-complete solely because source changes merge into dev.


### Native enrollment, lifecycle reconciliation and terminal archive

Setup binds first-time enrollment to the original journal and verifies the
configured Redis target. The first eligible activation initializes with the
existing staged watermark and local AOF confirmation. Legacy installations
require retained matching evidence or explicit pre-R15 adoption. Use the
read-only readiness snapshot in `/health` and the [Setup procedure](../SETUP.md).

Ordinary Alpaca reconciliation uses exact authenticated Get Order by broker
or client ID. A still-open prior close produces a no-dispatch result.
Terminal reconciliation permits a fresh position read and normal one-use
authorization for an independent action. Existing trade updates prioritize
scoped lookups and backend maintenance handles orders with no update.
Portfolio continues to own fill and allocation accounting.

Native schema 4 archives externally verified terminal actions in bounded
batches only when the exact original source ACK, checkpoint and history
settlement are confirmed. Durable indexes support replay fencing, exact
lookup, delivery inspection and owner repair. The migration preserves old
scope fences and pending actions. Existing actions without exact retained
settlement proof, unresolved obligations, and allocation-backed records
remain in the hot root. The archive consumes Redis and AOF capacity.
Paper, crash/restart, partial-fill parity and sustained-capacity qualification
remain pending before live rollout.
