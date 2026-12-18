# L1 — Activate protected live execution with native brokers

Status: proposed implementation plan (2026-12-18). Documentation only; no execution path is enabled by this commit.

## 1. Goal and scope

Complete the existing L1/F8/F9/T4 architecture so a normally activated Coreza strategy can submit real broker orders through the protected execution path, recover an interrupted order without blindly submitting another, and resume or explicitly fence the strategy under verified ownership.

Use **Alpaca first**, paper first and then explicitly authorized live trading. Start with the smallest supported financial graph and order subset; expand graph admission and broker coverage incrementally. This is an integration and qualification effort, not a new OMS or execution architecture. Do not change strategy semantics, order quantities, risk policy or existing broker behavior to make the new path pass tests.

The existing protected mechanisms are necessary foundations, not proof that ordinary live broker execution is protected today. Existing user activations must continue on their current path until a qualified, explicitly selected cutover. Never advertise unsupported broker operations as protected.

## 2. Current dev evidence and actual gaps

The following merged PRs establish the protected foundations: [#1088](https://github.com/Coreza-io/coreza/pull/1088) ownership, [#1089](https://github.com/Coreza-io/coreza/pull/1089) admission, [#1090](https://github.com/Coreza-io/coreza/pull/1090) ordered source recovery, [#1091](https://github.com/Coreza-io/coreza/pull/1091) order intents, [#1092](https://github.com/Coreza-io/coreza/pull/1092) reconciliation, [#1093](https://github.com/Coreza-io/coreza/pull/1093) source coverage/history, [#1094](https://github.com/Coreza-io/coreza/pull/1094) checkpoints, [#1095](https://github.com/Coreza-io/coreza/pull/1095) outcome recovery, [#1096](https://github.com/Coreza-io/coreza/pull/1096) F8 financial authority, [#1097](https://github.com/Coreza-io/coreza/pull/1097) isolated financial timing and [#1098](https://github.com/Coreza-io/coreza/pull/1098) protected Portfolio projection.

| Existing source (paths relative to `coreza-backend/src/`) | What remains |
| --- | --- |
| `live/eventIdentity.ts`, `live/orderIdentity.ts` | Reuse deterministic event/run/action and canonical fingerprint. Map action identity to a stable broker-compatible client ID, not a new random run-derived ID. |
| `live/redis/orderIntentState.ts` | Enrollment accepts synthetic/isolated accounts and generates a synthetic client ID; the finite request/allocation model supports explicit spot GTC limit orders. Qualify a narrow native account and request contract. |
| `live/redis/redisOwnershipAuthority.ts` | Durable prepare, authorization, one-use permit, witness, ownership, outcome and recovery exist. Its financial execution currently returns `simulated_submission` after permit consumption. Actual dispatch/response evidence and safe native reconciliation must be connected. |
| `nodes/executors/BrokerExecutor.ts`, `brokers/alpaca/http/operations.ts` | Ordinary execution derives its own idempotency ID from a run ID; protected execution is an injected synthetic callback. Existing Alpaca place-order adapter already sends the provided idempotency key as client_order_id. Existing get_order operation requires broker order ID. |
| `workers/RunSyncService.ts`, `live/redis/orderRecovery.ts`, `portfolio/`, `simulation/PortfolioManager.ts` | Protected financial recovery uses trusted fixture observations, not an authenticated real provider observation source. Connect native order/fill evidence without double applying fills or inventing settlement. |
| `live/protectedOutcomeWorkflow.ts`, `services/workflowRunnerManager.ts` | Financial graph admission currently requires one streaming trigger and one terminal Broker node with constrained fields. Ordinary activation constructs WorkflowRunner; protected initialization/step/recovery are explicit isolated entry points. |
| `services/WorkflowRunner.ts`, `index.ts` | Ordinary market-stream execution has fail-closed safeguards but still generates random run IDs; startup starts normal RunSync without protected approval configuration. Do not misrepresent ordinary restart as native protected recovery. |

Read the current [parent reliability plan](live-market-data-workflow-performance-and-reliability.md), [broker reconciliation plan](broker-reconciliation-restart-safe-portfolio.md), [F8 financial authority](live-market-l1c-f8-financial-execution-authority.md), [F8 completion follow-up](live-market-l1c-f8-pr1096-completion-plan.md) and latest merged PR limitations before implementing. This plan adds the integration sequence; it does not waive their evidence, retention, timing or qualification gates. Recheck current dev and adjacent repository rules before editing. Do not discard retained enrollment/financial records or simplify their readers without an authorized inventory and migration/disposition.

## 3. Target execution path

```text
market source -> existing fenced admission / stable event identity
              -> existing WorkflowEngine with approved graph and state
              -> existing financial authority (intent + reservation)
              -> durable one-use dispatch attempt + owner fence
              -> existing Alpaca adapter (stable client_order_id)
              -> durable accepted / rejected / unknown evidence
              -> existing RunSync recovery + Portfolio/fill projection
              -> existing outcome/checkpoint + independent ACK
```

Reconciliation is an independent capability; it cannot send orders. A pending order does not require blocking the event thread until final fill. Persist acceptance and the remaining order/fill obligations under the existing outcome contract. If the current finite profile cannot represent an accepted/open or partially filled order with later settlement, extend that contract first; do not treat a simulated response, HTTP failure, or an ACK as proof that the financial effect completed.

Do not claim universal exactly-once submission. A crash between durable authorization and HTTP response creates an ambiguous external effect that must be reconciled or explicitly blocked.

## 4. Implementation phases

### A — Qualify one native route (T4 foundation)

- Inventory the current Alpaca adapter, account identity, credential scope, paper/live endpoint, request formatting, fees/precision, order classes, supported client ID rules and order/fill status mapping against official provider documentation and paper behavior. Choose a bounded explicit quantity limit-order route compatible with the existing reservation model. Prefer an existing supported spot-equivalent route; if equities require differing accounting or order semantics, qualify those differences rather than pretending they are synthetic spot. Define the supported asset/session/TIF/rounding cases in a capability matrix.
- Extend the existing enrollment and request codecs additively for the selected adapter/version and independently verified physical account/environment. Bind credentials to the authorized account using existing resolution; verify opening cash, positions, cost basis, outstanding orders/external commitments and allocation ownership. Use exclusive enrolled account scope for initial qualification; reject unsupported account sharing, unsupported order types and mismatched environments.
- Reuse stable action ID; derive a deterministic provider-compatible client order ID scoped to account/environment and preserve the exact mapping, canonical request fingerprint and broker order ID. Conflicting reuse is a fence, not a fresh action. Use provider's existing dedup protection where documented; never rely on indefinite uniqueness or lookup availability without evidence.
- Add or expose the Alpaca read operation `GET /v2/orders:by_client_order_id?client_order_id=...` ([official reference](https://docs.alpaca.markets/us/v1.4.2/reference/getorderbyclientorderid)), alongside existing broker-ID retrieval. Keep credentials and request headers out of history, logs and fixtures. Protect against cross-account/environment results.
- Acceptance: deterministic identity survives process death and provider lookup resolves the same paper order. Unsupported requests/accounts never dispatch. Existing ordinary broker and synthetic tests remain unchanged in meaning.

### B — Connect authorized native submission (T4)

- At the existing protected BrokerExecutor/authority boundary, reuse the adapter request/transport; do not call the ordinary order executor with a new run-generated key, double-cache/own an order, or bypass the protected permit. Keep network transport outside atomic Redis transitions. Persist the canonical intent/reservation and exact one-use attempt/witness before HTTP. Revalidate current owner, lease, permit and request at the dispatch boundary, and prevent any delayed/stale worker from obtaining another permit. A request already sent cannot be recalled by a Redis fence.
- Bind the request to the persisted client ID and canonical payload; disable blind automatic POST retries in the protected route. Classify confirmed accepted, provably rejected/no effect and unknown (timeout, disconnected transport, lost/invalid response). Persist broker order ID and outcome evidence or a durable unknown obligation; never release an unknown reservation, mark it successful, remint an ID or assume no order existed from a local exception.
- Preserve existing order ownership and provider WS routing while ensuring protected and ordinary fill handling do not both mutate the same allocation or position. Keep normalized provider payload/result compatibility for the supported graph. Verify exact economics and release only confirmed unused reservations.
- Acceptance: inject kills before intent, after prepare/authorization, before transmission, after broker acceptance before response recording, and after response before outcome. Each logical action has at most one authorized dispatch attempt, matching provider evidence or an explicit unresolved block; no stale owner or retry sends a second request.

### C — Native restart reconciliation and safe disposition

- Replace/extend the trusted fixture observation source with authenticated read-only provider reconciliation under the existing bounded RunSync lifecycle and independent approvals. Query by persisted client ID or broker ID, obtain execution/lifecycle evidence, normalize/deduplicate fills, reconstruct exact cumulative state, and compare account/position/order evidence. Scope all observations to the enrolled route/account/environment. A not-found response or temporarily empty history alone does not prove non-submission; block the action pending sufficient provider confirmation or explicit operator disposition. No automatic resubmit of ambiguous attempts.
- Use the existing financial journal, evidence checks, Portfolio projection and recovery grant; repair already-committed outcomes without resubmitting. Retain holds and pause new risk for unresolved evidence. Deal explicitly with the late contradiction after a previously released prepared-abort receipt (R3 was deferred in #1098); do not activate real broker submission until its safety disposition is implemented and independently tested.
- Complete the existing outcome/ACK contract for native states: only ACK after the exact outcome, recoverable state and financial/history obligations or approved fenced disposition are durable. If ACK is lost, recover the same event identity, never replay external effects. Retain stable identities and evidence until all recovery and archive obligations are satisfied; qualify native financial retention and retirement/stop, which are currently restricted.
- Acceptance: broker-confirmed accepted-but-unrecorded order is recovered after restart without a second submission; partial, terminal, out-of-order and duplicate fill evidence produce one exact projection; unknown/contradictory cases block rather than fabricate success. Repeated recovery, Redis/SQL interruption, stale ownership, stop/restart and lost ACK preserve the same financial result.

### D — F9 graph admission and activation integration

- Route explicitly opted-in, eligible ordinary live-strategy activation to the existing protected initializer, ordered publisher/reader, owner renewal, graph execution, RunSync and cleanup. Wire actual independently verified approvals and lifecycle at normal backend startup; preserve existing canonical graph snapshot/activation reporting and enrollment identities. Reuse immutable graph reference work when available, not a second graph store or engine.
- Start with the existing two-node graph shape for first native adapter qualification. For practical strategy graphs, complete F9 admission of supported control, indicator/state, and broker nodes using deterministic invocation identities and verified state/checkpoints. Keep unsupported graph/operation combinations visibly ineligible. Do not silently route an opted-in protected workflow into the legacy path. Respect existing AGENTS.md variable-lifecycle contracts (lost ordinary variable RAM requires new activation); any additional protected variable/state continuity must be explicitly reconciled with those contracts.
- Keep UI changes minimal: use current workflow activation with a clear opt-in/readiness check and honest status (protected, blocked/recovery required, unsupported). If eligibility fails, reject activation with actionable reason. Do not offer a misleading "protected" toggle that bypasses backend gates. No new user-facing workflow mode or duplicated activation service is needed for the qualified path.
- Acceptance: normal user activation starts a protected eligible paper strategy end-to-end without direct fixture entry points, restores only verified state after failure, prevents dual runners and can stop cleanly or retain an explicit unresolved recovery obligation. Legacy workflows, manual execution and backtests retain current behavior.

### E — Runtime qualification and production cutover

- Run relevant existing Jest regressions (`npm test -- --runInBand tests/live` from coreza-backend) plus targeted broker and financial parity tests; add regression/failure-injection tests before each changed behavior. These tests alone do not replace real isolated Redis/journal/SQL, multi-process ownership and actual Alpaca paper exercises. Record exact commits, config and observed results. Never run live-money fault tests without a separate explicit operator authorization.
- Resolve timing before enabling native dispatch: PR #1097's 120 s synthetic ceiling is not a native provider SLA. Revalidate the existing theoretical 74 s prepared-abort path vs approved 70 s execution budget, separate 16 s ACK allowance and actual provider/journal/SQL delays. Bound event age, requests, renewal, and admission; do not simply extend leases or shorten safety allowances. Test real timing distributions, loss at phase boundaries, backpressure, graceful shutdown, restart, and bounded retention/reclamation beyond cache TTL.
- Require complete source/run/order/fill accounting, opening-to-final cash/position/fees/P&L parity, exact ownership/fencing, supported provider capability and the existing independent V/Q/X/Y and applicable A01–A28 qualification matrix. Verify that ordinary mode has no behavioral or material performance regression. Record remaining limitations, do not infer tests from static review.
- Enable explicitly scoped Alpaca paper activation first, off by default. Monitor blocked actions, order reconciliation age, pending events, ACK, lease/owner state, backlog, order latency and projection mismatch without high-cardinality labels or sensitive payloads. Operator runbook: find exact order, pause workflow on uncertainty, independent disposition, safe restart/stop, disable new protected admissions while retaining recoverable obligations.
- Only after all relevant gates pass, permit a separately opted-in Alpaca live activation on a verified account and authorized graph/operation subset. Cut over at a verified quiescent boundary with no unresolved legacy order/position obligations; do not run two execution paths on the same activation. Rollback stops new admissions, preserves recovery access/readers/retained intents, and never reroutes an in-flight protected action into the legacy path.

## 5. Required failure matrix

| Scenario | Required evidence |
| --- | --- |
| Crash before durable intent | No authorized or dispatched effect; exact event may proceed only under verified state/owner. |
| Crash after prepare before dispatch authorization | No new send until verified prepared-state disposition; exact hold retained or released by proved no-effect closure. |
| Crash after authorization, before/after network send | Treat as potentially submitted; read broker using the same ID. No second dispatch on ambiguity. |
| Broker accepted, Coreza died before result/ACK | Recover original order and fills; no duplicate; outcome and ACK repaired under verified ownership. |
| Response/ACK lost or Redis write uncertain | Verify durable exact identity/state; no blind workflow replay. |
| Two workers, expired lease, process partition | Old owner cannot obtain permit or mutate recovered state; already sent request still reconciled. |
| Broker rejects, partially fills, cancels, late fill or contradiction | Correct retained costs/fees/cash/quantity; verified release only; block unresolved or conflicting evidence. |
| Broker unavailable, wrong credentials/account, lookup absent | No blind retry/new ID, new-risk admission fenced, actionable reason. |
| Recovery itself dies, Redis restarts, TTL/retention pressure, SQL unavailable | Repeated exact recovery safe; no lost identity or unsynced obligation; recoverable evidence retained or admissions paused. |
| Stop/cutover/rollback with pending order, unsupported graph/operation | No concurrent execution or silent legacy fallback; obligations remain recoverable and visible. |

## 6. Simplicity and completion rules

- Reuse the existing WorkflowEngine, BrokerExecutor/adapters, Redis authority/journal, RunSyncService, protected Portfolio/fill settlement and reporting. Add only necessary provider bindings, admission changes and evidence/qualification. No second OMS, new worker, queue, database, paid service, or broad refactor unless a concrete verified gap requires a separately approved design.
- Keep the synthetic fixture path for regression and native dispatch disabled by default until qualified. Preserve existing safety boundaries and data migration/compatibility. Do not remove independent evidence, owner fences, durable intents or accounting checks to make activation easier.
- Merge development changes into dev through scoped PRs with clear evidence, while preserving existing ordinary execution. This plan itself does not activate paper/live trading or authorize any order.
- Definition of done for first protected broker: a normally activated supported Alpaca paper workflow and a documented, separately authorized live rollout path meet all relevant gates above. Demonstrate acceptance by killing Coreza after provider acceptance but before local outcome/ACK, restarting, finding the original order, proving no duplicate, reconciling fills, and independently verifying its final event and workflow disposition. Broader graph/broker/operation capability is a separate incremental qualification; no universal exactly-once claim.
