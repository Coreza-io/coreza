# L1A-2.2 / L1A-2.3 — Redis atomic ownership, fencing and durable writer

**Status:** proposed next implementation slice, 2026-12-13. **Target:** new PR against dev. Parent [L1A-2](live-market-l1a-2-atomic-event-ownership-and-admission.md), [#1072 follow-up R2.1/R2.2](live-market-l1a-2-pr1072-follow-up.md), [Redis-first ADR](live-market-l1a-storage-decision.md), [L1A-0 contracts](../../coreza-backend/src/live/eventLedger.ts), [L1A-1 identity](live-market-l1a-1-deterministic-event-identity.md). Re-fetch dev and confirm #1072 merged before implementation. Reviewed #1072 head 7cdbd05e4dc1eeaffe8f30d9a7bb1a462f6a2daa is still open at plan creation; all three R1 fixes passed static review, but their focused tests/builds have not been executed. Do not silently substitute the unmerged branch for dev.

## 1. Gate and scope

Q1/V1.3 in the follow-up plan remains a prerequisite for actual Redis authority implementation. Reported evidence: 58/58 L1A-1 focused tests passed on the earlier implementation; both WSL2 Redis 8.0.5 candidate audits matched primary and DB 0, AOF always/noeviction, required command availability and sampled ACL. No new test or qualification evidence in this plan. Isolated transport challenge, abrupt restart, uncertain confirmation, persistent volume/capacity, aof-load-truncated=no and startup compatibility remain outstanding. Use the existing [qualification plan](live-market-l1a-2-pr1072-follow-up.md#3-q1--minimum-v13-gate-before-r2-redis-integration); resolve harness version/dependency limitations separately if necessary. Never stop or modify active Redis, change its port, bypass probe safeguards, reinstall providers or use real broker orders. Only isolated approved test target may qualify; no claim about untested platforms. If blocked, stop at design/pure helpers and explicitly record pending prerequisites. No waiver from creating this plan.

**Goal:** implement a real but inactive backend Redis authority subset that can initialize an independently authorized new activation, acquire/renew/drain/release ownership, retain monotonically increasing fences, persist recovery-required state and reaffirm exact activation evidence with same-connection local durability. A2.2 and A2.3 ship together because ownership success without durability would violate the contract.

**Out of scope:** atomic event admission and permits (A2.4), complete delivery/claim reader and ordered recovery (A2.4/A3), producer registration coordination, quarantine, ACK, OMS, fill/reservation/accounting, outcomes/history, retention/cleanup, automatic replay, actual WorkflowRunner/manager/MarketDataSubscriber wiring, legacy runtime, backtests, manual/editor/scheduled execution, new DB calls, dependencies or infrastructure. Keep protectedReady false. No fake outcome, claim, permit, XACK, broker call or operator-resolution stub. Existing PortfolioManager and async Supabase remain unchanged. This slice cannot execute a strategy.

## 2. Implementation structure

Use existing backend src/live/redis/ codecs after #1072 merge; preserve stable activationRootKey, prepareActivationBootstrap/decodeActivationBootstrap, readInlineCheckpoint, readInlineEventInput, source validation and deterministic v1 bytes. Suggested files (adapt to existing utilities after inspection):
- activationState.ts: bounded mutable-state and ownership codec, lossless counters, transition invariants.
- authorityKeys.ts only if needed: hash-field schema, quotas and reserved capacity; reuse activationRootKey.
- ownershipTransitions.ts (and bounded Lua source): checked atomic transition primitives; no separate prototype. Keep Lua bundled in actual backend build; avoid unconfigured runtime file-path dependencies.
- durableWriter.ts: qualified dedicated connection, serialized mutation/barrier, uncertainty latch, controlled read/reconciliation.
- redisOwnershipAuthority.ts: typed subset, lifecycle operations, activation-only reaffirmation, safe error mapping.
- focused backend tests and disposable real Redis integration fixtures, operator/evidence documentation. No producer code change required.

Expose a narrow typed interface using Pick<LiveEventAuthority, readActivation/acquire/renew/beginDrain/release/markRecoveryRequired> with a separately typed activation-only reaffirmation method; do not cast to full interface. Add explicit internal bootstrap taking approved new-scope evidence and checkpoint, then acquire with observed revision/ownership. If choosing to implement existing acquire(expected=null) bootstrap path, require separately supplied verified initialization context and make creation+acquire atomic; otherwise reject absent acquisition and require explicit bootstrap first. No implicit state creation. readDelivery belongs to A2.4 if claim storage is not implemented; no null stub claiming verified absence. All public mutation responses use TransitionResult semantics. Narrow unsupported targets and methods at compile time.

## 3. Persisted layout and validated state

Keep one stable activation root: coreza:live:v1:activation:<tenantId>:<workflowId>:<reportingActivationId>. Neither epoch, graph, generation, owner nor group creates another root. Bind the entire SourceBinding, immutable registration proof reference and initial checkpoint. Do not trust caller-provided new_scope/evidenceRef merely because its shape is valid. Define a trusted verifier boundary supplying independent newness and continuity evidence from approved control plane (test-only harness proof for isolated scope). An absent key or same stored epoch marker is insufficient; no automatic bootstrap on recovery. Do not implement production control-plane registration in this slice. Reject unverified production use; no caller-supplied bypass flag.

Prefer a hash with immutable bootstrap bytes, mutable state bytes, explicit schema version, reaffirmation marker/counter and quota accounting (final field names pinned in implementation). Future claim:<entryId>/event:<eventId> reserved, no fake claim values. Avoid full hash reads or copying all claims. Retain root, last fence, recovery block, exact checkpoint and progress. No TTL, delete or eviction of safety state. Detect wrong key type, unexpected/missing fields and TTL on root as invalid. Unknown or invalid state must not be reconstructed from defaults. Separate immutable bootstrap-only decoder from mutable record decoder. Validate all source fields, canonical decimal revision/fence, exact ownership/lifecycle union, bounded lease time, checkpoint bytes/digest/version, progress, oldest unresolved locator and recovery block. Enforce source equality on nested owner/delivery, checkpoint.appliedThrough equals progress.appliedThrough, no progress rollback, null owner only before first grant, released fence never lost. Preserve checkpoint content/revision, progress and unresolved evidence on ownership-only changes. Until A2.4, no new event progress can be introduced by this slice. If readback indicates unsupported or inconsistent obligations, fail closed rather than ignore them. Version any incompatible future format.

Canonical JSON bytes from TypeScript may be retained intact. Prefer validated snapshot + exact-byte compare-and-set in Lua: read bounded snapshot, decode/validate in TS, compare exact current bytes and immutable binding at mutation, check authority time/ownership eligibility, construct only checked changed fields, single final HSET. If Lua must generate dynamic timestamps/state, define fixed representation or split primitive scalar fields; do not assume Lua cjson encoding equals Node JSON.stringify, or use floating-point for IDs. Pin representation and tests before writing scripts. A pre-read/CAS is acceptable for ownership, not a reason to relax future admission performance. All script preflight and return-code preparation precede final mutation; Redis scripts are atomic for visibility but not rollback. A failed/unknown script must never report success. Avoid unbounded HGETALL/KEYS/SCAN, expensive validation of whole history, and fallible trailing writes.

Bound snapshot, metadata and input sizes; document provisional maximum state bytes, counters and reserved recovery headroom; use actual byte accounting, not just entry count. Validate stored field sizes before allocating/fetching unbounded bytes where feasible (HSTRLEN/atomic bounded read); reserve capacity before normal writes, allow recovery bookkeeping within its reserve, fail closed if no safe write possible. No claim that noeviction alone guarantees available memory/disk.

## 4. Ownership transitions and time

Owner IDs unique per runner instance (not workflow ID or reused worker label). Fences and revisions canonical positive decimal strings; choose documented bounded width and exact digit increment/comparison in TS/Lua, no Number/tonumber/INCR overflow or wrap. Initial revision 1 from bootstrap; first fence 1, increment only on fresh grant/takeover; increment revision on each durable state-changing operation. Retained released fence is last grant. Exhaustion fail closed with no reset.

Lease expiry in authority milliseconds via Redis TIME within atomic transition. Pin lease duration and renewal bounds, validate safe arithmetic, no local wall time as authority. Account for backward/forward clock jumps: detect inconsistent/uncertain clock evidence and pause; do not resurrect expired lease. A local conservative monotonic elapsed-time bound must prevent treating delayed response as a valid current lease. No time-derived fence. Serialize transitions per activation in process and serialize writer mutation+barrier across activations on same connection; bounded queue/backpressure, no global distributed lock.

| Operation | Preconditions and result |
|---|---|
| bootstrap (internal) | Verified never-used scope and authority continuity; exact initial checkpoint; compare key absence atomically; ready, rev 1, no owner; durable confirmation before success |
| readActivation | Verified scope/route; bounded exact snapshot; present/absent/uncertain, absence only if continuity and expected registration state establish it; missing known activation is uncertain |
| acquire | Compare expected revision and entire ownership record; active unexpired lease rejects competing grant, including same owner repeat; eligible ready/released/expired scope advances fence and revision; retain all evidence |
| takeover with unresolved/block | Persist or preserve recovery block and grant only recovery ownership if eligible; lifecycle recovery_required, no admission/effect authorization; return recovery_required or explicitly documented recovery-only evidence consistent with contract; no clean-running result |
| renew | Current exact source/owner/fence/revision, unexpired held lease, lifecycle compatible; extend authority expiry, same fence, new revision; draining/recovery state not cleared |
| beginDrain | Current valid owner/revision; active to draining, prohibit fresh admission, retain all unresolved/block state |
| release | Current valid owner/revision and drained or approved safe-retention policy; stopped with released fence, preserve unresolved/checkpoint/block; no implicit retirement |
| markRecoveryRequired | Current valid owner/revision; persist bounded reason, locator, block ID and authority timestamp; preserve prior unresolved obligations; do not replace an existing block in a way that loses evidence |
| reaffirmActivation | Compare exact expected current revision/record, owner/fence and continuity; non-no-op write tied to target; durability confirmation only; no ownership reset, permit or block clear |

Pin lifecycle matrix before implementation: ready unowned, running active lease with no block, draining held lease (block may be retained), stopped released fence (or explicitly supported initial state), recovery_required with persisted block. Expired lease remains stored evidence, not automatically released. Specify which recovery-only operations remain allowed; cannot turn recovery_required into running via acquire/renew/drain/release. Blocked/stopped state cannot restart without approved future recovery policy. No resolveRecovery implementation in this slice. A clean released activation may be reacquired only under verified same binding and lifecycle eligibility. All rejection responses must establish no mutation; malformed replies, missing state, continuity loss, impossible invariant or partial failure treated as uncertainty or durably persisted block, not success.

## 5. Dedicated durable writer

Inspect existing market-stream-service/redis-market.cjs options and backend ioredis integration before adding wrapper. Reuse explicit market route parsing/verification if suitable; the ordinary runtime role can reconnect and is not the durable writer. Dedicated connection to qualified standalone authenticated primary/selected DB with verified epoch/continuity; no fallback queue/cache, automatic failover, retry/resend, offline queue, transparent reconnect or pooled swap. Separate read/blocking connections. Confirm actual primary identity/role/DB and qualification, detect close/end/error and connection generation changes. Storage epoch is not Redis process runId; new primary runId after restart needs independent continuity and old-writer isolation, not automatic resume.

For every mutating operation:
1. Validate bounded inputs, eligibility and verified connection; hold exclusive use of writer until confirmation finishes. Capture connection generation and monotonic start, expected state/owner/revision.
2. Execute checked atomic script (EVALSHA with fallback only on confirmed NOSCRIPT; EVAL permitted for simple first implementation). No blind retry on timeout/error/lost reply. Decode bounded known result; known no-write rejection can return rejected without barrier.
3. For applied/recovery-required mutation, issue WAITAOF 1 0 <bounded-timeout-ms> on that exact connection; require exact local count 1 and verified unchanged primary/DB/connection. No unrelated operation interleaved. AOF always, no skipped rewrite fsync, no truncated load and noeviction qualified. Client command timeout must account for bounded server barrier and network budget.
4. Before exposing an owner lease as usable, verify exact resulting state/fence/revision still current and lease not expired using authoritative check and conservative elapsed bound; reject/pause if delayed response, new owner or authority loss. This is evidence at observation, not a permanent authorization. Every future protected mutation rechecks fence inside Redis.
5. On uncertainty, synchronously latch local scope/writer against new mutations, invalidate usable ownership handles, close/quarantine failed connection, retain bounded sanitized diagnostics. Do not claim durable recovery block unless confirmed. Readback may show mutation persisted but never retroactively produce success/permit. Reopen only as explicit reconciliation session with independent verified continuity and current ownership; do not clear latch merely on ping/reconnect. Allow narrowly authorized recovery/reaffirmation, never regular admission from this path. Define affected scope: if connection/authority identity uncertain, pause all scopes using it.

Reaffirmation must perform an actual new persisted write conditional on exact activation target revision/bytes and owner/fence; use bounded monotonic marker/unique attempt bound to target. Same writer barrier confirms that exact reaffirmation in verified continuous history. Specify marker/revision interaction: if changing only separate marker, retain logical target revision and bind confirmation to it; if incrementing revision, distinguish original target and resulting revision and prevent stale confirmation use. No unrelated write, readback or no-op HSET as proof. Validate exact checkpoint and retained obligations; no evidence of unsupported external references. This mechanism grants no execution, dispatch or ACK authorization. Do not claim it proves storage survives host loss or rollback.

## 6. Tests and acceptance

After qualification, use actual scripts on isolated harness-owned Redis only; test harness must verify executable/instance/namespace/DB/ownership before writes/faults, never kill shared Redis. Pure tests can be prepared without qualification. No production order, migration, SQL or active stream changes. Run focused new/previous suites and build/typecheck when authorized; if user requests no execution, report explicitly unverified. R1 expected suites have 33 backend identity, 29 producer identity and 9 authority codec cases; verify actual current counts. Earlier 58 are not evidence for changed head.

| Case | Required result |
|---|---|
| Bootstrap concurrent same root | One durable initialization; existing root never overwritten; absent proof alone rejected |
| Two processes acquire simultaneously | One active grant, other known rejection or uncertain; exact fence/revision |
| Fence/revision > 2^53 and max width | Exact monotonic digits, exhaustion no wrap |
| Renew, duplicate acquire, drain, release | No fence reset; correct lifecycle; stale/expired owner rejected |
| Takeover after expiry or release | Higher fence; stale previous owner cannot mutate; no unverified replay |
| Unresolved/blocked takeover | Block and original evidence retained; only recovery operations |
| Wrong root/source/epoch/group/DB, corrupt bytes/type, TTL | Fail closed; no default reconstruction |
| Missing known state or rolled-back continuity | Uncertain; cannot bootstrap from absence |
| Concurrent renew vs release/drain | CAS exact state; no stale success |
| Lost reply before/after mutation; disconnect before/during barrier | No confirmed applied or usable ownership from ambiguous reply; local pause |
| WAITAOF insufficient count/timeout, malformed script result | Uncertain, no success |
| Writer queue interleaving, reconnect | Mutation+barrier stay on same uninterrupted connection; no silent resend |
| Lease expiry/clock jump during barrier | No stale usable grant; revalidate and pause |
| Confirmed recovery block across restart/takeover | Persisted exact block and fence; no erase |
| Reaffirmation on current record vs stale record/no-op | Real conditional write and barrier only; stale fails; no permit |
| Capacity/wrong-type/script preflight | No unsafe partial success; recovery reserve |
| Same tenant different workflow/activation | Isolation; no cross-scope mutation |
| Legacy runtime | No changes or imports from active execution; no new DB/broker requests |

For recovery state tests use explicit verified isolated fixtures with unresolved evidence; do not create fake strategy claims or outcomes. Full executing-claim readback and fault cases completed in A2.4. Independently record expected revisions, fences, exact bytes and digests, authority identity and barrier observations. Distinguish process crash test from power-loss guarantee. Preserve sanitized failure evidence. Record actual tests/builds and CI status. Instrument pre-read/CAS script, barrier, post-confirm validation and total latency separately, p50/p95/p99, under single and competing activations. Lease operations amortized; zero synchronous SQL; future event admission target one atomic transition + barrier, not a guarantee from this ownership slice.

## 7. Delivery sequence and exit

1. Confirm #1072 merge and focused R1 verification, Q1 gate evidence.
2. Pin layout, counter/lease policy, typed subset and verification interface; review against ADR.
3. Implement pure state codec and atomic ownership scripts with bounded checks.
4. Implement dedicated writer and activation reaffirmation; connect every public mutation to confirmation/uncertainty handling. No interim unsafe public authority.
5. Add isolated fault/concurrency fixtures, timing evidence and docs; review actual diff, merge only when required verification satisfied. Keep inactive.
6. Next A2.4 plan/PR: conservative single-inflight event admission, exact stored claim/predecessor/index readback, one-use execution permits and real source/pending/order checks. A3/B/C still mandatory before protected enablement.

Exit: durable fenced ownership subset correctly implemented, evidence and verification recorded, no active runtime integration, no weakened storage gate or fake full authority. No automatic trading, production readiness or exactly-once broker guarantee. This plan is documentation only; no code implementation, test run, qualification, PR merge or runtime change performed.
