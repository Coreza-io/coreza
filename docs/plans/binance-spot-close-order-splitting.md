# Binance Spot close order splitting through L1 financial authority

Status: Proposed implementation plan; no implementation, activation or runtime qualification is claimed.
Target: `dev`. Priority: P1 functional correctness. Related: [PR #1147](https://github.com/Coreza-io/coreza/pull/1147), [native broker activation](live-market-l1-native-broker-activation.md).

## 1. Problem and evidence

Binance Spot has free asset balances, not a native position-close operation. Coreza prepares a MARKET SELL for the requested quantity or percentage of the available base asset (default 100%). Symbol-level `LOT_SIZE` and `MARKET_LOT_SIZE` filters come from `/api/v3/exchangeInfo`, while free balance comes from the authenticated `/api/v3/account`. Binance remains authoritative for all order acceptance, including notional and dynamic filters. See [official Spot filters](https://developers.binance.com/en/docs/products/spot/filters#market_lot_size).

The reported debugger case (user-supplied evidence, environment and symbol not independently verified):

| Field | LOT_SIZE | MARKET_LOT_SIZE |
| --- | ---: | ---: |
| minQty | 0.0001 | 0 |
| maxQty | 9000 | 3.06038870 |
| stepSize | 0.0001 | 0 |

Asset precision is 8, calculated quantity is 4. The common increment is 0.0001 and the effective maximum per market order is 3.0603. The existing helper correctly rejects 4 units before a POST. Possible children are 3.0603 and 0.9397; both pass these quantity constraints, not necessarily every Binance filter. For 100 units the same snapshot yields 32 × 3.0603 plus 2.0704 (33 orders), assuming sufficient free balance, unchanged rules and complete fills.

Observed on dev:
- `coreza-backend/src/brokers/binance/closeSpotPosition.ts` (blob `f6d7a7cb3f3d5ffb0dcffa49604f779d72008e24`): validates positive input, available balance, common increment using BigNumber and integer LCM, positive max bounds; zero step is already ignored. `prepareBinanceSpotClose` returns one prepared SELL, and `closeBinanceSpotPosition` submits once.
- PR #1147 extracted the preparation helper and reused it in managed execution without introducing the reported filter check.
- `coreza-backend/src/brokers/managedOrder.ts` (blob `1f78d5cbfea0209720c0a7b0d81b9366071ec4ca`): the managed close path prepares one SELL, then calls the existing native financial authority with the node ID and exact broker body; provider receipt is validated or reconciled by exact identity. Existing native paths and Portfolio must not be bypassed.
- `coreza-backend/src/live/redis/nativeFinancialAuthority.ts` (blob `d080bc92f5e80f5520c53b94869aaeec0f27efc4`): existing dispatch, durable settlement, reconciliation, known-failure and bounded storage contracts must be extended only where necessary. Multiple child actions per logical node invocation are not assumed supported.

## 2. Scope and design decision

Support a full or partial requested Binance Spot close larger than the per-order maximum through sequential independently authorized child orders. Preserve the existing one-order fast path and current saved Broker node fields. A percentage is resolved once against the initial eligible free balance; the target is immutable and is never increased by deposits or unrelated trades. Spot close is account inventory based, not an assertion of a workflow-specific position.

Alternatives: retaining the existing rejection is safe but incomplete; silently clamping to one order is not equivalent to a full close; switching to LIMIT changes execution semantics; parallel orders amplify uncertain exposure. Recommend sequential splitting only through existing L1 authority. Unmanaged/manual execution retains single-order behavior until equivalent durable recovery is available; no silent fallback to ordinary execution.

Non-goals: Binance Futures, other brokers, generic multi-order framework, bulk operations, automatic limit-order substitution, parallel dispatch, new worker, service, database table or second financial ledger. No local buying-power/margin engine or speculative extra account checks on ordinary single-order placement. Do not widen existing activation capability gates.

## 3. Correctness invariants and contracts

- Use decimal strings and existing BigNumber/common-increment logic. The effective maximum is the smallest positive applicable maximum rounded down to the common increment; the effective minimum is the largest applicable minimum rounded up to that increment. Never divide by zero or generate positive quantities from invalid metadata. Retain current available-balance and precision checks. Report invalid/no-feasible quantities or residual dust, rather than round up past target or balance.
- Persist the original target and its proof before any multi-order financial effect. Parent identity is scoped to the existing tenant, workflow/run/activation, event, node invocation and enrolled broker account/environment. Bind symbol, credential version, direction and resolved target. A child identity is deterministic for a parent and ordinal, with existing provider ID length and collision guards. Do not simulate multiple children by changing the node ID or generating random retry IDs.
- Each child has its own exact request, journal witness, durable intent/reservation, single-use dispatch permit, broker order mapping, lifecycle evidence and settlement. Use existing authority and atomic Redis transitions. No network I/O within atomic transitions. An expired owner cannot authorize a new child. Actual external exactly-once execution is not assumed.
- Only permit the next child after the preceding child is conclusively terminal and its cumulative confirmed fill atomically incorporated into parent progress. Duplicate or out-of-order observations must not double count. An ACK or accepted/open order is not a terminal fill. A terminal partial fill may leave a residual; stop on definitive rejection, no progress, cancellation or uncertainty, rather than spin. Do not automatically retry a rejected request.
- Remaining target = original target minus confirmed cumulative child fills. Never exceed the remaining target or currently available free inventory. Refresh rules/free inventory as needed on the multi-order path, including after a wait or recovery; do not silently enlarge the target. A base-asset fee, lock or balance change can cause an incomplete close; report it accurately. Binance remains authoritative for notional, liquidity and other dynamic filters, and no independent risk engine is added.
- Preserve native reconciliation as read-only: it may settle evidence, not send orders. Crash recovery can resume an unattempted next child only under the verified current owner and an eligible active invocation. A workflow stopped/deactivated or with unsupported recovery continuity must not restart or initiate children automatically. Reconcile already dispatched orders even after stop. A not-found lookup alone is not non-dispatch proof.
- Preserve all existing event ACK, checkpoint, journal, archive, replay, ownership, activation and credential scope rules. Neither a single child settlement nor a UI success result acknowledges the parent event while any parent obligation is unresolved. Pending/open child obligations may use the existing bounded lifecycle rather than blocking the event thread indefinitely.
- Keep bounded resource usage (children per parent, time and request budget, safe ledger/archive capacity). Preflight the worst-case bounded representation before enabling submissions; reserve required space under existing authority rather than discovering exhaustion after a financial effect. Preserve capacity for recording an accepted order and recovery. Surface budget exhaustion as an explicit incomplete disposition.

## 4. Ordered implementation tasks

### A — Reproduce and isolate quantity planning (no activation)

Dependencies: none. Likely files: `brokers/binance/closeSpotPosition.ts` and focused backend tests.
- [ ] Add a deterministic failing reproduction for the observed 4-unit case. Separate snapshot/quantity planning from single-order body preparation without changing the existing ordinary and single-order behavior.
- [ ] Calculate the executable child bounds using both filters and asset precision. Plan lazily or with bounded storage; do not allocate an unbounded array. Validate a final residual and distinguish minimum from maximum failures. Preserve precise, sanitized diagnostics (never include credentials).
- [ ] Verify zero step, positive max, non-divisible max, minimum, dust, conflicting bounds, exact decimal arithmetic, invalid metadata, fixed percentage target, and insufficient free balance.

Checkpoint A: focused unit tests and equivalent single-order request body; no multi-order dispatch enabled.

### B — Prove and extend durable identity/progress contract (no activation)

Dependencies: A. Likely modules: `live/redis/nativeFinancialAuthority.ts`, `live/redis/ownershipTransitions.ts`, related existing event ledger, archive and checkpoint readers/writers and tests.
- [ ] Trace existing node invocation/action identity, native journal, replay guard, settlement, admission and ACK across Redis and archive. Identify the minimal compatible representation of parent and child identity. Establish allowed writer/schema transition and old-reader/downgrade behavior before coding; do not assume repeated `authority.submit(nodeId, ...)` is safe.
- [ ] Atomically bind parent target and authorize the next distinct child only when predecessor terminal evidence/progress and ownership are valid. Preserve child request identity across restart, reject duplicates, stale owners, conflicting body/credential/route and target overrun.
- [ ] Demonstrate capacity under the existing ledger limit (including the previously reported 256 KiB pressure), preflight/reservation, bounded retention and compaction without losing recovery evidence. If current representation cannot fit the intended scope, stop and resolve capacity first; do not waive the limit or discard financial history.
- [ ] Verify all affected writer/reader, archive, exact lookup, stop retirement, checkpoint and event ACK paths with isolated Redis tests; audit backward compatibility. No live cutover yet.

Checkpoint B: actual atomic transitions and recovery tests pass, not just types or mock receipts. No unsupported writer can mutate the new format. If the minimal extension is not feasible, keep current reject behavior and revise design.

### C — Integrate managed sequential close

Dependencies: B. Likely modules: `brokers/managedOrder.ts`, `brokers/binance/closeSpotPosition.ts`, existing native maintenance/reconciliation paths and focused tests.
- [ ] Preserve the normal one-order fast path. For a split, persist parent target before dispatch, prepare the next child within current bounds, authorize through L1, submit once, and incorporate validated terminal execution. Do not call ordinary close to send child orders.
- [ ] On timeout, unknown reply, Redis failure, owner loss, credential change, stop, rejection, insufficient balance, invalid refreshed rules, non-executable dust or resource exhaustion, stop initiating children and retain exact progress/obligations. Confirmed terminal partial fills may advance only within remaining target and budget.
- [ ] Recover using existing authenticated exact provider lookup and journal/maintenance path. Reconcile a dispatched child before any eligible continuation; do not re-evaluate the original percentage or resubmit an ambiguous order.
- [ ] Preserve other broker operations, warmup restrictions, native capability gates and no additional routine single-order network overhead.

Checkpoint C: mock transport and isolated Redis integration demonstrate exact 4-unit close, partial fill, accepted-then-crash, timeout and no duplicate. Not production qualified.

### D — Result, Portfolio and reporting compatibility

Dependencies: C. Likely modules: existing broker result contracts, `nodes/executors/PortfolioExecutor.ts`, owner registry/archive readers, UI consumers only if required.
- [ ] Keep saved node schema unchanged. Preserve ordinary one-order output contract. Define a compatible aggregate split result (requested, executed, remaining, number of submitted/terminal children and explicit completed/partial/blocked disposition) with decimal strings; keep per-order evidence and actual broker order identities. Do not report full success with an unsold residual or unknown child. No fabricated fill.
- [ ] Attribute and deduplicate every child fill and fee against the existing protected workflow/account identity, with total financial values equal to the individual confirmed broker observations. Ensure archive/reporting, stop and restart can reconstruct progress; avoid double attribution from market stream and REST.
- [ ] Check existing downstream node-output consumers, Portfolio, workflow history, backtest/paper/live parity of applicable contracts and unchanged unsupported paths. If an output compatibility break is unavoidable, document it and request approval before changing the contract.

### E — Qualification, rollout and rollback

Dependencies: D. Use repository test/build scripts verified at implementation time; run relevant backend Jest, TypeScript, module-boundary validation, isolated Redis scripts and applicable integration tests. Record baseline failures separately. No production writes or real trades as part of this plan.
- [ ] Run explicit fault tests: crash before prepare/permit/POST, crash after provider acceptance but before journal/outcome/ACK, duplicate stream delivery, out-of-order evidence, stale worker, Redis restart under qualified durability assumptions, stop/deactivation, changed credential, changed filters, balance movement, rejected/no-progress and resource exhaustion. Redis storage loss/failover is not automatically covered by process-crash recovery.
- [ ] Qualify Binance Spot testnet only with separate approval for broker calls. Verify per-order exchange constraints, fill/fee aggregation, exact lookup after crash, no duplicate orders, bounded storage and expected latency. The maximum child count/time budget must be justified by evidence; the 33-order example is a planning fixture, not an unconditional production promise.
- [ ] Keep new multi-order capability disabled until all required gates pass. Pilot scope explicitly; monitor blocked/partial operations, reconciliation age, budget/capacity and latency without sensitive payloads. Rollback disables new split admissions while retaining readers and reconciliation for existing children. Never downgrade an incompatible writer or erase obligations; use forward repair where required.

## 5. Requirement-to-task verification

| Requirement | Current state | Task / acceptance evidence |
| --- | --- | --- |
| Correct exchange rules and decimal rounding | Implemented for single order; observed by source review | A: reproduce exact filter case, boundaries and invalid metadata |
| Full close larger than per-order cap | Missing | A/C: 4 = 3.0603 + 0.9397; 100 fixture = 33 under stated assumptions/bounds |
| Parent/child durable identity and exact dispatch | Existing single-action authority; split contract unverified | B: atomic identity, fencing, replay and capacity tests |
| Crash/partial-fill recovery | Existing native exact lookup; split progress unverified | B/C/E: accepted-before-crash recovery, duplicate observations, no excess sell |
| Portfolio and result correctness | Existing per-order result/owner mapping; aggregate split missing | D: exact child attribution, fees and residual reporting |
| Single order and other broker parity | Existing paths; regression evidence pending | A/C/D/E: same requests, existing tests and capability gate checks |
| Production qualification | Not established | E: approved testnet evidence and separate rollout approval |

## 6. Merge gates and open decisions

- [ ] Exact durable parent/child representation, writer compatibility, event ACK and archive contracts reviewed against latest dev.
- [ ] Existing ledger capacity pressure resolved or bounded with demonstrated reservation/recovery headroom.
- [ ] Single-order behavior, unmanaged rejection, other brokers and existing node schema unchanged.
- [ ] Correct quantities and aggregate results for full, partial, dust and stopped closes.
- [ ] All fault scenarios preserve exact broker evidence, no duplicate or excess sale, and no dispatch on unknown status.
- [ ] Focused tests, build/typecheck, module boundaries and isolated Redis verification recorded; testnet qualification separately authorized and evidenced before activation.
- [ ] Rollout/rollback and support instructions reviewed; no premature production claim.

Open decisions for implementation review: exact parent/child layout and schema compatibility, how the event invocation may safely resume under current lifecycle rules, measured child/time/capacity bounds, and result compatibility. Do not infer approval of any breaking change from this plan. If any invariant cannot be satisfied, retain the current safe rejection rather than bypass L1.

This document is a planning artifact. Findings are static source observations and user-provided debugger evidence; no build, tests, Redis script execution, broker requests, trade or deployment was run during planning.
