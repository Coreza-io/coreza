# L1A-2.2 / L1A-2.3 — Redis atomic ownership, fencing and durable writer

**Status:** W1 protocol for review, 2026-12-13. [PR #1075](https://github.com/Coreza-io/coreza/pull/1075) merged into `dev` at `d2676d4b` and supersedes the overlapping #1072 preparation. The [delivery plan](live-market-l1a-2-next-atomic-ownership-and-durable-writer.md) controls phase entry. The [Redis-first ADR](live-market-l1a-storage-decision.md) and [EventLedger contracts](../../coreza-backend/src/live/eventLedger.ts) control the authority and durability invariants.

## 1. Gate and scope

W2 requires completed Q1/V1.3 on one explicitly approved isolated target. The [qualification record](live-market-l1a-2-redis-qualification-record.md) preserves the earlier disposable Linux and Compose evidence and lists the intended-target gaps. Use the [Redis runbook](../redis.md#qualify-a-disposable-redis-target) for qualification. Keep active Redis and its storage outside the procedure.

**Goal:** implement a real but inactive backend Redis authority subset that can initialize an independently authorized new activation, acquire/renew/drain/release ownership, retain monotonically increasing fences, persist recovery-required state and reaffirm exact activation evidence with same-connection local durability. A2.2 and A2.3 ship together because ownership success without durability would violate the contract.

**Out of scope:** atomic event admission and permits (A2.4), complete delivery/claim reader and ordered recovery (A2.4/A3), producer registration coordination, quarantine, ACK, OMS, fill/reservation/accounting, outcomes/history, retention/cleanup, automatic replay, actual WorkflowRunner/manager/MarketDataSubscriber wiring, legacy runtime, backtests, manual/editor/scheduled execution, new DB calls, dependencies or infrastructure. Keep protectedReady false. No fake outcome, claim, permit, XACK, broker call or operator-resolution stub. Existing PortfolioManager and async Supabase remain unchanged. This slice cannot execute a strategy.

## 2. Implementation structure

Reuse the merged [bootstrap codec](../../coreza-backend/src/live/redis/activationBootstrap.ts), [ownership codec](../../coreza-backend/src/live/redis/activationState.ts) and existing inline validators. Preserve the stable key, exact source and checkpoint binding, and deterministic v1 bytes. W2 files are scoped as follows.
- activationState.ts: bounded mutable-state and ownership codec, lossless counters, transition invariants.
- authorityKeys.ts only if needed: hash-field schema, quotas and reserved capacity; reuse activationRootKey.
- ownershipTransitions.ts (and bounded Lua source): checked atomic transition primitives; no separate prototype. Keep Lua bundled in actual backend build; avoid unconfigured runtime file-path dependencies.
- durableWriter.ts: qualified dedicated connection, serialized mutation/barrier, uncertainty latch, controlled read/reconciliation.
- redisOwnershipAuthority.ts: typed subset, lifecycle operations, activation-only reaffirmation, safe error mapping.
- focused backend tests and disposable real Redis integration fixtures, operator/evidence documentation. No producer code change required.

Expose the `LiveEventAuthority` subset `readActivation`, `acquire`, `renew`, `beginDrain`, `release` and `markRecoveryRequired`. Bootstrap is explicit and returns `TransitionResult<ActivationState>`. Acquisition with a null expectation returns a known `precondition_failed` rejection. Activation-only reaffirmation returns `TransitionResult<DurabilityConfirmation<Extract<RecoveryDurabilityTarget, { kind: "activation" }>>>`. Keep the future delivery reader and permit methods outside this interface.

## 3. Persisted layout and validated state

Keep one stable activation root: coreza:live:v1:activation:<tenantId>:<workflowId>:<reportingActivationId>. Neither epoch, graph, generation, owner nor group creates another root. Bind the entire SourceBinding, immutable registration proof reference and initial checkpoint. Do not trust caller-provided new_scope/evidenceRef merely because its shape is valid. Define a trusted verifier boundary supplying independent newness and continuity evidence from approved control plane (test-only harness proof for isolated scope). An absent key or same stored epoch marker is insufficient; no automatic bootstrap on recovery. Do not implement production control-plane registration in this slice. Reject unverified production use; no caller-supplied bypass flag.

The v1 hash has exactly six nonempty fields. It has no TTL.

| Field | Encoding and ceiling |
|---|---|
| `schema` | ASCII `1`. |
| `bootstrap` | Immutable canonical bootstrap bytes, at most 1,463,640 bytes including base64 and metadata. |
| `state` | Canonical mutable ownership bytes, at most 1,529,176 bytes, including the exact bootstrap checkpoint. Both progress fields and `oldestUnresolved` are null. |
| `reaffirm` | ASCII `-` until the first reaffirmation, then `<attemptUuid>:<revision>:<fence>:<sha256OfStateBytes>`, at most 167 bytes. |
| `clockMs` | Canonical positive decimal authority milliseconds of the last successful write, at most 16 digits and at most `Number.MAX_SAFE_INTEGER`. |
| `usedBytes` | Canonical positive decimal payload charge, at most seven digits. Count the UTF-8 root key, all field names and values, and charge seven bytes for this value itself. |

Read in one bounded script using `TYPE`, `PTTL`, `HLEN` and each named `HSTRLEN` before fetching fields. Recompute the charge and require the exact schema, immutable evidence and source. Recheck the same root in the mutation. Missing or extra fields, wrong type, any TTL on a present root, or unsupported progress/claim bytes leave the read uncertain. Reserve the future claim and event field names for A2.4. No root deletion, reset or full hash scan.

Use the bounded read to obtain exact prior bytes and a Redis time sample. TypeScript builds the canonical next bytes with the existing codec. Under an operation-specific Lua script, compare the entire prior record, then validate the candidate's allowed field changes, ownership, counter increments, capacity and the time conditions in §4. Lua may parse the bounded records for those checks. Redis writes the exact TypeScript bytes without reserializing them. Each mutation has one final `HSET` after all validation and response preparation. Return a fixed-size result tag and post-check the candidate bytes independently before returning success.

Cap each root and snapshot at 3 MiB and the sum of one script invocation's argument bytes at 5 MiB. Reserve 64 KiB of each provisioned root for the first recovery block and reaffirmation bookkeeping. A normal mutation must leave that reserve available while both the expected and candidate state are bounded. A recovery write must fit the root cap even when using the reserve. If it cannot fit, pause with uncertainty and retain the existing evidence. The isolated manifest preallocates root quotas within both tenant and authority totals, including the reserve. Q1 must supply those actual totals and account for allocator, write, AOF rewrite and disk overhead beyond the payload charge. Until then these are protocol ceilings only.

The harness verifier binds the manifest identity and authority epoch to the source, DB, approved checkpoint, registration evidence, owner and consumer mapping. Initialize a private independent journal with an enrolled never-attempted entry for every allowed scope. Require every contender to share that journal. For a bootstrap, create an exclusive attempted record keyed by the stable root and containing the registration proof reference, proposal digest and reservation UUID. Flush the file and directory before issuing any Redis write. After confirmation, create and flush an expected-existing marker referencing the same reservation, and retain the attempted marker. Verified absence requires continuous journal and Redis evidence and a trusted never-attempted entry. An uncertain reservation, missing/corrupt entry or known root, or possible rollback requires reconciliation. Keep the journal outside the Redis storage under test and require independent proof of continuity after restart or restoration.

## 4. Ownership transitions and time

The harness creates a fresh UUID owner for each runner instance. Fences and revisions match the codec's canonical positive decimal strings of up to 32 digits. Compare or increment digit strings in both TypeScript and Lua. Bootstrap starts at revision 1 and the first grant sets fence 1. A fresh grant or takeover advances the fence. Every logical state mutation advances the revision. Release retains the last fence. Exhaustion fails closed.

The isolated protocol sets a 30-second lease and opens renewal in its last 10 seconds. TypeScript derives the proposed expiry from the Redis sample. The mutation samples `TIME` again, rejects rollback below either the sample or stored `clockMs`, rejects samples older than two seconds, and verifies the expiry against the sample and the prior lease. Redis time at the mutation decides whether prior ownership is still eligible. Compare Redis time advancement against monotonic elapsed-time bounds bracketing the requests with a 250 ms tolerance. Uncertain clock continuity pauses authority use. Once a writer observes an expired lease, a later clock sample cannot revive it. A fresh writer requires independently verified continuity and a fresh owner ID. Before returning a usable lease, subtract monotonic time since the time sample and the tolerance from the available lease budget, and require a current authoritative check.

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

Follow the codec lifecycle matrix. A blocked takeover starts with a draining lease in `recovery_required` and returns the confirmed block, never a runnable lease. Recovery renewal retains that lifecycle and also returns the confirmed block. Ordinary drain starts only from running; release from recovery requires the harness to verify safe retention independently and keeps the block in stopped state. A subsequent acquisition of that stopped state can grant recovery ownership only. Reaffirmation remains available to the verified current recovery owner. A repeat block request preserves the first block and never treats readback as fresh confirmation. Resolve and replay remain later work. Exhausted counters, malformed snapshots and unverifiable state fail closed.

## 5. Dedicated durable writer

Inspect existing market-stream-service/redis-market.cjs options and backend ioredis integration before adding wrapper. Reuse explicit market route parsing/verification if suitable; the ordinary runtime role can reconnect and is not the durable writer. Dedicated connection to qualified standalone authenticated primary/selected DB with verified epoch/continuity; no fallback queue/cache, automatic failover, retry/resend, offline queue, transparent reconnect or pooled swap. Separate read/blocking connections. Confirm actual primary identity/role/DB and qualification, detect close/end/error and connection generation changes. Storage epoch is not Redis process runId; new primary runId after restart needs independent continuity and old-writer isolation, not automatic resume.

For W2 use `EVAL` directly and one writer slot across all scopes for the entire mutation, barrier and post-check. Permit at most 16 queued operations with a one-second wait before a known no-write rejection. Give `WAITAOF 1 0 1500` a three-second client deadline. A timeout after send leaves the result uncertain. Preflight permissions for the actual final scripts in W3.

For every mutating operation:
1. Validate bounded inputs, eligibility and verified connection; hold exclusive use of writer until confirmation finishes. Capture connection generation and monotonic start, expected state/owner/revision.
2. Execute the checked script with `EVAL`. Decode a bounded result. Only a proven no-write rejection can return without the barrier. A timeout or lost reply is uncertain and prevents an automatic retry.
3. Confirm every applied mutation or new recovery block with `WAITAOF 1 0 1500` on the same uninterrupted connection. Require `[1, 0]` through the existing fsync checker and reverify primary, DB and continuity before exposing the result. No unrelated write can interleave.
4. Verify the exact resulting state, fence and revision after confirmation. For a held lease, also require current authority time and conservative monotonic validity. For release, verify the exact stopped record and retained fence. If any check fails after a possible write, return uncertainty and pause; evidence of the historical write cannot authorize a current owner. Recheck the fence on every future protected mutation.
5. On uncertainty, synchronously latch local scope/writer against new mutations, invalidate usable ownership handles, close/quarantine failed connection, retain bounded sanitized diagnostics. Do not claim durable recovery block unless confirmed. Readback may show mutation persisted but never retroactively produce success/permit. Reopen only as explicit reconciliation session with independent verified continuity and current ownership; do not clear latch merely on ping/reconnect. Allow narrowly authorized recovery/reaffirmation, never regular admission from this path. Define affected scope: if connection/authority identity uncertain, pause all scopes using it.

Reaffirmation compares the exact target bytes, revision and current owner/fence, then writes a fresh attempt marker bound to the target digest. The logical revision stays fixed. Recheck the exact marker and target after the same-writer barrier. Issue only the activation durability confirmation under verified continuous history. A no-op, stale or foreign attempt cannot produce a confirmation. Readback supplies evidence only.

## 6. Tests and acceptance

After qualification, run the [W3 acceptance cases](live-market-l1a-2-next-atomic-ownership-and-durable-writer.md#5-w3--actual-tests-performance-and-acceptance) against actual scripts on isolated harness-owned Redis. Verify executable, instance, namespace, DB and ownership before writes or faults. Run existing regression suites and builds when authorized and keep their results tied to the tested implementation SHA. The historical [qualification record](live-market-l1a-2-redis-qualification-record.md) covers the preparation and tooling.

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

1. G0 is satisfied by the #1075 preparation merge. Finish Q1 on the approved target before W2.
2. Review the W1 protocol above against the merged codecs and ADR.
3. Implement atomic ownership scripts that reuse the existing codecs and apply the bounded checks.
4. Implement dedicated writer and activation reaffirmation; connect every public mutation to confirmation/uncertainty handling. No interim unsafe public authority.
5. Add isolated fault/concurrency fixtures, timing evidence and docs; review actual diff, merge only when required verification satisfied. Keep inactive.
6. Next A2.4 plan/PR: conservative single-inflight event admission, exact stored claim/predecessor/index readback, one-use execution permits and real source/pending/order checks. A3/B/C still mandatory before protected enablement.

Exit: durable fenced ownership subset correctly implemented, evidence and verification recorded, no active runtime integration, no weakened storage gate or fake full authority. No automatic trading, production readiness or exactly-once broker guarantee. This plan is documentation only; no code implementation, test run, qualification, PR merge or runtime change performed.
