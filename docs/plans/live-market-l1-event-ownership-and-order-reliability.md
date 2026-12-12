# Live market L1 — event identity, ownership, OMS and durable acknowledgement

**Status:** proposed implementation plan; documentation only.
**Target:** dev. **Immediate next implementation:** L1A (identity and fenced event admission); L1B and L1C follow as dependent PRs.
**Parent:** [Live market-data workflow performance and reliability](live-market-data-workflow-performance-and-reliability.md), sections 5 and 13. **Related:** [L0 follow-up performance fixes](live-market-l0-follow-up-performance-fixes.md).
**Scope:** event-driven live/paper market-data strategy runners and their order/fill effects. Do not change manual/editor, scheduled/BullMQ or backtest behavior. Reopen sources and pin the dev SHA before each implementation PR. No real-money validation, deployment, schema migration, paid infrastructure or runtime behavior change is authorized by this documentation commit.

## 1. Why L1 now

PRs #1037 and #1040 delivered L0 instrumentation; #1040 is merged. #1039 restored live indicator initialization. Keep LOG_LEVEL as the common logging/timing switch, with silent as normal operation. Clock verification remains its existing opt-in. Critical claims, state transitions, reconciliation and operator-visible failures must work with logging silent; diagnostic metrics are not the recovery ledger.

The supplied before/after metric ZIPs from Dec 12, 2026 were rechecked using cumulative counter/sum deltas and capture process-start metadata. These are initial single-workflow/light-load Binance testnet observations, not production acceptance or exactly-once evidence.

| Observation | L0 v1 | L0 v2 |
|---|---:|---:|
| Capture duration (backend) | 755.436 s | 517.901 s |
| Runner executions (successful / total) | 31/32 | 20/20 |
| Successful order operation observations | 8 | 6 |
| Run create / terminal write / ACK successes | 32/32/32 | 20/20/20 |
| Accepted cross-clock observations | 0/176 | 111/112 (99.11%) |
| Mean gateway/eligible-bar to order-intent selection | unavailable | 9.67 ms (6 samples) |
| Mean submitted-bar runner cycle | 804.30 ms | 668.88 ms |
| Mean Binance close metadata / account / submission HTTP | 330.41 / 204.70 / 429.27 ms | 270.46 / 301.26 / 295.52 ms |

L0 v2 backend and market each recorded 17 healthy probe increments. No restart between before/after captures (matching reported process starts). Counts do not prove event identity, history durability, no loss upstream, or fill correctness. Cross-clock values are approximate; API latency varied between tests. Save the private original ZIPs and commit/config/hardware context separately; do not publish private logs in the repository. Remaining L0 repeat/load, OFF/ON overhead and exact manifest reconciliation continue independently, not blockers to designing/implementing L1. Metadata caching is a separate optimization; no caching of authoritative order balances or alteration of broker request sequences in L1A.

## 2. Reviewed source and concrete gaps

| Source (dev) | Current behavior / implication |
|---|---|
| `coreza-backend/src/services/WorkflowRunner.ts` | randomUUID per event; XAUTOCLAIM, serial execution, existing variable event ID streamKey:messageId; false run-create response can proceed; terminal write failure still reaches ACK; stop scans execution keys. Stable identity alone does not make replay safe. |
| `coreza-backend/src/services/workflowRunnerManager.ts` | process-local runners/transitions maps; existing variable-dependent NX interruption marker and fail-closed restart rule; activation snapshot lookup. Local serialization is not distributed owner fencing. |
| `coreza-backend/src/repositories/LiveStrategiesRepository.ts` | claim_reporting_activation, complete/stop RPCs and workflow_versions snapshots; reuse proven lifecycle contracts, do not confuse reporting claim with fenced event ownership. |
| `coreza-backend/src/variables/ActivationRegistry.ts` | bounded queue Redis transport for single-use markers, not a state checkpoint or event ledger. Preserve existing variable interruption policy until exact recovery is proven. |
| `coreza-backend/market-stream-service/src/services/MarketDataSubscriber.ts` | strategy stream keyed by user/workflow, XADD MAXLEN ~1000 on cache Redis, optional _timing metadata; stream generation/activation provenance must be independent of LOG. Backend dedicated stream uses queue Redis: verify both address the same logical stream. Trimming can remove unprocessed entries. |
| `coreza-backend/src/utils/orderIdempotency.ts` | 24h cache, run ID in hash, separate read and pending write, limited parameter identity, reverse mapping; not atomic claim/durable ledger. |
| `coreza-backend/src/nodes/executors/BrokerExecutor.ts` | cached intent before submission, owner pre-registration on supported paths, unknown handling on selected paths, existing manual fallback. Audit all order routes; do not assume all brokers handle ambiguity alike. |
| `coreza-backend/src/workers/FillSyncWorker.ts`, PortfolioManager, owner registry | existing fill persistence, scoped accounting and execution-ID dedup (#937); verify restart, lifecycle, early/late fill and reservation contracts rather than replacing proven accounting. |
| `coreza-backend/src/utils/redisRunStorage.ts` | checked terminal writes but run TTL 86400, pending LTRIM 10000 and non-atomic pipeline. |
| `coreza-backend/src/workers/RunSyncService.ts` | batch 500/user, periodic SQL upsert, cleanup/registry removal; check fairness, byte caps, exact version deletion and ambiguous success. |
| `coreza-backend/src/engine/indicatorStateManager.ts` | dirty keys may clear after partial pipeline failure. Recoverable checkpoint is a prerequisite to replay/ACK, not a timing observation. |

These are code-level hazards, not evidence a real duplicate or history loss occurred. Existing #936 Binance close unknown handling and #937 fill dedup are foundations, not full OMS. Audit Portfolio direct broker/AI/child-workflow and any other order-bearing paths before enabling a protected activation.

## 3. Proposed architecture and invariants

```mermaid
flowchart TD
  P[Market producer: activation and stream generation] --> S[Redis source stream]
  S --> C[Durable event claim and fenced owner]
  C --> D[Dynamic engine and exact state revision]
  D --> I[Durable order intent and reservation]
  I --> B[Broker submit once per authorized attempt]
  B --> R[Broker and fill reconciliation]
  D --> H[Durable outcome checkpoint and history obligation]
  R --> H
  H --> A[Source ACK]
  H --> W[Independent history publication]
  C --> Q[Pause or recover by durable identity]
```

The diagram is logical, not a requirement to wait for final fill before ACK. Required sequence: durable admission before strategy effects; exact order intent/reservation before external dispatch; outcome plus recoverable state and history obligation before ACK; unresolved external effects remain fenced/reconcilable. No remote history publication on the hot path solely for debugging. Maintain ordering within activation/state domain; account reservation authority spans workflows. No mid-event fallback or blind replay. Never infer order success from workflow success. Distinguish source delivery, event execution, broker order lifecycle, and history publication.

## 4. L1A — deterministic event identity and durable owner (implement first)

### A0 — design decision and contract (first PR or first reviewable slice)

Choose the supported failure model explicitly: process crash, Redis restart, primary failover and host/disk loss are different. Review actual Redis persistence/replication and eviction configuration, Supabase transaction/RPC capabilities, installer and existing reporting claims. Candidate authority A: durable transactional PostgreSQL/Supabase ledger with conditional RPCs and owner fencing; candidate B: Redis same-slot atomic ledger only with demonstrated durability/failover/no-eviction and bounded retention. Prefer transactional authority for cross-workflow account reservations unless a measured alternative meets the same contract. Benchmark RTT and contention; do not assume Redis command success is durable. Document chosen authority, migration, RLS/service-role access, topology, failover and recovery; obtain approval before introducing new schema/dependency or applying migration. Do not pretend queue Redis, cache Redis, SQL and broker can commit atomically across systems.

Design versioned identity helpers, source envelope, state transitions, fault fixtures and interfaces without changing existing live behavior. New modules may live under `coreza-backend/src/live/` (proposed names only), with shared source-envelope contract in the independently packaged market service and compatibility fixtures. Use current tenant authorization and existing UUID column contracts.

### A1 — identity, generation, pinned activation

- Require non-empty owned activation ID for the protected live path; pin graph version and variable revision/checkpoint. Bind source stream to authenticated user, workflow, activation and durable stream generation. Generate generation when stream lifecycle is created/recreated, not per gateway restart, process, reconnect or event. A broker gateway's existing debug timing generation is not a durable source generation.
- Add versioned mandatory provenance independent of LOG to the producer delivery envelope/registration. Verify against durable activation and source binding; old or malformed provenance cannot silently become a fresh activation event. Define explicit quarantine/stale disposition. Editor listeners retain their existing delivery identity. If rolling transition cannot establish provenance for old pending entries, drain/stop and reconcile them before cutover; never relabel them.
- Canonical length-delimited tuple or canonical typed encoding (no ambiguous string join): identity version, authenticated tenant, workflow, activation, stream generation/key, Redis entry ID. Hash with domain separation; derive deterministic UUID (e.g. namespace UUIDv5) for existing run UUID fields, retaining full event identity/digest and collision/conflict detection. Stable across reclaim, process restart, logging toggle and same-activation takeover. Distinct tenant/workflow/activation/generation/entry must remain distinct. Payload digest and pinned revision are conflict guards, not reasons to create a second run for the same event. Store bounded normalized metadata, redact secrets.
- Broker upstream event identity is a separate provider-specific concern: use verified stable source IDs when supplied, with feed/account/symbol/event-kind scopes and reconnect semantics; no payload-equality or timestamp-only trade dedup. Redis redelivery protection does not prove upstream dedup or lossless Pub/Sub.
- Maintain compatibility with variable event CAS and history/report links; explicitly migrate/version the variable event identity contract if necessary. Preserve legitimate repeated node invocations via deterministic logical invocation identity, not run UUID alone. Test same event identity with mismatched payload/revision as conflict, not retry.
- Establish source retention/admission coverage. Existing MAXLEN ~1000 can trim unread/pending events; design safe watermark/retention and bounded overflow pause/alert. Detect missing pending IDs from XAUTOCLAIM deleted IDs and stream gaps when evidence allows. Do not turn off trim without capacity policy; protected path cannot claim lossless delivery unless bounded producer handoff and pre-admission loss semantics are addressed. No silent coalescing.

### A2 — owner and atomic event claim

Persist activation ownership as tenant/workflow/activation/generation, owner instance UUID, monotonically increasing fencing token, lease expiry in authority time and lifecycle state. Claim/renew/release/takeover are conditional on expected owner token and current activation. Never reuse a token or reset fence with Redis expiry. Reporting activation remains the authoritative graph/lifecycle binding; map it to the owner record and validate on start, reconnect, stop and takeover.

Event ledger minimum fields: event ID/full digest, run UUID, source key/generation/entry ID, activation/version/variable revision, payload digest or recoverable durable input reference, state, owner token, timestamps, state revision/checkpoint ref, history obligation ref, disposition and reconciliation marker. Unique event and run constraints; separate immutable identity from mutable owner/state. No credentials or raw secret payloads. Retain dedup tombstone through source redelivery and reconciliation horizon; do not expire nonterminal/unknown records.

Proposed interfaces (names illustrative): acquireOwner, renewOwner, claimEvent, markExecuting, recordDecision, commitOutcome, markAcknowledged, markReconciliationRequired, releaseOwner. Use atomic conditional transition (transaction/RPC or same-slot script with proven authority), not GET then SET. Bounded timeouts and queue capacity. On ambiguous response read authoritative state; inability to prove claim/fence means no new side effects. Old owner must fail transition after takeover. A lease alone does not fence an already sent broker request; L1B handles that case.

Claim dispositions:
| State | Required behavior |
|---|---|
| New, current owner, valid provenance | durable claim then execute only when protected prerequisites enabled |
| Existing claim, other current owner | no execute; observe pending/ownership conflict |
| Terminal outcome and all ACK obligations verified | ACK-only, no engine rerun |
| Claimed/executing after crash, state proven safe and no possible effects | recover exact input/checkpoint only after validated replay contract |
| Executing with possible effects, unknown state, missing checkpoint or revision conflict | fence/pause and reconcile; never blindly rerun |
| Wrong activation/generation or invalid input | bounded durable quarantine/disposition; no execution |
| Authority unavailable or ambiguous claim | stop new admissions; no ACK solely on timeout |

### A3 — integrate runner lifecycle without premature rollout

Wire WorkflowRunnerManager and WorkflowRunner to the versioned identity/ledger contract, with one owner per ordered state domain. Separate stable run ID from activation ID and owner token. Ensure trigger preloads, child context, persistent variable CAS, history and future order action IDs receive correct immutable identity. Preserve existing dynamic execution order and node results; no VM changes.

Introduce only a reviewed temporary rollout selector if needed (default existing behavior); not a new logging flag. Protected path must refuse order-bearing activation until L1B/C integration and validation are ready. A1/A2 may merge as inactive infrastructure and pure isolated fixtures; any early active path requires explicit safety proof. Do not simply swap randomUUID for deterministic UUID in the legacy order cache and execute reclaims, nor change ACK/retry semantics in isolation. Maintain existing variable activation interruption rule for lost RAM; recover only when exact state is proven. Audit lifecycle cleanup: never delete durable ledger, unresolved intent, dedup tombstone or pending history through executionPattern/stop/clear/expiry. Stop admitting, wait/fence in-flight work, preserve uncertainty, reconcile late fills, release ownership only when safe. Recovery-required state visible independent of logging. Old activations stay legacy until drained; no fallback mid-activation.

**L1A deliverables:** architecture decision and schema/store contract (approval required), pure identity/provenance fixtures, owner/claim transition implementation behind safe inactive gate, runner integration contract, stale/reclaim/cleanup policy, operator diagnostics, implementation evidence and rollback runbook. Completion of L1A is not full L1 safety signoff.

## 5. L1B — durable order intent, ownership and reconciliation

Implement after L1A identity contract. Audit every broker and Portfolio/AI/child side-effect route; unsupported paths remain outside protected activation or fail closed before effects. Preserve broker-native order types, financial rounding, fees, partial-fill semantics and existing broker-held stops.

- Action identity: event ID + node ID + deterministic invocation path/ordinal + operation and effect index. Account/environment/credential scope and canonical resolved parameter fingerprint (symbol, side, exact decimal quantity, order type, prices, TIF, etc.). Same action with different fingerprint is conflict, not a second submit. Legitimate multiple identical-quantity orders need different logical ordinals. No secrets in ledger/logs.
- Atomically claim action and reserve workflow-owned available quantity/cash in account-level authority before dispatch. Reserve exact quantity after authoritative metadata/balance/rounding; for percentage/full close, resolve explicit quantity before persisting intent, preserve original requested semantics and fingerprint. Account balance is not workflow ownership: generic account-wide close must not be silently used as owned portfolio exit. Define and approve explicit policy for account-wide operations; otherwise reject unsupported workflow close in protected mode. Test workflows A=60, B=40, B exit max 40, shared pending reservations, partial fills and simultaneous orders. Do not rely on cached account balance.
- Persist immutable broker client ID before dispatch where supported, respecting native length/format/uniqueness; maintain owner association through early fill, broker ID response, late fills and restart. States: intent/reserved, submitting, accepted/open, partially filled, filled, rejected, cancelled, unknown/reconciliation required. Separate event terminal state and order lifecycle. Only a fenced conditional dispatch authorization may issue a request. After intent exists, timeout, disconnect, 5xx, ambiguous response or stale-owner transition becomes unknown unless definite non-submission proven. No automatic resubmit on cache expiry, lookup timeout or generic not-found; verify broker-specific guarantees and eventual consistency.
- Capability matrix for Binance Spot, Alpaca, Schwab, Dhan, Hyperliquid and any supported adapter: client ID support, lookup by client/native ID, open/history/fill queries, ambiguity/error classification, cancel/replace, native stops, account/credential scope, rate limits, duplicate submission semantics. Implement/review adapter-specific behavior with mocks and approved sandbox/paper only. Where reliable lookup is unavailable, pause and surface operator resolution with durable reason. Never claim universal exactly-once external execution.
- FillSyncWorker and existing Portfolio dedup: use unique scoped execution ID or validated sequence, preserve individual versus cumulative interpretation and fees. Persist fill application and reservation release atomically/idempotently or with recoverable ordered protocol. Handle early/late, duplicate, out-of-order, partial, cancel/replace, reject and restart. Rebuild authoritative owned position/reservation before resuming. Audit and reconciliation records retained beyond history/debug retention. Unknown risk-increasing execution pauses; approved protective handling and broker-held protection remain available.
- Preserve manual/scheduled/backtest paths; no real-money requests during tests. Expose order/event recovery status to authorized operator even LOG_LEVEL=silent. No replay of completed side effects.

**Exit:** deterministic action identity, atomic reservation and intent, broker capability matrix, unknown handling, fill recovery and workflow allocation parity verified under crash/failover scenarios. Unsupported cases explicitly fail closed. No L1C ACK/retry rollout until this dependency passes.

## 6. L1C — durable outcome, state and ACK

Implement a checked, fenced protocol for event outcome, recoverable indicator/variable state, durable intent references and immutable FULL history obligation. Use transactional outbox or equivalent durable handoff; cross-store writes are not an atomic commit. ACK predicate must be verifiable on restart. A failed outcome write after a broker effect does not authorize rerun; keep durable reconciliation and recover persistence. For known-invalid input use bounded durable quarantine, avoid retry storms. ACK timeout/0 result: distinguish already acknowledged versus pending via source/ledger inspection; record disposition, never rerun committed effects. Acknowledging an order submission need not wait for full fill.

- Inspect every Redis command result; remove unsafe LTRIM/TTL of unsynced live history in selected path only, replace with byte/count/age budget, durable obligation index and explicit pause/backpressure. Set retention only after verified handoff or authorized disposition, no silent drop or default history downgrade. Protect source unread/pending retention with L1A policy. No reliance on in-memory queue for durable ACK. Keep L5 compressed archive separate.
- Fix indicator dirty flush command/transport failure handling: retain unconfirmed dirty versions, clear only matching acknowledged versions; propagate failure to outcome/checkpoint policy. Per-event durable checkpoint unless exact deterministic recovery with durable input log proven. Variable CAS revision, ownership and side effects cannot be recomputed blindly. Reconciliation may recover state without real broker re-dispatch.
- RunSyncService bounded fair oldest-first work, count/byte limits, owner/generation-aware idempotent SQL upsert by stable run ID/version; ambiguous SQL response must be verified before cleanup. Delete only exact committed version; registry removal atomic/conditional against concurrent enqueue. Preserve pending/failed history until verified publication. Surface backlog age/bytes, quota pressure and missing input. Ensure history reader uses exact graph and stable run ID; L4 graph dedup separate.
- Rollout: drain legacy active work or retain explicit legacy namespace; new protected activations only after migration and L1A/B/C gates. Rollback stops new protected activations, preserves ledger and reader/reconciler for pending ones. Never downgrade active FULL, discard unknown orders or re-enable unsafe retries. No new paid infrastructure without approval.

## 7. Delivery PR sequence

| PR slice | Deliverable | Depends on / activation gate |
|---|---|---|
| L1A-0 | Architecture decision, store/schema contract, identity and state machine interfaces, failure model | Design review; no runtime enablement |
| L1A-1 | Stable event/run ID, durable source generation/provenance, canonical digest, isolated identity fixtures | A0; no order-bearing cutover |
| L1A-2 | Atomic activation owner/event claim, fencing, bounded recovery and runner/manager integration | A1; inactive or isolated non-effecting fixture only |
| L1B-1 | Action identity, atomic intent/reservation and broker dispatch boundary | A2 + approved durable authority |
| L1B-2 | Broker-specific reconciliation, fills, allocation parity, unknown/operator path | B1 |
| L1C-1 | Recoverable checkpoint, durable outcome/history obligation, safe ACK and source retention | A2/B2; gated |
| L1C-2 | Fair bounded RunSync publication, exact cleanup, legacy drain and fault report | C1 |
| L1 exit | Combined paper/fixture fault validation, operational runbook and controlled rollout approval | All slices; no unresolved critical correctness issue |

PRs may be smaller or combined by review, but never activate partial safety semantics. L2 shared pure VM extraction and L3/L4 independent optimization can continue separately, with comparable L0 baseline captured before performance-sensitive change. No enabling order-bearing compiled live path before L1 parity/safety. L5/L6 remain conditional on evidence; L7 may move earlier if contention measured. Do not alter backtest journal path.

## 8. Acceptance and fault matrix

| Scenario | Required result |
|---|---|
| Same stream message replay/reclaim, logging on/off | same run identity, no duplicate committed effects |
| Same Redis ID in new stream generation/activation; distinct symbol/feed events | distinct identity, stale old event quarantined |
| Same event ID with changed digest/version | conflict; no side effects |
| Two runner processes, lease expiry during execution, stale writer | one fenced owner; stale cannot claim/commit; possible broker dispatch reconciled |
| Claim response lost; Redis/authority unavailable; primary failover | verify claim or pause; no unproven admission |
| Crash before intent, after intent, immediately before/after submit, lost response | no blind resubmit; recover only safe state or unknown/reconcile |
| Duplicate/early/late/partial/out-of-order fill, cancel/reject | exact owned quantity/cash/fees, idempotent fill accounting |
| Concurrent workflows sharing broker account/symbol | reservations respect workflow allocation and account constraints |
| Indicator pipeline partial failure, variable revision conflict, restart with missing input | no unsafe ACK/replay; retain recoverable evidence or pause |
| Crash before/after history handoff and ACK; ACK response lost | no acknowledged FULL loss under approved failure model; same run visible once |
| Pending trim, stream recreation, deleted PEL entry, SQL outage/quota | explicit bounded disposition/backpressure; no silent claimed coverage |
| SQL upsert response lost; concurrent sync enqueue/cleanup | verify publication; never delete newer/only copy |
| Stop/restart/reactivate, clear history, legacy rollback | retain unresolved ledger/audit; no stale execution or unsafe fallback |
| Cross-tenant access and forged provenance | rejected before execution; no secret exposure |
| LOG_LEVEL=silent vs debug | identical trading/claim/recovery behavior; optional diagnostics only |

Validation requirements for implementation PRs: focused identity/transition and fault fixtures, mocked/paper broker parity, typecheck/build evidence, exact event/action IDs and order/fill/history reconciliation (not aggregate counters alone), repeated crash boundaries, supported Redis failover topology. User's prior decision to skip build/test validation for instrumentation PR #1040 is not a waiver of trading-safety acceptance for L1. Test requirements here are planned, not performed.

Performance: compare matched L0 fixtures on pinned revisions, same input/order mix, warmed/cold state and topology, instrumentation OFF/ON. At least five repeats per selected case; p50/p95/p99, sustained rate, CPU/RSS, Redis/SQL bytes and RTT, authority claim/intent/commit latency, queue age, unknown/reconciliation rate and history backlog. Parent aspirational p95 local compute <=10 ms, processing excluding external waits <=20 ms where supported; report any justified durability cost instead of weakening guarantees. No threshold based on six broker samples or unverified cross-clock timing. No production readiness claim until tests, failure model, rollout and rollback approved.

## 9. Decisions, limitations and next action

Next implementation is L1A-0/A1: establish identity, source generation and durable ownership contract, pin current dev SHA, review authority/schema with maintainers, and prepare isolated fixtures before any effect-bearing runtime activation. L1A-2 then wires atomic fenced ownership; B/C remain mandatory before enabling protected live trading. Use existing LOG_LEVEL and keep L0 available for benchmark comparisons; no new timing flag.

Open decisions: authority and durability/failover guarantees, database migration and RLS, source generation/retention protocol and cutover, legacy drain, exact recoverable state/input contract, per-broker lookup semantics, account-wide vs workflow-owned close policy, order/audit retention, bounded capacity and operator resolution. No approval inferred for these choices. No runtime code, database, deployment, existing PR or live strategy modified by this plan. No builds, automated tests, fault injection or broker requests performed for this documentation change.
