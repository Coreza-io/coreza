# L1A-3 — Ordered pending-event recovery, producer fencing and source retention

**Status:** proposed inactive development slice, 2026-12-14. Target dev; new focused L1A-3 PR. Reviewed dev `f0268433e2c6d86c5559592cb60e71f5fc33847c`. [PR #1089](https://github.com/Coreza-io/coreza/pull/1089) is merged, final reviewed head `7f68390e3aa4a683f66b29d68dd4b0ea4101b7fc`. A2.2/A2.3/A2.4 and initial F6 fixture code are merged, not runtime accepted. A2.5/A2.6, D1/D2, full F6, F3/F4 measurements and intended-deployment Q1 remain outstanding.

**Maintainer direction carried forward:** next development phase, minimal changes, inactive code preparation, no new test scenarios/files, no test execution, compiler checks, builds, Redis operations or benchmarks in this implementation pass. Static source/diff review only. This scheduling exception permits preparing callable inactive A3 code; it does not establish A2 acceptance or waive its prerequisites for protected integration. Do not wire active runner/producer paths or enable protectedReady. Future verification requirements below are mandatory acceptance gates, not tasks to execute in this pass. If a required implementation cannot safely be designed without runtime evidence, retain the guard, report the blocker and do not substitute a fake implementation.

## 1. Objective and normative references

A3 ensures one activation-wide ordered market-event domain: register a trusted source and producer, prevent stale publishers and readers, reconcile the oldest relevant pending/unread/in-flight event before newer admission, preserve evidence across uncertainty, bound backlog, and enforce safe retention. Reclaim is delivery ownership, not permission to execute. A2's executing claim is not a terminal outcome. No automatic strategy replay, broker dispatch or ACK.

Read root AGENTS.md and applicable instructions and these current plans/contracts before implementing:
- [Parent L1 §A3](live-market-l1-event-ownership-and-order-reliability.md) and [Redis-first ADR](live-market-l1a-storage-decision.md).
- [A2 design](live-market-l1a-2-atomic-event-ownership-and-admission.md), [remaining authority implementation](live-market-l1a-2-remaining-redis-authority-implementation.md), [A2.2/A2.3](live-market-l1a-2-2-3-fenced-ownership-durable-writer-implementation.md), [A2.4](live-market-l1a-2-4-atomic-event-admission-implementation.md), [final A2 follow-up](live-market-l1a-2-4-admission-final-followup.md).
- [Combined acceptance and optimization](live-market-l1a-2-5-6-redis-integration-and-optimization.md), [Q1 record](live-market-l1a-2-redis-qualification-record.md), [V1.3](live-market-l1a-0v-redis-modernization-and-durability-validation.md).
- [EventLedger](../../coreza-backend/src/live/eventLedger.ts), existing identity/provenance helpers in both packages, current authority and fixture implementation.

Do not supersede prior safety requirements. A3 code does not imply production control-plane deployment, complete L1A runtime readiness, or exactly-once external effects.

## 2. Current implementation and actual limitations

| Component at reviewed dev | Evidence | A3 action |
|---|---|---|
| WorkflowRunner.ts start/prepare/reclaimPendingMessages/pollLoop | With dedicated market stream enabled, prepare creates one activation consumer and refuses nonzero pending; route interruption fails closed. The older fallback invokes one XAUTOCLAIM and ignores cursor/deleted IDs, then reads new entries. Do not misstate the dedicated market route as automatically replaying. | Add inactive ordered coordinator, not change either active path. |
| MarketDataSubscriber.ts registerWorkflow/unregisterWorkflow/delivery | Local route generation, deliveryPaused, local registration/queue and stop marker; restored dedicated registrations paused. No distributed protected publisher registration/fence. | Prepare explicit protected source contract and separate inactive append entrypoint; preserve existing subscriptions/editor behavior. |
| market-stream-service/src/config/redis.ts initializeMarketStream/appendLiveEvent | Dedicated route uses group-name check, at 1000 entries trims prefix using oldest PEL or last delivered ID, then XADD field event. Fallback uses approximate MAXLEN ~1000. Dedicated trim improves legacy safety but does not check durable claim/history/recovery references. | Do not modify current append/trim. Protected path must not reuse it as proof. |
| Both infra/redisKeys.ts | strategyStream is workflow-scoped legacy key. | Protected source uses trusted activation/generation-bound distinct key; no legacy key reuse or migration. |
| eventLedger.ts | SourceBinding, OrderedProgress, SourceRetention, RecoveryBlock, Quarantine, RecoveryResolution, ACK/outcome contracts exist. | Reuse contracts; implement only supported subset and don't cast to full interface. |
| isolatedOwnershipJournal.ts | exclusive_synthetic_v1, independent fresh/attempted/known journal, exact scope binding and bootstrap. | Add explicit versioned ordered enrollment rather than weaken old approval. |
| redisOwnershipAuthority.ts + durableOwnershipWriter.ts | Independently approved isolated authority, same-socket WAITAOF, exact readback, serial queue, one-use permit; recovery sessions cannot admit. | Extend through narrow operation-specific internal methods, no raw writer import bypass. |
| ownershipTransitions.ts firstPending | One group, one consumer, one pending first-ever entry, no trim/delete; exact raw proof. | Keep A2 compatibility; add ordered proof for explicitly enrolled A3 source only. |
| activationState.ts / admissionClaim.ts | v1 six-field root; v2 single executing claim plus indexes; appliedThrough null and immutable initial checkpoint. No committed/quarantined record persistence or general resolution. | Preserve A2 claim semantics; add only narrow blocked disposition/evidence as needed, no fake terminal progress. |
| workflowRunnerManager.ts | Variable-dependent interrupted activation cannot recreate lost RAM; NX marker. | Preserve AGENTS.md rule: lost variable-dependent RAM requires fresh activation; no $vars checkpoint or handoff. |
| F6 fixture | Owned Linux Redis fixture, independent contender, admission/restart, source continuity and sanitized report authored but unrun. | Reuse later for acceptance; no further fixture refactoring/testing in this pass. |

## 3. Architecture decision and scope

Keep the current modular backend + market-stream-service and standalone Redis-first authority. Do not add Kafka, BullMQ queue substitution, new service, database, general workflow engine or synchronous per-event SQL. Existing reporting activation ownership (LiveStrategiesRepository) is not a distributed execution fence.

Alternatives:
1. Modify active WorkflowRunner reclaim and enable direct replay: reject; delivery ownership alone does not establish predecessor, execution effects or durable outcome/ACK safety.
2. Add independent source/recovery ledger that duplicates the existing event authority: reject; competing truth and cross-store gaps.
3. Extend current authority with a bounded protected source lifecycle, inactive producer adapter and ordered reader/reclaimer, using existing root, canonical IDs, ownership checks and durability primitives: selected. Separate source registration metadata from execution checkpoint where needed, with one owner per invariant and explicit recoverable initialization. Do not introduce a second execution ledger.

### 3.1 Invariants and ownership

- Tenant/workflow/reporting activation is the stable root. Pin graph/workflow version, stream generation/key, consumer group, authority epoch and DB. Redis run ID is process identity, not durable epoch. No root recreation based on absence, no generation substitution under same activation.
- One producer authorization per protected source, independent monotonic producer fence/identity and finite authorization lifetime or explicit revocation; do not reuse runner fence as proof of publisher identity. Runner acquisition does not silently authorize a producer.
- One current execution owner/fence/revision. Historical consumers may own pending entries, but no reader may change PEL or consume newer work under stale ownership.
- Canonical order is ascending exact Redis entry ID, using existing lossless decimal comparison helpers. Preserve enqueue order for mixed feeds and legitimate repeated events. No sorting by market time, gap inference by adjacent numeric IDs, symbol-level parallelism, timestamp-only dedup or assumptions about upstream Pub/Sub delivery.
- A2 executing claim remains the oldest unresolved obligation. No later event may overwrite its original bytes, predecessor or progress. A3 does not implement C1 outcome or C2 ACK, so repeated successful end-to-end processing across multiple events is not yet supported.
- Every externally visible successful mutation must have exact preconditions, one operation-specific atomic mutation where possible, same writing connection WAITAOF and current-state verification; uncertainty never grants authorization. A Lua script is not a rollback transaction.

### 3.2 Non-goals

No active production registration/start/stop changes, no changes to WorkflowRunner legacy or dedicated active path, no new rollout selector, no automatic recovery into strategy execution, no OMS/order/fill effects, no ACK/XDEL/unsafe trim, no fake terminal outcome or state advance, no lost-RAM reconstruction, no financial/portfolio changes, no new external infrastructure/dependencies. No production Redis/SQL access or migration. Source layout additions are isolated internal records, not permission for a production schema rollout. Full provider freshness/product policy, B/C reconciliation and active integration require later review.

## 4. A3.1 — Trusted source registration and producer ownership

### Deliverable

Implement callable inactive source registration operations, not a new codec-only stage. Reuse journal and approved authority factory. Keep old exclusive_synthetic_v1 manifest and A2 roots readable and behavior unchanged. Add a new explicitly versioned ordered source enrollment kind, with exact trusted binding, registration reference, initial group at 0-0, unique activation/generation-bound stream key, bounded capacity, and separate producer/consumer approvals. Pin canonical key builders and serialization; do not rely on caller strings or payload self-assertion. Keep both packages independently buildable; share wire/schema fixtures or parity contracts, not imports from another package's src.

Use a bounded source control record under a canonical derivative of the stable activation root, not a second execution root. Suggested phases: reserved -> stream_initialized -> ready/producer-held -> paused/draining -> retired. Persist producer fence, session ID, registration/epoch, revision, lifecycle and earliest known source-gap evidence. No TTL, reset, cleanup or mutation of existing binding. Use exact bounded schema/version; validate key distinctness and scope. One source/group only in first supported slice. A3 ordered enrollment and control record must not be silently accepted by v1 A2 callers. Keep independent journal outside Redis; extend its non-reusable evidence to source creation/registration or use a narrowly scoped corresponding journal reservation. Preserve existing immutable bootstrap and journal digests.

### Initialization and crash protocol

1. Independently approve never-used activation/source/generation; durably reserve newness before any possible stream/root creation.
2. Verify source-control key and stream absence under exact owned target, persist reservation state via existing durability discipline.
3. Create fresh group at 0-0 with MKSTREAM, only on independently enrolled new stream. Actual group creation is a distinct Redis mutation, same socket barrier and exact empty group verification. No BUSYGROUP treated as success. Never call create on known existing/missing state to repair absence.
4. Confirm exact registration/initial checkpoint/root and group metadata; finalize source control ready only after all prerequisite writes and evidence are confirmed. No producer/reader authorization between intermediate stages.
5. On interrupted phase, retain independent attempted state and partial evidence; recover only through explicit operator/harness reconciliation. No blind retry of ambiguous creation, no rollback by deleting streams, no new generation for same stable root.
6. Source producer grant/revoke/drain/retire atomically checks current control record and revision, exact binding and eligible lifecycle. Grant increments producer fence without wrap; stale publisher cannot append after confirmed revocation/replacement. Source retirement retains all evidence and prohibits new publication; does not clear execution recovery block.

Independent approval must bind actual Redis target, producer session, registered stream and group, manifest/journal identity, epoch and source generation. Journal evidence and server continuity are independent of data being validated. Reconnect or lost producer RAM does not imply uninterrupted upstream feed.

**Static acceptance:** versioned callable registration and producer fence operations with explicit partial-initialization recovery, exact source scope and no active caller. No second independent authority for execution.

## 5. A3.2 — Protected bounded producer append

Implement an inactive producer entrypoint in market-stream-service (e.g. src/live/orderedSourcePublisher.ts), reusing existing eventWire/eventIdentity/protectedJson and redis-market.cjs connection/confirmation helpers. Do not change appendLiveEvent or MarketDataSubscriber's active route. Producer should receive trusted registered binding and current producer authorization from control lifecycle, never derive it from incoming event or workflow ID alone. No use of gateway debug generation as durable generation.

- Explicit isolated qualified market route, credentialed bounded dedicated writer, no offline queue/reconnect/resend or transparent fallback. Serialize append and confirmation per writer; use exact physical socket checks and existing shared fsync helper. Keep raw clients private. Avoid duplicating the backend ownership authority; the producer may mutate only approved source stream via append and its narrowly authorized control operations, not claim/fence execution root. Actual Redis ACLs and trusted module boundaries both required.
- Validate bounded versioned envelope with exact provenance, supported synthetic payload/field and byte limit before Redis; use A2 protected field data consistently. Keep active legacy event field unchanged. First slice synthetic only; no production market/fill parser enablement.
- Lua validates exact source-control record, source key/group/generation/epoch binding, current producer ID/fence/revision/lifecycle and applicable Redis TIME expiry, exact stream/group continuity, capacity. One final XADD (no MAXLEN, no implicit group/stream recreation). Use actual returned ID; no claim based on caller-supplied ID. No HSET after XADD to create false atomicity. If additional durable accounting needed, use a separate recoverable staged protocol with explicit failure states; prefer conservative fixed per-entry maximum times count plus metadata overhead to avoid multi-write counters.
- Bound row count, per-entry bytes and maximum age (age is pause threshold, never deletion authority). Derive source budget from approved manifest and physical capacity; use conservative explicit fixture limits, e.g. 128 entries x 8 KiB maximum raw data as proposed isolated starting ceiling, subject to actual allocation limits. Include all Redis overhead and recovery reserve separately; no claim of physical capacity from arithmetic. Keep existing F4 conservative guards.
- Capacity exhausted => known no-write backpressure where provable; pause publishing, retain earliest possible gap evidence, ask current authority to persist recovery block if safe. Producer cannot fabricate a confirmed execution-owner block; if evidence or mutation uncertain, local pause and reconciliation required. No silent drop, coalescing, overwrite, unbounded in-memory buffering or continue after uncertain append. Feed may already have lost events; distinguish a known Redis delivery from upstream coverage loss.
- Confirm successful append using WAITAOF on same connection and exact readback of returned entry and bytes plus current source/control identity. Lost reply, barrier failure, disconnect or producer revoke during confirmation => uncertain, quarantine; no automatic resend. A confirmed historical append cannot grant fresh producer rights.

**Static acceptance:** actual fenced append function with one bounded mutation, no legacy changes, conservative capacity and uncertainty behavior. Independent generation/control proof remains necessary; metadata alone cannot rule out recreation.

## 6. A3.3 — Bounded ordered reader and reclaim coordinator

Add a narrow inactive backend module (e.g. src/live/redis/orderedSourceRecovery.ts), coordinated by the public approved authority, not imported by active WorkflowRunner. Reuse same serialization/lease rules and existing writer/reader sessions; if PEL writes need a new internal writer operation, factor only shared mutation/barrier mechanics and keep specific root/PEL validation in named operations. Do not export raw writer or generic arbitrary-command callback. Preserve module-boundary validator. Use one current owner and approved consumer; separate long/blocking reads from mutation writer. For first slice prefer short nonblocking bounded steps rather than a long blocking read inside Lua or holding writer queue.

### Startup/takeover and periodic pass

1. Read exact activation and source-control evidence, verify route, epoch, registered source/group, continuity, checkpoint, oldestUnresolved and current fence/revision/lease. Recovery-only/draining owner may inspect and perform explicitly approved bounded recovery bookkeeping; cannot admit or dispatch. Do not change an existing executing claim into runnable work.
2. Inspect bounded XINFO STREAM/GROUPS and XPENDING summary/details, ensure expected group and bounded consumer cardinality; reject unknown/malformed metadata. Bounds must account for Redis response size, not just number of rows; the exclusive producer contract is necessary. Check stream type, TTL, source history, entries-added/deleted markers and independently known lifecycle. If identity/coverage cannot be proven, pause.
3. Scan XAUTOCLAIM from 0-0 using returned nextStartId, COUNT (proposed 10), bounded page count (e.g. 4), wall-time and byte budget per invocation. These are provisional isolated bounds, not production SLOs. Parse returned cursor independently (0-0 valid terminal cursor, not a delivery ID), returned rows, deleted IDs, exact types and canonical entry IDs. COUNT may scan up to 10x candidates; limit work accordingly. Only cursor 0-0 indicates end of a pass, not empty rows. Retain pass cursor in process state for same verified owner/source/epoch; restart at 0-0 on new session or invalidation. Reject non-progressing/invalid cursors and pause, never busy-loop. Repeat bounded scan periodically and when backlog may become eligible, using bounded backoff/jitter, not unbounded retry.
4. XAUTOCLAIM mutates PEL, can remove deleted pending IDs. Do not call it unguarded on a blocking reader. Use operation-specific script checking live owner/fence/revision/source and current lease inside atomic boundary before the reclaim command, same writer socket WAITAOF and response/current source verification; pin supported Redis command/script capability and ACL before use. No success inference after lost reply. If reply contains deleted IDs, preserve evidence and mark source_gap/recovery_required when durably possible; uncertain response may have removed evidence, so fail closed and require independent source history reconciliation before any further admission. Do not use XAUTOCLAIM as proof of execution or safe replay. If approved server cannot support safe atomic guard, reject protected reclaim rather than use unfenced fallback.
5. Identify the actual minimum unresolved PEL entry; an earlier entry not yet idle-eligible still blocks later ones. Check exact stream bytes and ledger readDelivery for oldest candidate; preserve prior claims, index and predecessor. Current consumer can read its own pending entry without treating a second delivery as execution permission. Multiple reclaimed entries are buffered only within explicit limits; never admit a later one because earlier page was empty or min-idle not satisfied.
6. Only when no earlier PEL, no unresolved claim/gap and exact source/cursor continuity is proven, permit a bounded protected fresh read (COUNT 1 in first slice). Guard PEL-changing XREADGROUP inside operation-specific current-fence/source check, no blocking in script, exact response and same-connection durability confirmation. Lost reply => unknown delivery, pause/reconcile; do not read newer. No group recreation, cursor reset, XACK or silent skip.
7. Return detached typed evidence or waiting/recovery/uncertain result; coordinator does not execute strategy. Use bounded explicit step/tick entrypoints with periodic scheduling for isolated coordinator, stop/dispose cancellation, one in-flight step and no work after lease/session invalidation. Do not modify active poller.

### Oldest-first contract

| Observed condition | Action |
|---|---|
| Earlier executing claim | Preserve, block later events; reconcile only, never new permit |
| Older pending entry owned by another consumer, not idle-eligible | Wait/pause oldest domain; revisit on bounded periodic pass |
| Older pending entry missing/deleted or unverified source continuity | Source-gap block if confirmed, otherwise uncertain pause |
| Oldest pending valid fresh event with exact predecessor and current owner | Candidate for atomic admission; not yet authorized |
| Previously committed/quarantined exact evidence | No execution; C1/C2 ACK authorization needed. No fake ACK-only success for unsupported record |
| Unsupported topology, cursor/PEL ambiguity, stale owner or invalid bytes | Fail closed |
| No pending, no unresolved and verified cursor/source | May read one new entry under current ownership |

Do not assume pending order from XAUTOCLAIM scan order. At each admission use current exact oldest proof atomically; scan-complete flag alone insufficient.

## 7. A3.4 — Extend atomic admission to ordered sources

Keep existing A2 firstPending path and v1/v2 codec contracts. For explicitly enrolled A3 source, add bounded ordered proof in ownershipTransitions.ts and authority call path; reuse admissionClaim.ts, canonical event identity and existing same-socket writer. Do not broaden legacy A2 approval by changing a Boolean.

- Validate exact source control, registration, producer/source continuity state, source epoch and group, current execution owner/fence/revision/time, checkpoint, no recovery block and no older unresolved obligation. Compare actual first relevant pending ID using XPENDING summary + bounded exact detail and XRANGE; verify current approved consumer and raw bytes, cursor and unread coverage. Reverify proof in final atomic mutation and post-confirmation readback, not only coordinator pre-read. Bound group/consumer/stream metadata and per-entry payload. Do not infer earlier unread absence solely from cursor/lag.
- Until C1 implements committed progress, appliedThrough is null and only a single executing claim exists. With no dispositions allowed to advance progress in this slice, fresh claim must be the first undisposed stream entry; if it cannot be proved, reject or block. Support multiple older pending/unread entries and consumer transitions without assuming firstPending's one-consumer/one-pending limitation, but do not authorize second distinct event while original executing claim retained. No artificial checkpoint or claim deletion to demonstrate throughput.
- On exact duplicate or timing variant, use original retained bytes and identity; conflicting input alone cannot replace claim or fabricate stream conflict. Changed trusted bytes, missing earlier source or interrupted execution => preserve first recovery block if safely durably confirmed; else uncertain. Recovery owner cannot issue fresh permit. Same exact-revision one-use permit and 17,250ms renewal budget, 30s lease, current consumption checks remain; no new auto-renew behavior or weakened deadlines. A3 source movement/reclaim must not bypass invalidation or reissue permits.
- If source-control changes invalidate eligibility between pre-read and Lua, reject known no-write where provable; mutation ambiguity => quarantine. Reuse recovery reserve, exact CAS, existing claim/index digest and original checkpoint. No generic schema migration, no downgrade; explicit new layout only if blocked evidence requires it.

**Static acceptance:** actual ordered source admission proof using existing durable transition path, first relevant delivery only, no new execution permits from reclaim or readback. Current A2 behavior remains intact.

## 8. A3.5 — Source gaps, blocked quarantine and approved recovery handoff

Use existing RecoveryBlock reasons (source_gap, identity_conflict, missing_artifact, unverified_authority, capacity_exhausted, interrupted_execution, unknown_effect). Preserve first block ID/time/locator and existing claim. Persist via existing owner-fenced markRecoveryRequired or narrow source-aware transition; distinguish confirmed block from local uncertainty. If no eligible owner, source control may durably record publisher interruption and refuse publication, but cannot assert execution recovery_required without authority confirmation. Operator-visible reason/status must not depend on LOG_LEVEL.

For malformed/unsupported/provenance-mismatched oldest input, implement actual bounded durable blocked-quarantine evidence, not disposal. Reuse InvalidDelivery and Quarantine shape, gap=recovery_required, exact trusted locator, bounded disposition reference/version/reason and server time; retain raw source bytes in stream or bounded immutable digest/length where safe. Do not hash/read unbounded malicious bytes; use unknown evidence status and pause. Do not let foreign caller create block in another activation. Persist one first blocked disposition atomically with recovery block on stable activation root; if extending exact layout needed, use explicitly versioned bounded variant, reject unknown schema, keep old six-/nine-field roots and original checkpoint compatible. No overwritten claim/index, no applied/admitted watermark advance for unresolved quarantine. If existing earlier claim, preserve it and do not replace with later quarantine. Expose read evidence (receipt null) only after verified decode/continuity. Do not implement full LiveEventAuthority.quarantine returning AckAuthorization before C2's genuine authorization exists; use narrow internal blocked-disposition result. No fake ACK or terminal disposition.

Stale event policy: no automatic age-based drop, trade, replay or coalescing. Record receipt/market timestamps only as evidence, not canonical ordering. Default to pause/recovery for stale/unknown freshness; product-approved event-specific policy later. Fill/order lifecycle events must not be discarded because old; OMS/fill reconciliation belongs B1/B2. Pub/Sub disconnect or producer crash before append may leave unknown gap; source generation and Redis metadata cannot prove lossless upstream.

Prepare approved recovery workflow with independent operator/harness evidence bound to exact activation, block ID, expected owner/fence/revision, source control and checkpoint. Reuse recovery-only acquisition, drain/release and activation reaffirmation; no readback grant. Implement safe source retirement path when independently authorized, preserving all obligations and preventing new publication. No generic clearRecovery, no resolveRecovery stub returning runnable state. Resume_verified_checkpoint and retire_reconciled_activation execution-state resolution requiring exact effects/outcome/history/ACK and product approval remains explicitly deferred to B/C integration; if evidence cannot prove reconciliation, retain block indefinitely. Lost variable-dependent live RAM requires fresh activation, not reconstruction/handoff. New activation only after separate authorized lifecycle and reconciliation; never rebind an existing stable root.

## 9. A3.6 — Retention, backpressure and lifecycle

Reuse SourceRetention contract. Implement bounded retention calculation from current trusted source/control and group evidence, minimum unread entry, minimum PEL, oldest claim/quarantine/recovery reference and future durable disposition/history/ACK evidence. Use lossless ID comparisons; trimBefore is exclusive. Unknown reference or unverifiable group/cursor/source => no trim authorization; no arbitrary age/length eviction. Do not infer that group last-delivered ID proves application or safe deletion.

For this slice **enforce no trimming** because there are no actual committed outcomes/verified ACK receipts. Implement callable bounded assessment/backpressure policy and explicit no-trim result for missing C1/C2 evidence. A future trim operation must reverify watermark, current source/control and exact durable obligations atomically before bounded exact XTRIM MINID, never use MAXLEN, approximate trim or delete unread/pending/retained input. If current schema cannot establish a safe watermark, report blocked, not a successful trim. Do not implement fake disposition just to enable trimming; executable trimming with real eligibility is a C1/C2 integration dependency, explicitly not delivered here.

Stop/drain source first through producer revoke/pause, settle bounded in-flight appends and PEL steps, then existing execution drain/release only if safe and preserving claim/block. Retain journal, source control, source stream, stable root/fences/indexes. Old publisher session cannot append after confirmed revoke; ambiguous outstanding append means unknown continuity, not safe stop. No group reset/recreation, no legacy stop marker as evidence of protected safe retirement. Keep non-default opt-in isolated source and no active lifecycle wiring.

Expose sanitized per-scope diagnostic evidence: lifecycle, current producer/reader authorization state, oldest pending/unread/unresolved IDs, scan cursor/status, backlog count/bounded bytes, capacity/pause reason, recovery block/ref and uncertainty. No raw payloads, credentials, high-cardinality per-event logging, extra synchronous SQL or new UI framework.

## 10. Implementation order, modules and change boundaries

| Step | Required actual implementation | Expected files (adapt to current conventions) |
|---|---|---|
| A3.1 | Versioned source enrollment, registration lifecycle, producer fence and independent creation proof | existing isolatedOwnershipJournal.ts, new small sourceRegistration.ts/sourceTransitions.ts if needed, approved authority factory |
| A3.2 | Inactive producer append with actual script and confirmation | market-stream-service/src/live/orderedSourcePublisher.ts, reuse eventWire and redis-market.cjs; no active caller |
| A3.3 | Bounded PEL scan/reclaim and guarded fresh read | new orderedSourceRecovery.ts; narrowly extend writer and authority, preserve private boundary |
| A3.4 | Ordered atomic admission proof | ownershipTransitions.ts, redisOwnershipAuthority.ts, necessary source codec/claim validation only |
| A3.5 | Blocked quarantine/gap evidence and recovery/retirement handoff | activationState.ts or narrow bounded disposition codec, authority/source transition, existing eventLedger types |
| A3.6 | Safe retention assessment, capacity pause and diagnostics | same source/recovery modules; no broad cleanup |
| Review | Static comparison, plan/status update and exact unresolved gates | docs/plans/, PR description |

Keep named operation-specific scripts; one actual mutation/confirmation pair at a time; avoid duplicate helpers and unbounded script work. No raw durable writer imports outside existing approved authority. If writer needs PEL/source mutation support, mechanically reuse queue/connection/confirmation checks rather than create generic externally callable write path. Use no new package dependencies, no separate production service, no runtime config toggles. Do not modify F3/F4 verification thresholds, root 3 MiB/64 KiB reserve/5 MiB arguments or existing A2 timing without measured justified change.

Implement in dependency order with reviewable commits; separate independent producer/backend module authoring only after shared wire/source contract is pinned. One focused inactive A3 PR targeting refreshed dev. Do not claim a completed phase merely from interfaces, Lua strings never reachable, or mock-only operations.

## 11. Future verification matrix — deferred, not waived

No test authoring/execution in current slice. When authorized, extend existing approved Linux fixture and use actual Redis operations and independent contenders. In addition to all inherited O1–O6, D1–D5, A1/R1 and admission cases, require:

| ID | Future evidence / acceptance criterion |
|---|---|
| S1 | Competing initializations, crash at each registration stage, missing/rolled-back independent evidence, wrong scope/generation/group/epoch, stale publisher; no second source or grant |
| S2 | Actual producer append exact bytes and ID, revoked/expired producer rejected atomically, lost reply/barrier/disconnect, no resend or lossless upstream claim |
| S3 | At capacity no trim/drop and bounded pause; actual allocator/physical and recovery headroom measured; no post-write false success |
| R1 | More than one reclaim page, empty page with nonzero cursor, ineligible oldest becomes eligible after startup, bounded periodic repeat, invalid/no-progress cursor |
| R2 | Deleted pending IDs, missing unread, group recreation/reset, TTL, wrong type/consumer/group, unknown continuity, mixed-feed order; durable gap or uncertain pause |
| R3 | Current owner contention and stale fence/revision during PEL mutation, same-socket barrier, lost read/reclaim response, no newer read after uncertainty |
| R4 | Oldest pending/unread/claim first; concurrent admissions, duplicate/timing/conflicting candidates, exact root/index bytes, no second permit or applied watermark advance |
| R5 | Recovery-only takeover/reaffirm/drain/release, blocked quarantine evidence retained, operator evidence invalid/replayed, lost variable-dependent RAM, no automatic resume or stale market trade |
| T1 | Retention bound respects unread, PEL, claim, quarantine and recovery references; no trim without durable C1/C2 evidence; full future trim eligibility exercised only with actual receipts |
| T2 | Producer/reader stop races, stale publisher after revoke, restart with backlog and changed run ID, exact source bytes/PEL/journal/fence continuity; no evidence reset |
| P1 | Existing identity/codec and producer parity, module boundaries, full type/build baseline; no active call-site/financial/engine changes |
| P2 | F3/F4 matched baseline, queue and stage latency, Redis round trips, AOF/allocator/RSS and disk, capacity and bounded backlog; no invented performance targets or unsafe optimizations |

Acceptance on clean exact integrated SHA and approved isolated Redis >=7.4.12, actual ACL/commands and AOF always/noeviction/no truncated load; use existing backend tests/live/eventIdentity.test.ts, authorityCodecs.test.ts, module-boundary validator, market-stream-service tests/liveEventIdentity.test.ts and opt-in authority fixture. Record exact commands, ref, target, pass/fail/unknown, bytes/digests, barrier observations and fault method. Separate intended-deployment Q1, full integrated B/C effects/ACK and future rollout approval. No tests/builds/measurements now.

## 12. Exit gates, rollback and remaining work

| Gate | This implementation slice |
|---|---|
| Source registration and fenced append | Real inactive code, static review; runtime unverified |
| Ordered PEL scan/reclaim and fresh read | Real callable bounded operations, static review; runtime unverified |
| Ordered admission | Current-source atomic proof, existing one-claim/permit safeguards; runtime unverified |
| Gap/quarantine and recovery handoff | Confirmed-evidence paths coded; no fabricated terminal disposal or resume |
| Retention/backpressure | Actual safe bounded assessment and pause; executable eligible trim deferred to C1/C2 |
| A2.5/A2.6, D1/D2, F6, F3/F4 | Still open; no implied waiver from #1089 merge |
| Q1 / A3 runtime acceptance | Outstanding; mandatory before protected integration |
| Production/merge approval | Separate explicit review; do not merge or enable automatically |

Rollback before activation: revert unused code only; no deleting source-control/journal/roots, resetting producer/runner fences, downgrading schema or recreating groups. If isolated evidence exists, preserve and reconcile using approved forward repair. Future active rollback stops admission/publication, fences/drains, retains backlog and reconciles outcomes/OMS/history before retirement; no fallback to legacy mid-activation.

Next after A3 inactive implementation/review: B1/B2 durable order intent, reservations, broker reconciliation and fills; C1/C2 durable outcome, genuine ACK authorization/receipt, safe trim/history publication. Production registration wiring, approved resolution and integrated activation remain gated by A2/A3 runtime acceptance, Q1, B/C integrated correctness, performance and explicit approval. No exactly-once broker claim or host-loss/failover guarantee.

Planning record: current dev and merged #1089 checked via GitHub; consulted root AGENTS.md (Karpathy), software-architecture-analysis, software-architecture, planning-and-task-breakdown, redis-core; inspected parent A3 and existing source/runner/authority contracts. Proposed internal names/isolated limits, source-control representation and no-trim until real disposition are design decisions for review, not claims of implemented behavior. No source code, tests, builds, Redis operations, benchmarks, deployment or PR merge performed by this plan.
