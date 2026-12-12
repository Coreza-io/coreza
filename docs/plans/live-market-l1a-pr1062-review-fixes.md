# L1A-0 — PR #1062 review remediation plan

> **Historical only (Dec 13, 2026):** PR #1062 is closed unmerged. Do not update or merge that branch. Its review findings remain requirements for the [replacement L1 plan](live-market-l1-redis-first-implementation.md).

**Status:** proposed; documentation only. Target implementation PR: [#1062](https://github.com/Coreza-io/coreza/pull/1062), branch `codex/live-market-l1-reliability`, targeting `dev`. Reviewed head: `6e8e03a81042055575c64a2cbdef180b0e2f18aa`; original base: `1d42db5bb4123ec47a70488f7dd8d53fd061eb85`. PR was open/unmerged when this plan was prepared.
**Parent:** [Revised L1 plan](live-market-l1-event-ownership-and-order-reliability.md). **Reviewed artifacts:** [storage decision](https://github.com/Coreza-io/coreza/blob/6e8e03a81042055575c64a2cbdef180b0e2f18aa/docs/plans/live-market-l1a-storage-decision.md), [event ledger interface](https://github.com/Coreza-io/coreza/blob/6e8e03a81042055575c64a2cbdef180b0e2f18aa/coreza-backend/src/live/eventLedger.ts), [producer envelope](https://github.com/Coreza-io/coreza/blob/6e8e03a81042055575c64a2cbdef180b0e2f18aa/coreza-backend/market-stream-service/src/types/marketEvent.ts).

## 1. Scope and success criteria

Resolve the five findings from review of PR #1062 before declaring L1A-0 complete. The first three are P1 design/contract blockers; the remaining two are P2 architecture/capacity clarifications. The PR is an ADR and type-only contract slice, not the L1 runtime implementation. Re-fetch current PR head and dev, check intervening changes, then update the existing PR branch if still open. If merged in the meantime, prepare a follow-up PR against dev rather than editing the old branch. Do not merge/deploy as part of the fixes.

Keep the existing dynamic runner, Redis Streams, PortfolioManager, FillSyncWorker, asynchronous history sync, manual/editor/scheduled workflows and backtest behavior unchanged. Preserve the v1 identity tuple, SHA-256/UUIDv5 algorithm, canonical payload digest excluding timing, generation-specific provenance, immutable original claim and string bigint fence. Use existing LOG_LEVEL for optional diagnostics; safety contracts independent of logging. No schema migrations, new dependencies, new paid infrastructure, broker calls, actual Redis routing changes or active protected execution in this slice. No actual store implementation, identity codec, periodic reclaim, OMS or ACK runtime changes yet. Separate planned validation from executed evidence.

## 2. F1 (P1) — Conditional storage decision and round-trip budget

### Problem
The ADR selects existing PostgreSQL for admission, fencing, checkpoints and FULL outbox, plus account intent/reservations. Its interfaces could lead to separate remote RPCs for claim, markExecuting, recordDecision, outcome commit, acknowledgement and order authorization. No individual RPC or durable Redis benchmark has been run. L0 v2 observed Redis run-create 1.626 ms, outcome write 3.050 ms, ACK 1.466 ms and asynchronous SQL batch upsert 125.11 ms. The SQL batch number is not a per-RPC measurement. Avoid treating current Redis configuration as durable or using these numbers to infer PostgreSQL is necessarily too slow.

### Required changes in PR #1062
- Recast the ADR as a **provisional enhanced Redis-first implementation decision** for event claims, ownership, outcome/checkpoints and financial intent/reservations. Existing Redis 5 settings are not a proven durable authority; complete the minimum upgrade/readiness gate in [L1A-0V](live-market-l1a-0v-redis-modernization-and-durability-validation.md). PostgreSQL conditional transactions or split event/financial authority with explicit durable handoff are fallback candidates only if Redis fails integrated validation; no mandatory parallel store prototypes or comparison before L1 implementation. Order intents, account reservations and fill application require one authoritative transaction boundary per invariant. Prefer reuse of existing infrastructure, no automatic third service.
- Retain the explicit failure model: zero committed ledger loss for the approved crash/restart scope, no silent fence rollback, fail closed on unverifiable promotion/restore or uncertain broker submission; separately record pre-admission Redis/PubSub loss, host/disk failure and operator recovery limits. Compare actual deployment topology, fsync/WAL/replication/eviction and recovery evidence, not just product capabilities. Do not use an evicting cache or unverified Redis failover as sole authority. If neither candidate meets the approved durability and performance contract, keep protected activations disabled.
- Add a logical transition-to-transaction map and proposed call counts, separating event, order, lease renewal, readback, ACK transport and background publication. Avoid requiring a remote write for every logical method merely because it appears in the interface. Document candidate consolidation as follows; exact counts and store selection require benchmarking.

| Boundary | Proposed minimal atomic operation / ordering |
|---|---|
| Owner acquisition/renewal | Conditional owner/fence/lease; amortize renewal where safe, not per event by default. Every mutation still validates current authority time/fence. |
| Fresh event admission | Verify source, ordered predecessor, original input/digest and immutable claim; may atomically claim and transition to executing with a one-time execution permit. A lost/ambiguous response never grants that permit by readback. If combined, state conservatively records possible execution on timeout. |
| Pure event completion | Combine decision, terminal result, verified checkpoint, watermark and exact history obligation in one conditional commit where all required content is ready. |
| Order preparation/authorization | Persist exact action identity, intent/fingerprint, reservation and client ID before mutation; combine prepared/authorized only if every precondition is met and single-use attempt semantics preserved. Keep a distinct before-dispatch durability barrier and reconcile unknown effects; never move it after HTTP. |
| Post-effect outcome | Record verified external result or durable unknown/reconciliation disposition and references; combine with terminal commit only when it is safe, no lock across HTTP. |
| Source acknowledgement | XACK only after durable obligations; ACK receipt recorded conditionally, optionally through a bounded recoverable asynchronous receipt path if safety/retention proof supports it. Not a substitute for outcome durability; no speculative ACK. |
| History publication | Background idempotent publication/receipt; no per-event synchronous remote debug publication. |

Illustrative normal-case target for a pure event: two authority transactions (admission + outcome) if the contract permits, plus source ACK and receipt handling; order-bearing events require additional safety transitions. This is a design goal, not a proven count, benchmark or permission to remove barriers. Do not coalesce across distinct stateful events without proof of ordering and recovery. Retain per-event logical identity and error boundaries.

### Required benchmark evidence (deferred to actual L1 integration and acceptance)
Use reproducible isolated fixtures against the actual provisional Redis-first L1 implementation as slices become available; compare fallback candidates only if required by failed Redis validation, using pinned code/config, same realistic inputs/checkpoints/FULL payload sizes, same host/region/topology where applicable, warmed and cold sessions, one and multiple concurrent workflows, shared-account contention. Measure durable conditional claim, combined pure outcome, individual/combined intent/reservation/authorization, receipt handling and background publication. Include p50/p95/p99, counts/sample size, RTT, bytes, CPU/RSS, WAL/AOF/disk growth, contention, sustained rate, queue age, failure recovery and costs; at least five matched repeats per case; compare instrumentation silent/debug. Record actual persistence settings and acknowledged-write failure behavior in disposable environment; no real-money calls, no production config changes or credentials in output. Parent targets p95 local compute <=10 ms and local processing excluding external waits <=20 ms remain targets; report authority/network/durable commit latency separately and total event/order-intent latency, so externalizing storage work cannot hide regression. Document observed performance, durability tradeoffs and approved supported topology. If environment unavailable, mark measurements pending, keep candidate decision provisional and implementation/enablement gates explicit. Do not fabricate a benchmark. Isolated L1A-1 identity work can proceed after contract review. After the minimum L1A-0V readiness gate and provisional design review, actual Redis-first L1 ledger integration may proceed behind inactive gates with focused per-slice tests; no protected activation or production ledger schema migration before final integrated validation and approval.

## 3. F2 (P1) — Durable quarantine and ACK contract

### Problem
In eventLedger.ts, quarantine(owner, entryId, reason) returns generic Mutation, readEvent returns a reason-only quarantine record, and AckTarget always requires FULL history. Invalid JSON, missing data or foreign provenance may have no executed workflow and no run history. The contract cannot authorize/recover a legitimate quarantine ACK without inventing history.

### Proposed contract (illustrative names; adjust to existing types)
```typescript
type DeliveryLocator = Readonly<{
  source: SourceBinding; // trusted registration, never the invalid envelope
  entryId: EntryId;
  consumerGroup: string; // generation-bound expected group
}>;
type AckTarget =
  | Readonly<{
      kind: "committed";
      delivery: DeliveryLocator;
      event: EventIdentity;
      history: Outcome["fullHistory"];
    }>
  | Readonly<{
      kind: "quarantined";
      delivery: DeliveryLocator;
      dispositionRef: string;
      dispositionVersion: string;
      reason: InvalidDelivery;
    }>;
```

- Add a durable quarantine record keyed by trusted delivery identity, including bounded reason, disposition version/ref, timestamps, ACK state and source generation/group. Persist before authorization; do not store arbitrary untrusted payloads or secrets. Never create fake workflow run/FULL history for unexecuted invalid entries. Distinguish diagnostic quarantine coverage from executed FULL history.
- quarantine returns the exact durable ACK target after conditional commit; claim/readback of an already quarantined delivery yields ACK-only when the current authority has reverified the disposition, not a new execution claim. Read APIs return evidence, not execution permissions. Provide a dedicated authorize/recoverAck operation or equivalent typed path for committed and quarantined records, checking current ownership and current generation. An invalid copied envelope must not overwrite an existing valid claim or committed outcome; conflicting provenance on a previously valid delivery is recovery-required.
- ACK target binds trusted tenant, workflow, activation, stream generation/key, Redis ID and group; current fence authorizes ACK and receipt transition. Scope redis XACK to the exact group/stream/entry. Represent evidence for direct XACK success versus verified prior ACK; zero/timeout/missing PEL alone is not success. Validate generation/group continuity, actual delivered entry and exact durable obligation/receipt before acknowledging the ledger. Reauthorize under a new owner after takeover; stale evidence may support reconciliation, not state mutation.
- Persist quarantine disposition and ordered-gap resolution consistently. Do not unblock later stateful events merely because an entry was malformed: only advance when the approved policy proves the disposition does not conceal unresolved state/side effects or an unexplained source gap. Otherwise pause/reconcile. Do not update lastApplied as if indicators ran on invalid input. Document admitted/disposed vs applied watermarks separately if needed.

Acceptance: missing payload, malformed JSON, stale/foreign provenance, duplicate quarantine, lost quarantine response, ACK response loss/zero, takeover, group recreation, wrong generation, valid-record collision and older invalid entry before a newer stateful event. No false history, no repeated execution, no unsafe progression and no indefinite pending solely because quarantine has no FULL history. Keep runtime implementation in L1A-3/C1.

## 4. F3 (P1) — Explicit recovery authorization policy

### Problem
ClaimResult correctly denies fresh permits from redelivery/readback, but the interface does not define how an interrupted claim may recover. The parent permits replay only with exact predecessor, verified input and proof of no possible effects.

### Required design for initial slice
Use the conservative initial policy: **no automatic interrupted-event replay**. State this in both ADR and ledger comments/contract; claimEvent returns pending/recovery_required for existing nonterminal claims. A fresh execution permit is issued only by an acknowledged new conditional claim/execute transition under current owner; it is single-use and not obtainable from a readback. Already committed events are ACK-only; quarantine is F2; unresolved possible effects remain fenced/reconcilable. No generic manual "retry" bypass. Existing variable-dependent interrupted activation must still stop/reactivate with existing lifecycle policy, preserving unresolved ledger and late fills; reactivation is not permission to abandon or resend unknown work. Define operator-visible reason and blocking event, and safe reconciliation/retirement criteria; no silent skip of a valid stateful event.

Document a future separate fenced recovery authorization, not implemented/enabled now. It must verify original retained input + digest, pinned graph/variable revision, exact predecessor checkpoint/watermark, oldest unresolved event, current owner/fence, freshness policy and durable proof that no possible external effects exist (or resume using recorded effects without broker re-dispatch). A claim/markExecuting timeout or lease expiry alone proves nothing. If exact evidence unavailable, pause. Explicitly document that L1A-0 can specify this conservative limitation without implementing recovery; later phases must validate recovery dispositions and not claim automatic replay support until proven.

Acceptance: lost fresh-claim response, crash before/after executing, stale owner, missing/mismatched input/checkpoint, changed graph/variable revision, possible broker effect, committed redelivery and duplicate markExecuting. No readback yields an execution permit; no new run/order for same event; new owner can only reconcile or ACK verified committed/disposed events under this initial policy.

## 5. F4 (P2) — Canonical Redis market-stream transport

### Problem
Current producer MarketDataSubscriber.appendToWorkflowStream uses getRedisCache; WorkflowRunner uses createDedicatedStreamConnection (queue). Docker Compose uses two different Redis servers. Local shared defaults can conceal this mismatch. Current queue Redis has no persistence/allkeys-lru; cache AOF with volatile-lru is not proven durable. Choosing SQL ledger alone does not correct transport mismatch.

### Required design
Specify one explicit logical market-stream connection/binding used by both services for protected stream append/read/claim/ACK and applicable clock probes, separate from BullMQ and ordinary cache abstractions. Proposed name `getMarketStreamRedis` / `createDedicatedMarketStreamConnection` (names/config selection subject to A0 review). Choose an explicit common endpoint/DB/master role with blocking-reader and bounded-writer client options; can reuse an existing Redis server if verified suitable. Do not implicitly require a third server or silently fall back to a different queue/cache endpoint. Record config precedence for local installer, Docker, URL/DB/Sentinel/TLS overrides and deployment templates; no runtime env changes in #1062.

At activation and reconnect verify same logical stream primary/DB/generation via bounded disposable write/read/group test in an isolated namespace, verify permissions/version/topology and cleanup; PING alone not sufficient. On mismatch/uncertainty refuse protected startup or pause before admission/dispatch, expose reason independently of LOG. Use verified retention/no-eviction capacity policy for protected stream; don't change existing legacy/editor/fill/BullMQ routing in this PR. Plan implementation in A1/A3 with producer registration, generation-specific key/group, drain/cutover/rollback, recovery and clock-probe alignment. Existing split-topology legacy defect should remain separately tracked if not fixed by this implementation.

Acceptance: shared local endpoint, split Compose, DB mismatch, Sentinel reconnect/failover, overrides, missing permission, stale producer and cleanup; no event silently routed to wrong authority. No assertion of actual deployment health without runtime proof.

## 6. F5 (P2) — FULL outbox and recovery storage budget

### Problem
ADR stores immutable inputs, checkpoint contents and FULL payloads in PostgreSQL before ACK; publication may create duplicate copies in workflow_runs. Full history already creates significant DB growth. Durable authority must not imply unbounded permanent raw data or double history writes on every event.

### Required design
Keep trading-critical event/order/ownership/reservation/reconciliation records logically separate from recovery inputs/checkpoints and user-facing FULL history even if using one database initially. Use immutable content/version refs with tenant scope, digest validation and exact ref retention. Reuse the same verified payload/ref for outbox and published history when possible; otherwise document bounded temporary duplication and cleanup receipt. No hash-only recovery or dedup by payload across tenants. Avoid repeatedly storing full graph; maintain compatibility with future L4 graph refs and L5 compressed archive without introducing archive code here.

Add an explicit capacity/retention table to ADR (exact numerical defaults to be decided from measured workload and operator policy, not invented):

| Record class | Required retention / release condition |
|---|---|
| Nonterminal event/order, unknown effect, live reservation, owner fence | Never TTL/evict unresolved or reset fence; resolve and retain according to approved audit/dedup horizon. |
| Immutable input and predecessor/post checkpoint | Keep while any replay, state reconstruction, reconciliation or unresolved event reference requires it; retire only after verified safe watermark and ref release. |
| Pending FULL payload/outbox | Keep exact version until verified scoped publication or equally durable approved handoff; never discard or silently downgrade under quota. |
| Published FULL history | Existing authorized history policy; exact receipt/dedup evidence survives user history clear as required by recovery. |
| Quarantine and ACK receipts/tombstones | Bounded reason/evidence, retain through delivery/group continuity, dedup and audit horizon; no expiry while needed. |

Specify count/byte/age caps per activation/user and global authority; high/low watermarks, reserved recovery and reconciliation capacity, maximum admitted payload/checkpoint sizes, pause/backpressure with explicit operator reason, and recovery when capacity restored. Include finite DB/Redis disk quota and temporary duplication. Estimate daily bytes from event rate × average/p95 encoded bytes and retention, separately for order ledger, recovery data, pending and published history; measure peak backlog during publisher outage and cleanup behavior. Verify publication before deleting exact old version and protect against concurrent enqueue, cascading delete and history clear. No production quotas selected or schema changes in this slice.

Acceptance: SQL publication outage, long-running activation, large history/inputs, capacity saturation, publication response loss, duplicate publication, user history clear, rollback and unresolved old intent. No silent acknowledged FULL loss, unbounded pending growth or premature removal; safe pause instead of unsafe admission. L5 may replace detailed history storage only with approved equivalent durability and reader compatibility.

## 7. Implementation order and review gate

| Step | Target | Required output |
|---|---|---|
| R1 | storage decision ADR | F1 conditional candidate decision, transaction map, benchmark protocol and evidence limitations |
| R2 | eventLedger.ts + ADR | F2 discriminated ACK targets and durable quarantine lifecycle; F3 explicit conservative recovery policy |
| R3 | ADR | F4 shared transport selection/validation design and F5 capacity/retention contract |
| R4 | changed contracts and ADR | cross-check producer/consumer envelope unchanged, state machine/ACK/recovery consistency, no runtime imports/effects, update fault cases and PR description |
| R5 | deferred integrated evidence / approval | actual Redis-first durability/performance and topology/capacity validation before protected rollout; compare PostgreSQL RPCs only if fallback required |
| Next | L1A-1 | pure deterministic identity helpers and fixtures after contract review; A2/A3/B/C still required |

F1-F3 must be addressed in the contract/ADR before merging #1062; F4-F5 design requirements must be documented in the same revision, runtime work deferred. Static merge review of an explicitly provisional ADR is distinct from architecture signoff. L1A-0 may be merged as inactive design documentation with pending measurements clearly recorded, but cannot be marked fully validated/selected until evidence and approval. No database migration or effect-bearing runtime implementation authorized by #1062 itself. Follow the separate streamlined L1A-0V upgrade plan and implement later L1 slices with provisional Redis-first authority behind inactive gates; final authority approval precedes protected rollout. Prefer updating #1062 rather than duplicating its branch. Include exact commit, changed files and review matrix. Type-check both packages and focused contract fixtures when authorized; if the prior request to skip builds/tests remains applicable, explicitly mark them unexecuted and do not claim pass. Fault tests and actual storage benchmarks remain mandatory before protected activation, independent of documentation merge.

## 8. Final checklist

- [ ] F1: provisional authority, transaction boundaries, benchmark protocol; no unmeasured PostgreSQL hot-path commitment.
- [ ] F2: committed vs quarantined ACK targets with durable evidence, generation/group binding and safe progression.
- [ ] F3: explicit no automatic interrupted replay in initial scope, recovery-required dispositions and future authorization requirements.
- [ ] F4: one intended stream authority and documented validation/cutover design; no third server assumed.
- [ ] F5: bounded storage classes, exact cleanup, retention and capacity policy, L4/L5 compatibility.
- [ ] Preserve immutable identity algorithm, existing graph/variable rules, broker intent semantics and current runtime.
- [ ] No new runtime flag, migration, dependency or trading behavior.
- [ ] Evidence and unresolved approvals explicitly documented; rerun static review against latest PR head.

This remediation plan records proposed fixes only and reflects the streamlined L1A-0V sequencing. It does not modify PR #1062, its source files, database, running services or live strategies. No builds, automated tests, benchmarks or broker calls were performed in creating this document. Actual deployment configuration and benchmark evidence are outstanding.
