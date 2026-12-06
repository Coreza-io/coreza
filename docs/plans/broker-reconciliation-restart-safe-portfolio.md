# Plan: Broker disconnect reconciliation and restart-safe portfolio execution

**Status:** Proposed — implementation not started  
**Target branch:** `dev`  
**Baseline:** `2cd6568f610bb0d4c2542acb0c807fba6e687c70` (source review, 2026-12-06)  
**Scope:** Coreza backend, market-stream-service, Supabase, Portfolio/broker node contracts and tests.

## 1. Goal and architectural decision

Coreza is a visual trading automation platform, not a broker. Brokers remain authoritative for accepted orders, executions, account positions and balances. Coreza remains authoritative for workflow ownership, strategy capital allocation, strategy-specific positions and workflow state.

Do not introduce a separate institutional OMS, additional microservice, matching engine or replacement for PortfolioManager. Strengthen the existing BrokerExecutor, PortfolioExecutor, PortfolioManager, OrderOwnerRegistry, MarketDataGateway, FillSyncWorker and WorkflowRecoveryService. A small reconciliation coordinator inside the existing backend is justified to orchestrate these components; it must not become a second portfolio engine.

Goals:
- An order accepted by a broker cannot be accidentally resubmitted after an ambiguous response, concurrent retry or restart.
- Broker disconnections do not silently leave strategy positions stale.
- All known missed executions are applied exactly once economically, including partial fills; uncertain state is explicitly surfaced and blocks unsafe submissions.
- A workflow retains its own allocation even when multiple workflows or manual traders share an account.
- Broker-side protective orders, where available and accepted, remain independent of Coreza uptime; protection coverage is verified after recovery.
- Existing workflows and optimized backtests continue to work. Recovery does not depend on users building a special graph.

QuantConnect/LEAN is a conceptual reference for shared transaction semantics and brokerage synchronization, not a requirement to clone its architecture. Paper/live exchange I/O differs from simulated backtest fills by design.

## 2. Current implementation and gaps

Paths below are relative to the repository root. Backend paths abbreviated as B = `coreza-backend/src/`, stream paths as S = `coreza-backend/market-stream-service/src/`.

| Existing component | Current behavior on inspected dev | Required change |
|---|---|---|
| B/simulation/PortfolioManager.ts | In-memory instances keyed by userId and executionId; applyOrderEvent validates scope, tracks order status, cumulative progress and accepted execution identities | Restore durable state and replay without double accounting; retain single accounting implementation |
| B/nodes/executors/PortfolioExecutor.ts | get_position, get_cash, get_open_orders are local reads; sync_order_event processes owned events | Explicit reconciliation and readiness operations; reusable internal ingestion path |
| PortfolioExecutor.brokerSyncState | Backend-only sync_broker_state retrieves Alpaca account, positions and open orders | Do not import account totals into workflow allocation; separate bootstrap/account observation from missed-fill replay |
| B/utils/orderIdempotency.ts | Redis intent with 24-hour TTL; hash includes runId | Stable logical intent across attempts; atomic durable reservation and explicit uncertain state |
| B/nodes/executors/BrokerExecutor.ts | Pre-registers owner, submits broker request, caches success; some custom paths recognize OrderSubmissionUnknownError | Classify ambiguous responses in every side-effecting operation; resolve before retry |
| B/services/OrderOwnerRegistry.ts and S/services/OrderOwnerRegistry.ts | Redis owner indexes with expiry, scoped primarily by source and identifier | Durable broker/account/environment-specific identity and activation attribution |
| S/services/MarketDataGateway.ts | WebSocket reconnection with exponential backoff | Reliable trading-stream connectivity transitions and recovery signal |
| S/services/MarketDataSubscriber.ts | Restores active registrations from Redis | Restoring a subscription must not imply execution readiness |
| B/workflow/StreamingLifecycleAdapter.ts | Subscribes before workflow registration | Enforce startup/reconnect readiness and activation fences |
| B/workers/FillSyncWorker.ts | Redis XREADGROUP with >, Supabase batch upsert and reporting flush | Recover pending entries, persist before ACK; distinguish reporting from authoritative execution |
| B/repositories/LiveFillRepository.ts | Upsert conflict user_id,broker,symbol,fill_id | Review identity collisions across accounts/environments; keep reporting schema compatible |
| B/workers/WorkflowRecoveryService.ts | Can requeue interrupted run with a new runId | Preserve original intent identity; do not replay unsafe side effects |
| B/backtest/simBroker/index.ts and B/backtest/compiled/* | Optimized simulation and VM; separate broker I/O | Share lifecycle/normalization contracts where applicable; preserve hot path |

Related documents: `docs/broker-stream-fill-quantities.md`, `docs/portfolio-execution-id-dedup-plan.md`, `docs/portfolio-calculations.md`, `docs/plans/run-scoped-execution-history.md`. Preserve the distinction between brokerExecutionId and workflow/activation executionId and the existing individual/cumulative quantity semantics.

## 3. Correctness invariants

1. A workflow position is owned by an activation (userId + workflowId + reportingExecutionId/executionId), not by a broker account. A reactivation is not automatically the same economic allocation; use an explicit handoff/recovery policy.
2. Broker identity must include user, provider, stable credential/account identifier, environment, and instrument/market where required. Do not use mutable credential labels alone or expose secrets.
3. Never infer strategy fills from aggregate account quantity changes. Account balance is a risk ceiling or observation, not automatically strategy cash.
4. Every accepted economic fill has a stable broker-native execution identifier (or verified stable broker sequence under the existing contract); no generated run UUID or arbitrary timestamp masquerading as a fill ID.
5. Order acceptance is not order fill. Submission timeout is not rejection. Cancellation request is not cancellation confirmation.
6. No automatic repeat of an ambiguous submission with a new client order ID. A negative lookup is not necessarily proof that the order was never accepted.
7. Recovery must tolerate duplicate, delayed and out-of-order messages, and concurrent workers; missing information fails closed rather than inventing quantity, fees, attribution or cost basis.
8. Protective order management must account for actual confirmed fills, open exit orders, broker restrictions and manual interventions. No guarantee of stop execution price or protection during a broker outage.

## 4. Target flow

```mermaid
flowchart TD
    A[Existing visual workflow] --> B[BrokerExecutor: reserve and submit intent]
    B --> C[Existing broker adapter]
    C --> D[Broker trading stream and REST history]
    D --> E[Owned order event normalization and durable journal]
    E --> F[PortfolioManager.applyOrderEvent]
    F --> G[Existing Portfolio node reads and reporting]
    H[Gateway disconnect / startup / uncertain submit / manual reconcile] --> I[Backend reconciliation coordinator]
    I --> C
    I --> E
    I --> J[Execution readiness gate]
    J --> B
```

The coordinator reuses PortfolioExecutor's accounting path and broker adapters. It does not invoke a user graph to replay fills or trigger strategy signals. Existing Sync Order Update remains supported and idempotent against recovery ingestion. Avoid making both stream ingest and visual node independently apply the same economic event without a shared durable identity.

## 5. Phase 0 — Establish baseline and provider capability matrix (P0)

- [ ] Trace normal live, paper, editor/manual, scheduled, AI/tool and close/cancel order paths. Identify all paths that can cause broker side effects, including conditional orders, retries, transport wrappers and custom operations.
- [ ] Trace activation creation, registration, worker process ownership, Redis topology, deactivation, restart and previous-activation late-fill handling. Establish where authoritative PortfolioManager state currently resides and how to route a replay to that instance.
- [ ] Document Alpaca paper/live, Binance Spot testnet/live, Schwab and Dhan capabilities: client order ID submission/lookup, native execution history, pagination/watermarks, open + terminal orders, account identity, stable fill ID, fees, position/balance snapshots, cancel/replace and native protection. Assess Hyperliquid separately if enabled.
- [ ] Verify provider documentation and sanitized real payloads before implementing each adapter; do not assume all brokers support the same semantics. Keep futures/margin/options accounting disabled where current PortfolioManager rejects these instruments.
- [ ] Record existing integration and performance baselines: compiled VM throughput, broker submission latency, normalized fills, portfolio and reporting tests.

Deliverable: reviewed capability matrix with explicit supported/unsupported recovery modes, no runtime changes. Start full automated recovery with Alpaca paper/cash equities; expand only after acceptance tests.

## 6. Phase 1 — Durable intent, ownership and event identities (P0)

### 6.1 Storage and migration

Inspect existing Supabase schema and RLS before adding migrations. Reuse existing tables where appropriate; suggested additive entities below are logical names, not final schemas:
- order_intents: id, user_id, workflow_id, activation_id, original_logical_invocation_id, broker, account_scope_id, environment, instrument, operation, request fingerprint and non-secret canonical payload, client_order_id, broker_order_id, status, timestamps, attempt metadata, recovery reason. Include cancel/replace targets. Store decimals exactly.
- order_execution_events: durable normalized execution/lifecycle journal with scoped broker order/execution identifiers, quantity/price/fee/fee asset, interpretation, event time, source, ingestion status; reference original intent/activation. A reporting fill row alone is insufficient to replay all state transitions.
- portfolio_checkpoints: versioned activation snapshot including orders, cumulative progress, accepted identities (or durable cursor + unique journal keys), cash, cost basis, positions, fees, pending closed trades, allocation and last applied event.
- broker_reconciliation_state: account/activation readiness, generation/fencing token, last successful cursor, outage timestamp, attempts, reason, last success timestamp.
- Optional outbox table for checkpoint/reporting side effects where needed.

Use server-side transactions or RPC for compare-and-set transitions and atomic reservation. Unique constraints for logical intent identity and provider client IDs within the provider's actual uniqueness scope; unique economic execution IDs within account/environment/instrument/order as required. Allow nullable broker ID until known. Add indexes for unresolved intents, active orders, activation replay and account recovery. Enforce tenant isolation/RLS; never expose service role or broker credentials; restrict journal payloads and logs. Preserve historical reporting and backfill only identities provable from existing records; mark legacy ambiguity for operator review.

### 6.2 Order submission

Files: B/utils/orderIdempotency.ts, B/nodes/executors/BrokerExecutor.ts, B/services/OrderOwnerRegistry.ts, S/services/OrderOwnerRegistry.ts, B/utils/workflowWorker.ts, B/workers/WorkflowRecoveryService.ts.

- [ ] Introduce stable logical invocation identity for each intentional order: original trigger/run lineage + node invocation/loop iteration/branch + activation + account scope + canonical request identity. A recovery run has a new attempt/run ID but retains original logical intent. Two legitimate identical orders in separate iterations or signals remain distinct.
- [ ] Reserve order intent durably and atomically before external call. Redis can cache, but not be the sole authority; check-then-set is not sufficient for concurrent submissions.
- [ ] Use one deterministic broker-compatible client ID per intent where supported. Persist owner before submit and enrich with native order/child IDs after acknowledgement. Registering a fill early must not depend on a later HTTP response.
- [ ] Validate and record definite pre-submit failures separately from broker rejection and ambiguous transport failures. Never delete owner mappings for an unresolved request. Disable blind HTTP retries for non-idempotent writes.
- [ ] Model submission states separately from broker lifecycle: RESERVED, SUBMITTING, ACKNOWLEDGED, UNKNOWN, DEFINITELY_NOT_SUBMITTED, REJECTED (verified); lifecycle NEW, PARTIALLY_FILLED, FILLED, CANCEL_PENDING, CANCELED, EXPIRED, REJECTED plus provider-specific mapped states. A partial fill followed by cancel preserves filled quantity. Unknown is a recovery condition, not a synthetic broker status.
- [ ] On timeout, socket reset, uncertain 5xx, or response/persistence failure after possible acceptance, retain intent and return typed ORDER_STATUS_UNKNOWN with safe reference; enqueue reconciliation. Resolve via broker client ID, native ID, executions and history. Only repeat a request when provider guarantees safe retry or non-submission is verified. Unsupported/ambiguous provider paths require manual review.
- [ ] Ensure retries do not regenerate IDs after the current 24-hour Redis TTL; retain durable ownership for open orders and required history, then apply documented retention.

Acceptance: concurrency test submits the same logical intent from two workers and observes one external order; retry with new runId retains the same intent; HTTP response lost after broker acceptance leads to one accepted order; definitive rejection does not turn into phantom exposure.

## 7. Phase 2 — Replayable PortfolioManager and execution journal (P0)

Files: B/simulation/PortfolioManager.ts, B/portfolio/fillAccounting.ts, B/nodes/executors/PortfolioExecutor.ts, B/services/FillEventBus.ts, B/repositories/LiveFillRepository.ts, B/workers/FillSyncWorker.ts.

- [ ] Extract/reuse one typed owned-event ingestion boundary from brokerSyncOrderEvent. Preserve normalized source fields and validation, including native brokerExecutionId and cumulativeFilledQty vs filledQty. Do not replace the portfolio reducer or existing decimal arithmetic.
- [ ] Journal incoming broker order events before relying on them for trading decisions. Ensure REST backfill and WebSocket events use the same economic identity. Source-specific event IDs must map to the same native execution where possible; if they cannot be proven equivalent, flag and reconcile instead of double applying.
- [ ] Prefer broker-native execution history replay in chronological/provider sequence order. For cumulative snapshots, use existing normalizeFill only when prior progress and identity/average/fee semantics are valid. Do not switch cumulative/individual interpretation for an existing order without an explicit compatible conversion; do not manufacture execution IDs or fee values.
- [ ] Add versioned export/restore or deterministic rebuild for the current PortfolioManager; restore cash, initial capital, fill progress, cost basis, open/terminal orders, execution dedup, balances, pending trade aggregation and position scope. Rebuild old activation state for its own late fills; do not silently merge into the latest activation.
- [ ] Define atomic journal/checkpoint progression with an outbox or idempotent projection; handle crashes between journal commit, in-memory apply, checkpoint persistence and reporting write. A durable journal record alone must not cause an unapplied event to be skipped on restart.
- [ ] Serialize apply/replay for the owning activation, using existing worker routing where possible. Add a lease/fencing generation and version checks across processes; stale workers cannot mutate recovered state. Buffer live events during replay, dedup and drain them before ready.
- [ ] Make reporting projection independently retryable. Verify existing live_fills uniqueness is sufficient across paper/live and multiple broker accounts; migrate carefully if not. Closed trade identity must stay deterministic on replay.
- [ ] Improve Redis consumer recovery: XAUTOCLAIM (or compatible XPENDING + XCLAIM), stable/unique worker consumer identity, bounded batches, idle threshold, retry and DLQ metadata, ACK only after durable successful processing. Recover pending streams even if the activation is retired; don't trim unprocessed messages or remove registries prematurely. Retry/DLQ paths must not silently discard economic fills; unresolved account is not READY.

Acceptance: 30/60/100 cumulative fills produce 30/30/40 increments when configured correctly; same execution over socket/REST is applied once; partial fill then cancellation preserves exposure; kill worker before ACK and restart yields same ledger and portfolio; replay matches uninterrupted result to decimal precision.

## 8. Phase 3 — Reconciliation coordinator and readiness gate (P0)

Files: S/services/MarketDataGateway.ts, S/services/MarketDataSubscriber.ts, S/types/marketEvent.ts, S/services/MarketControlHandler.ts, B/workflow/StreamingLifecycleAdapter.ts, B/nodes/executors/BrokerExecutor.ts, B/nodes/executors/PortfolioExecutor.ts. Proposed B/services/BrokerReconciliationService.ts (thin coordinator, not new OMS). Verify actual startup/control paths during Phase 0.

### 8.1 Connectivity and readiness

Track trading/account stream health separately from quote/bar streams, scoped by account/environment. States: INITIALIZING, READY, DEGRADED, RECONCILING, BLOCKED, STOPPED. Initial deployment/restart starts not-ready until relevant subscriptions, durable ownership and baseline/recovery are confirmed. Disconnect or lost heartbeat transitions DEGRADED immediately; reconnect transitions RECONCILING, not READY. A generation counter prevents stale reconnect events making an account ready. Record timestamps and reason codes.

Publish internal scoped connection events (disconnect, authenticated/resubscribed, fatal failure), persist health and enqueue idempotent recovery jobs through existing Redis/BullMQ mechanisms. Avoid fire-and-forget Pub/Sub as the only recovery signal; recover unresolved account scopes at backend/stream startup. Preserve existing subscription backoff and alerting.

Gate all enabled order side-effect paths at the authoritative backend boundary, immediately before dispatch. Refuse new entry/increased-exposure orders for affected scopes while uncertain. Do not indiscriminately block all risk reduction: allow verified scoped cancel/reduce-only protection operations when safely supported and authorized; when actual exposure is unknown, require operator decision instead of guessing quantities. Reads, market-data processing, journaling and recovery remain available. Pending strategy signals are not blindly replayed; reevaluate fresh signals after ready. Manual trading outside Coreza is detected where possible but cannot be prevented by this gate.

### 8.2 Recovery algorithm

1. Acquire account lease/fence and capture outage/replay watermark; put affected activations into RECONCILING.
2. Verify broker session and authenticated trading subscription; buffer new live events. Obtain unresolved intents, previously open order IDs and durable cursors from storage.
3. Query broker for open orders **and terminal/known orders** plus recent executions spanning the last confirmed cursor with overlap, handling pagination/rate limits and history retention. Query unresolved orders by supported native/client IDs. Retrieve actual positions, balances and protective orders as account observations.
4. Attribute executions to original activation through durable owner mapping, including late fills. Unknown/manual orders must be reported separately; never assign by symbol alone. Validate provider event identity and economics.
5. Restore the activation checkpoint and apply unapplied events through the shared PortfolioManager path; preserve existing dedup and execution IDs. Resolve submission outcomes, canceled/expired orders and remaining quantities.
6. Compare account observations with combined managed allocations + explicitly identified unmanaged/external inventory; do not overwrite each workflow with account totals. If aggregate cannot be explained, block affected account/activations and alert. Validate strategy cash vs actual account availability without distributing full account cash to each strategy.
7. Verify accepted protective orders against confirmed owned exposure and existing exit reservations. Check for missing/excess coverage and unsupported configurations; avoid cancel-replace gaps and over-selling.
8. Drain buffered events, repeat catch-up if necessary to close the snapshot/stream race. Require an appropriate provider watermark or bounded converged snapshots plus all relevant events; if consistency cannot be established, remain BLOCKED. Persist successful cursor/checkpoint and transition READY using generation compare-and-set.
9. On error, retry with bounded backoff/jitter and rate-limit awareness; retain unresolved intents and state. Alert operator and expose actionable status. Never mark ready based solely on socket reconnect or open-orders response.

Trigger recovery on startup, reconnect, unknown submission, detected gaps, manual reconciliation, and a configurable low-frequency periodic safety check. Coalesce triggers per account. A healthy stream should not require REST polling every bar; preserve low-latency submission and avoid account-wide refreshes on every Get Position.

### 8.3 Concrete scenario

Order A: buy 100. First 40 filled and applied. Socket disconnects; broker fills 35 more; remaining 25 open. Reconnect fetches 35 missed executions and order snapshot; Portfolio B becomes 75 shares, remaining 25. Duplicate 40 and 35 events do not alter totals. If remaining 25 canceled during outage, local status is canceled with 75 filled and zero executable remainder (retain original minus filled as unfilled quantity if contract uses that definition). Protective coverage is evaluated for 75. If broker returns only position 75 without attributable executions, do not infer missing fills automatically; remain blocked until evidence or explicit audited recovery.

## 9. Phase 4 — Portfolio node / visual workflow integration (P1, not required for automatic safety)

Files: `src/nodes/Portfolio.json`, existing broker/listener JSON definitions, B/nodes/executors/PortfolioExecutor.ts, applicable editor expression/output schema/tests.

Retain Get Position, Get Cash, Get Open Orders, Get Portfolio, Sync Order Update, Register Order, Get Equity, Get Trades, Update MTM and Create Portfolio semantics. Reads remain local; do not quietly change Get Position to account-wide broker REST. Add optional output metadata for readiness/freshness without breaking existing position/cash shapes; use a separate operation if metadata would break expressions.

Proposed operations in broker mode:
| Operation | Inputs | Output/behavior |
|---|---|---|
| Get Sync Status | Current activation/account scope | state, reason, lastSuccessAt, lastEventAt, unresolvedCount, generation |
| Reconcile Broker State | broker, credential, environment (validated against current scope) | requestId, status, affected scope; queues/coalesces coordinator; no direct overwrite |
| Recover Missed Executions | Same scope, optional bounded lookback | Runs the same coordinator, not a second replay implementation; report applied/skipped/unresolved counts, cursor, errors |

Consider combining the last two operations if they are identical in practice. Do not expose old sync_broker_state blindly: it currently imports account observations and supports Alpaca only. Keep bootstrap behavior distinct, require explicit dedicated-account or allocation policy for account import. A user may optionally subscribe to connection/recovery lifecycle events for alerting/visual branching; these events must not trigger normal market-entry branches accidentally. UI should show DEGRADED/RECONCILING/BLOCKED clearly and an actionable error for blocked orders. No new mandatory node or graph migration for existing users.

Example existing exit graph: Market/strategy trigger -> Portfolio Get Position -> If quantity > 0 -> broker Place Order (sell explicit owned quantity less pending exits as appropriate). Avoid account-wide Close Position on shared accounts. Account-wide liquidation should be explicit, separately authorized and clearly labeled. For a dedicated account, the user may intentionally choose account-level operations.

## 10. Phase 5 — Workflow restart/retry hardening (P0)

Files: B/workers/WorkflowRecoveryService.ts, B/utils/workflowWorker.ts, B/workflow/StreamingLifecycleAdapter.ts, worker startup and activation registry.

- [ ] Separate workflow execution recovery from broker order recovery. Restore active registrations, account scope and original activation identity as appropriate; resume only after reconciliation barrier.
- [ ] Do not auto-requeue an order-bearing workflow from the beginning unless each logical side effect is durably known and replay-safe. Preserve original invocation lineage and node side-effect checkpoints. For ambiguous legacy runs, mark interrupted/reconciliation required; never create fresh orders just because a new runId exists.
- [ ] Recover prior activation late fills without contaminating a new activation. Deactivation/stop does not delete ownership or protection tracking for live broker orders; define explicit cancel/leave policy and alert.
- [ ] Broker order already accepted -> return stored acknowledgement/order state, not new submit; unknown -> resolve; definitively never submitted -> follow configured retry policy. Rejections are not automatically replayed.
- [ ] Test full backend + market-stream process restart with Redis retained and with cache loss (Supabase durable ledger retained), worker failover and interrupted activation handoff.

## 11. Phase 6 — Native protection and parity (P1; required before claiming supported live protection)

- [ ] Extend broker capabilities and order payload schema only for supported native bracket/OCO/OTO or conditional orders. Alpaca inspected payload supports stop/stop-limit/trailing stop but does not currently set order_class/take_profit/stop_loss; Schwab inspected payload uses SINGLE; Binance Spot/futures capabilities differ.
- [ ] Test provider rules for partial-fill activation of attached legs, order reservation, price/quantity increments, expiry, market sessions, cancellation/replace behavior, parent/child IDs and simultaneous execution risk. A bracket is not assumed to cover a partially filled parent immediately.
- [ ] Retain application-side If + Sell flexibility with explicit UI/docs that such protection depends on Coreza uptime and connectivity. Do not claim broker-native protection if only a workflow conditional is configured.
- [ ] Use common normalized lifecycle and order request contracts between simulated and real brokers where semantics match; preserve compiled VM, SimBroker's synchronous hot path and backtest cost settings. No DB/Redis/network operations in the per-bar simulation path.
- [ ] Add deterministic broker fixture sequences to test equivalent strategy decisions and portfolio transitions under identical events. Simulate partial/rejected/canceled executions; document unsupported broker-specific behavior rather than fabricate realistic parity. Compare throughput against Phase 0 baseline (target no material regression; quantify in CI/benchmark).

## 12. Test matrix and acceptance criteria

Use existing test conventions under `coreza-backend/tests/`, `coreza-backend/market-stream-service/tests/` and frontend tests. Proposed files: orderIntentRecovery.test.ts, brokerReconciliation.test.ts, portfolioCheckpointReplay.test.ts, fillSyncPendingRecovery.test.ts, tradingReadinessGate.test.ts, workflowRecoveryIdempotency.test.ts, nativeProtectionLifecycle.test.ts, backtestLiveLifecycleParity.test.ts. Extend existing orderOwnershipPersistence, orderFillQuantities, portfolioExecutorGetPosition and portfolioTradeAggregation tests.

| Case | Expected behavior |
|---|---|
| Buy 100; broker fills 40 then 35 offline | 75 owned, 25 open; no new buy |
| Duplicate REST/WS execution | Single economic application |
| Reordered partial/canceled/fill messages | Valid final state; no loss of executed quantity |
| Terminal fill absent from open orders | Found via history or known ID lookup |
| Lost POST response, broker accepts | One intent and order; reconcile |
| Crash before HTTP request vs after submit | Distinguish when evidence supports it; unknown is gated |
| Concurrent retry; changed runId; cache expires | One external order per logical intent |
| Two intentional identical node invocations | Two distinct intents |
| Crash before/after journal apply/checkpoint/ACK | Same reconstructed portfolio and reporting |
| Redis cache/owner index lost | Durable mapping resolves original owner |
| Two workflows 60/40, same AAPL; manual holdings | 40-share exit stays scoped; no 100-share import |
| Existing pending sell / bracket child | No duplicate or excessive sell; protection status correct |
| Same broker order IDs across account/env | No cross-account contamination |
| Retired activation receives late execution | Original activation attribution; no new activation corruption |
| Missing stable execution ID, incomplete history or FX/fees | Explicit unresolved state, no fabricated accounting |
| API 429, pagination, disconnect during replay | Retry safely; not-ready until complete |
| Recovery event racing fresh live events | Dedup, fence, drain before READY |
| Manual/editor/AI/scheduled side-effect paths | Same applicable readiness and idempotency rules |
| Backtest with identical simulated event sequence | Equivalent supported lifecycle/accounting; no broker I/O |

Fault injection must use deterministic fake brokers and process/Redis/Supabase integration where available. Then Alpaca paper smoke tests with controlled orders and intentionally interrupted stream/worker, including an actual partial-fill fixture where the provider cannot reliably produce one on demand. No real-money trading for validation. Test every supported broker separately before enabling automatic live recovery.

Release gates: all targeted tests pass; existing test suite passes; no duplicate orders/incorrect accounting in fault cases; no READY on unresolved exposure; durable recovery survives process restart; owner/account isolation proven; reporting agrees with ledger; p95 submission/recovery metrics measured and documented; backtest performance preserved.

## 13. Observability, rollout and rollback

Add structured logs and metrics using existing infrastructure: scoped readiness, disconnect duration, reconciliation latency/status, unresolved order counts/age, intent duplicate suppression, orphan events, pending Redis entries/oldest age, replay counts, mismatch/protection alerts, checkpoint lag. No secrets, account tokens or unnecessary raw request payloads. Include correlation IDs that distinguish original intent, attempt, activation and native execution.

Rollout: additive database migrations -> shadow reconciliation (read-only, report differences, no account imports or order changes) -> enable durable intent/journal for Alpaca paper -> enforce readiness/recovery for tested scopes -> validate Alpaca live capability with documented operator controls, then Binance Spot and other brokers individually. Feature flags are server-side and per broker/account/environment; disabled/unsupported recovery must be visible, not advertised as safe. Never allow a flag to silently bypass unresolved-order blocking for an already-managed account.

Rollback: stop new entry orders for affected scopes, retain durable journal and ownership, drain queues, reconcile outstanding orders with broker, revert application code only after compatibility check. Do not drop ledger/checkpoints or delete native protective orders during rollback. Provide operator runbook for unresolved intent, unexplained account position, missing execution history, dead-lettered fill and manually verified recovery; record actor, timestamp and evidence for any override.

## 14. Delivery order and definition of done

1. P0 baseline/capability audit and storage contracts.
2. P0 durable intents, unknown submission handling and owner persistence; disable unsafe automatic retries early.
3. P0 journal/checkpoint, reliable fill transport and replay.
4. P0 startup/reconnect coordinator, readiness gate and workflow restart hardening.
5. P1 optional Portfolio operations/status UI and documentation; users can add recovery/alert branches but safety is not graph-dependent.
6. P1 broker-specific native protection, parity tests and staged enablement.

Phases 1–4 are interdependent and must be released as a safe vertical slice for an enabled provider, not advertised individually as complete crash recovery. Existing broker/API behavior for non-trading reads and the backtest VM should remain compatible. No new microservice, no mandatory OMS node, no rewrite of PortfolioManager accounting.

Definition of done: a workflow can submit an order, be partially filled, disconnect, restart, recover all attributable executions, preserve its allocated position and open/protective orders, and resume trading only after confirmed reconciliation — without manual graph changes, duplicated broker orders, double-counted fills or account-wide position overwrite. Where provider evidence is insufficient, the correct result is a visible blocked state, not a guessed recovery.

Implementation PRs should link to this plan, record actual migrations and contracts selected, include provider capability evidence and test results, and update the checklist as work is completed.
