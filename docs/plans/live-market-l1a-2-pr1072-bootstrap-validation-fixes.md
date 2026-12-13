# L1A-2 — PR #1072 review fixes and remaining implementation

**Status:** proposed, 2026-12-13. **Target:** dev documentation; implementation in existing [PR #1072](https://github.com/Coreza-io/coreza/pull/1072) if still open, otherwise a focused fix PR against dev. Reviewed head: 1333fc851f072e40d7c3a4fe5620f6239b526d6d (open, unmerged at plan creation). Re-fetch actual head before implementing. Parent [L1A-2 plan](live-market-l1a-2-atomic-event-ownership-and-admission.md), [R1 follow-up](live-market-l1a-2-pr1072-follow-up.md), [ownership and durable writer](live-market-l1a-2-ownership-fencing-and-durable-writer.md), [L1A-0 ADR](live-market-l1a-storage-decision.md).

## 1. Scope and findings

The current PR implements pure activation/bootstrap/event/ownership-state codecs, record readback, bounded identity encoder and lossless counter helpers. Previous R1 fixes remain intact. The mutable-state codec preserves the bootstrap checkpoint and rejects invented event progress. No Redis ownership transition or durable writer exists yet.

| Finding | Priority | Resolution |
|---|---|---|
| F1: reflectable symbol used as proof of decoded bootstrap | P2 | Module-private WeakSet membership plus immutable decoded value |
| F2: registration evidence does not independently bind the original checkpoint | P2 | Require explicit independently supplied checkpoint binding at prepare and decode boundaries; actual trusted verifier remains A2.2 |
| F3: valid snapshot is not authorized transition | P3 / deferred | Preserve distinction and require atomic previous-state checks in existing A2.2/A2.3 plan |

This consolidated plan includes F1/F2, focused verification and merge, actual atomic ownership and durable writer, and atomic admission. Only F1/F2 and pure fixtures belong in the current preparation PR; actual Redis work follows the prerequisite merge and verified Q1/V1.3 gate. F3 is addressed in the subsequent ownership implementation. No new dependencies, synchronous SQL, broker calls, active runner/producer changes, financial calculation changes or protected enablement in any of these slices. Redis calls are introduced only in the qualified isolated authority implementation.

## 2. F1 — Nonforgeable-by-copy bootstrap identification

File: coreza-backend/src/live/redis/activationBootstrap.ts, current lines 15, 40–45 and 110–117.

Current decoder freezes the canonical record and nested source/checkpoint/progress/state, and adds a private symbol property with value true. isDecodedActivationBootstrap checks that symbol and top-level frozen state. A symbol is discoverable through Reflect.ownKeys/Object.getOwnPropertySymbols and can be copied to another frozen object; it does not establish object identity.

Implement a module-private WeakSet<object> of successfully decoded bootstrap objects. Add only the exact canonical object returned after all validation, canonical-byte comparison and nested freezing succeed. isDecodedActivationBootstrap must test membership of the supplied object, reject null/primitives and wrappers/proxies/clones, and avoid property traversal on untrusted input. Preserve TypeScript nominal branding if useful, but use the symbol only as a type-level brand, never runtime authorization; no public function for adding arbitrary objects. Keep recursive freezing of the existing known nested objects. No global strong-reference cache, persistent token registry or new crypto secret. A new decode of valid bytes creates a new independently validated member. WeakSet membership is process/module-local evidence of this decoder's successful validation, not proof of operator permission, newness, storage durability or security against arbitrary code execution.

Preserve the existing canonical serialized format; runtime branding must not become a serialized field. activationState.ts should continue to require the genuine decoded bootstrap in encodeActivationState/decodeActivationState. No changes to L1A-1 event/run/action identity formats, namespace or digest rules.

## 3. F2 — Independently bind initial checkpoint

Files: activationBootstrap.ts, inlineRecords.ts if a shared bounded validator is useful, activationState.ts for integration only if required. Current BootstrapRegistrationEvidence contains source and evidenceRef. decodeActivationBootstrap reconstructs the canonical record using its checkpoint from stored bytes. That proves internal consistency but not that this was the approved checkpoint: substituting both bootstrap and mutable snapshot with another correctly hashed checkpoint can otherwise pass.

Extend the pure trusted-evidence input contract to require the independently approved initial checkpoint binding, not merely a reference or digest supplied by the stored record. Suggested shape (adapt to existing types): initialCheckpoint with stateRevision, variableRevision, appliedThrough fixed null, and artifact version, byteLength and SHA-256 digest. Require the supported inline artifact version, valid positive bounded byte length, canonical lowercase digest, exact revision strings and null watermark. Reuse existing readInlineCheckpoint for actual artifact byte validation, avoid duplicate hashing and unnecessary copying. Check all expected fields against validated checkpoint; never infer missing expected values from stored state. A raw-byte digest alone would not bind the state/variable revisions; include those and version/length/position. Do not introduce a separate signature scheme, database, external reference store or engine normalization.

- prepareActivationBootstrap must reject a caller checkpoint differing from the independently supplied binding, even if self-consistent and correctly hashed. The proposal grants no ownership.
- decodeActivationBootstrap must require the same expected binding and verify exact source, evidence reference, checkpoint metadata and validated bytes before registering object identity in WeakSet. Missing/malformed/mismatched evidence returns null; no permissive old-signature fallback. Preserve original canonical persisted v1 bootstrap/state bytes when the approved input is unchanged; the new independent evidence is a verifier input, not a second self-asserted persisted proof.
- Mutable state continues to compare its checkpoint against the genuine immutable decoded bootstrap. Reject a coordinated replacement of bootstrap and mutable state under the original independent evidence.
- Update all affected pure call sites and fixtures; do not silently invent an approved checkpoint from a retrieved record. Test fixtures may derive their expected digest from the independently constructed known checkpoint before constructing/mutating stored records. Production A2.2 must obtain this evidence from a trusted control-plane verification boundary bound to source, registration/newness, checkpoint and authority continuity. A caller-created object, Redis absence, stored evidenceRef or digest is not authorization. No production verifier or runtime wiring in this fix.
- Keep existing byte limits, canonical validation, no aliasing and exact-byte readback. Treat failed decode of an expected record as invalid/uncertain, not verified absence or permission to initialize again.

## 4. F3 — Carry forward actual transition guards

Snapshot codec must not claim that a structurally valid fence/revision, expiry or recovery block was obtained legitimately. No owner lease authorization from codec output alone. Retain positive decimal 32-digit counters and existing v1 state subset. Actual A2.2/A2.3 must implement verified registration/continuity, atomic exact prior-state compare-and-set, authority TIME, unexpired current owner/fence/revision, monotonic grant/revision rules, legal lifecycle changes, preserved checkpoint/progress/unresolved block, same-connection WAITAOF and uncertainty latch. See the existing ownership and durable-writer plan. Do not implement fake transition success, permits, block resolution, or future event progress here.

## 5. Focused acceptance fixtures

Extend coreza-backend/tests/live/authorityCodecs.test.ts, keeping earlier fixtures and producer/backend identity parity. Add cases:

| Scenario | Expected |
|---|---|
| Genuine decoded bootstrap and normal state round trip | Accepted |
| Frozen clone, copied all own symbol descriptors, prototype wrapper, proxy or fabricated object | Rejected by membership check; encode/decodeActivationState reject it |
| Separate successful decode of same approved bytes | Accepted as separately validated object |
| Failed decode or preparation-only record/object | Never receives validated membership |
| Mutation of decoded nested source/checkpoint/progress | Cannot modify retained evidence |
| Correct approved checkpoint binding | Prepare/decode succeeds, unchanged canonical persisted bytes |
| Missing or malformed expected binding, wrong version/length/digest/revision/position | Rejected; no fallback |
| Correctly rehashed different checkpoint under original evidence | Both preparation and readback reject |
| Same artifact bytes but changed state or variable revision | Rejected |
| Coordinated substitute bootstrap and mutable state | Rejected against original independent binding |
| Altered source or registration evidence | Rejected |
| Existing counter, lifecycle, canonical-record and event/identity tests | Remain unchanged in behavior |

Use independent fixture inputs and adversarial copies, not just a test of the same helper against itself. Verify no reflected marker is sufficient; freeze a modified clone carrying any discovered symbols. Preserve exact expected event/run/action golden answers. Run focused suites and typecheck/build when authorized; if skipped, explicitly record pending results rather than claim pass. Earlier 58 passing A1 cases are not verification of updated #1072. Previous review counted 77 expected cases before these fixes; report actual current totals if executed. No Redis, broker or Supabase access for pure fixtures.

## 6. Focused verification, merge and qualification

Review F1/F2 changes in #1072, verify focused tests/builds as applicable, merge only with explicit approval. Do not expand #1072 to actual Redis ownership. Q1/V1.3 qualification remains outstanding: isolated transport, disposable crash/uncertain confirmation, persistence/capacity and startup evidence; prior matching WSL2 Redis 8.0.5 candidate audits are insufficient. Existing plan [Q1](live-market-l1a-2-pr1072-follow-up.md#3-q1--minimum-v13-gate-before-r2-redis-integration) controls qualification. Never target/kill active Redis or bypass probe safeguards. After prerequisite merge and qualification, implement the remaining phases below in separate focused PRs. No protected activation or automatic replay.


## 7. Consolidated execution sequence

| Phase | Current status at plan update | Deliverable / gate |
|---|---|---|
| F1 — WeakSet validation | Fix planned | Implement section 2 and adversarial fixtures |
| F2 — Independent checkpoint binding | Fix planned | Implement section 3 and substitution fixtures |
| Focused verification and merge #1072 | Pending | Review final diff; verify focused suites and builds, then merge with explicit approval |
| Q1 — Minimum Redis qualification | Pending | Complete existing V1.3 evidence requirements before actual authority integration |
| A2.2/A2.3 — Actual atomic ownership and durable writer | Next implementation after prerequisites | Implement section 8 in new PR |
| A2.4 — Atomic event admission | Subsequent implementation | Implement section 9 after ownership/durability acceptance |
| A2.5 — Combined validation and completion | Pending | Verify all ownership/admission invariants, faults and timing; then proceed to A3 |

Re-fetch PR/branch state before each phase. The sequence is actionable but does not authorize merging #1072 automatically or marking unexecuted tests passed. Q1 qualification can be performed independently of pure fixes; use only approved disposable environments, never modify or kill the active Redis instance.

### 7.1 Focused verification before #1072 merge

From the actual checked-out PR head, with dependencies available, run the following when authorized (Windows PowerShell from repository root):

```powershell
cd coreza-backend
npm test -- --runInBand tests/live/eventIdentity.test.ts tests/live/authorityCodecs.test.ts
cd market-stream-service
npm test -- --runInBand tests/liveEventIdentity.test.ts
```

Check actual package test scripts and verify both backend and market-stream builds/typechecks using their existing commands. Record exact head, suite counts, results and any skipped verification. Confirm backend/producer mirrored identity encoding, canonical persisted bytes and no active runtime imports. No Redis connection is required for these pure fixtures. If user directs that tests/builds not be run, record the verification gap and retain the outstanding readiness gate; do not mark verification complete. Merge only when explicitly approved; do not silently use an unmerged head as dev.

## 8. A2.2/A2.3 — Actual atomic ownership and durable writer

The [dedicated ownership/durable writer plan](live-market-l1a-2-ownership-fencing-and-durable-writer.md) is normative for implementation detail and fault matrix. This section incorporates its remaining work into this consolidated plan. Start after #1072 is merged and minimum Q1/V1.3 gate is verified in the intended isolated environment. If qualification is blocked, design/pure helpers only; no runtime integration. Use actual reviewed codecs, not a separate prototype.

### 8.1 Storage layout and verified registration

Pin a versioned bounded Redis hash layout at the existing stable activationRootKey, containing immutable bootstrap bytes and approved checkpoint evidence, mutable state, reaffirmation marker and bounded quota counters. Reserve future claim and event index fields. Preserve original binding and exact checkpoint; no creation from Redis absence or self-asserted evidence. Require independent new-scope proof and continuity verifier bound to source, authority epoch/DB and original checkpoint. Reject wrong type, unexpected schema, expired key TTL, missing known activation, altered binding or inconsistent state. No deletion or TTL of safety records. No full hash scans. Reserve recovery headroom and validate size/count limits. Do not silently enable a production control-plane path.

### 8.2 Actual atomic ownership

Implement narrow typed authority subset and checked Lua transitions (or justified equivalent) for bootstrap, readActivation, acquire, renew, beginDrain, release, markRecoveryRequired. Use Redis TIME and exact prior-state CAS, revision and ownership/fence comparisons, canonical positive decimal counters with 32-digit limit (no floating-point conversion or wrap), independently verified epoch and source. First fence 1; increment only on new grant/takeover; retain last fence across release/restart. Require current unexpired owner on applicable mutations; no resurrection of expired lease. Pin lifecycle matrix and bounded lease policy. Takeover with unresolved/blocked state is recovery-only; preserve every block and obligation. No implicit reset, resolution or replay. No fake readDelivery absence. Validate all arguments and state before final atomic write; Lua visibility is atomic, errors do not roll back prior writes.

### 8.3 Durable writer and uncertainty

Implement dedicated explicit market Redis connection without fallback, transparent reconnect, offline queue, auto-resend, or retry after ambiguous result. Serialize the mutation and local WAITAOF 1 0 with bounded timeout on the same writer; verify exact primary/DB/epoch/connection generation and local fsync count 1. Known no-write rejections are distinct from uncertain mutations. Require confirmed mutation before applied/recovery_required result, and recheck lease/fence eligibility before exposing usable ownership. On unknown reply, insufficient confirmation, timeout, connection change or inconsistent state, latch the affected scope/connection and pause. Do not infer durability from readback. Implement conditional non-no-op activation-only reaffirmation of the exact current target under verified continuity and fence; same writer confirmation, no execution/dispatch/ACK permit or clearing recovery blocks. No active runner calls.

### 8.4 Ownership verification and exit

Use actual production-intended scripts against approved disposable Redis only. Test concurrent grants, stale owner, expiry/takeover, renew/drain/release races, large counter precision/exhaustion, wrong binding/epoch/DB, missing known state, corrupt type/records, capacity, clock discontinuity, lost reply and failed WAITAOF, restart retaining fence/block, exact reaffirmation, tenant isolation. Assert exact durable state and previous-state CAS, not just success response. Measure script, confirmation and lease revalidation separately; no synchronous SQL. Keep actual test evidence, failures and unknowns. Accept A2.2/A2.3 only after reviewed code and required verification; no protected activation.

## 9. A2.4 — Actual atomic event admission

After section 8 acceptance, implement the remaining conservative admission subset from [parent L1A-2 section 6](live-market-l1a-2-atomic-event-ownership-and-admission.md#6-a24--atomic-claimadmission). This is a later implementation PR, not part of the #1072 pure fix. Use a qualified isolated single-inflight activation with trusted registration, source stream and consumer group continuity; no active WorkflowRunner or MarketDataSubscriber changes.

### 9.1 Claim storage and validation

Extend the ownership-only codec deliberately to support exact executing claim and oldest unresolved delivery, without relaxing existing checkpoint and scope invariants. Keep original event input bytes and deterministic identity from R1; bind EventClaim to exact predecessor checkpoint, admittedBy owner/fence, authority timestamp, delivery locator, event/run identity and semantic/raw digest. Pin canonical claim and index fields and versioned encoding compatible with TS and Lua. Implement bounded readDelivery validation of complete claim/predecessor/owner and both indexes, distinguishing verified absence from corruption/uncertainty. Require authoritative event-kind/provider validation for supported harness events, not only generic JSON shape. No new financial calculations or legacy parser changes.

### 9.2 Atomic fresh admission

Use current active unexpired owner/fence, exact expected revision, source/epoch/DB/group, running lifecycle, valid checkpoint, no block and capacity. Check existing claim and event index together before fresh predecessor validation. Exact redelivery supplies evidence only; timing-only variant retains original bytes; semantic conflict, index mismatch or conflicting binding persists recovery block where possible, otherwise uncertain. No overwrite or second permit. For fresh claim verify actual source entry and exact raw field, authorized reader/group PEL, no older pending/unread/unresolved delivery or unknown source gap. Do not trust caller boolean or infer continuity from stream IDs. A2.4 is conservative and restricted to provably controlled isolated order; A3 supplies full coordination/recovery.

Atomically persist executing claim, indexes, admitted watermark, oldest unresolved, revision and bounded quota accounting, with applied watermark unchanged. Use the same writer and durability barrier from A2.3. Issue opaque process-local single-use execution permit only from acknowledged fresh transition with confirmed same-connection fsync and current authority. No permits from readback, retry/reclaim, conflicting or ambiguous response, or reaffirmation. Local consumption must be one-use and reject stale owner/lease; no strategy execution or broker effect in this slice. Do not fake outcome/commit, release unresolved work, XACK, trim or publish history. The one unresolved claim remains a block on later admission until future C1 handling exists.

### 9.3 Admission acceptance

Test actual isolated scripts for two competing fresh claims, duplicate same/different owner, changed semantic input and timing-only redelivery, wrong source/group/entry, missing/corrupt index, earlier pending/unread/unknown ordering, checkpoint mismatch, capacity, lease expiry/drain/takeover, interrupted/lost reply before/after write/barrier, restart retaining exact original claim and predecessor, one-use permit consumption and tenant/workflow isolation. Check that every uncertainty produces no new permit. No mock-only claims of atomic Redis correctness. Measure actual fresh admission script + local durability barrier p50/p95/p99, round trips and record sizes; one atomic mutation plus confirmation is target, not an assumed result. No synchronous SQL.

## 10. L1A-2 exit and later roadmap

A2.5 combines focused code/build review, isolated actual Redis fault/concurrency tests and performance evidence. Complete L1A-2 only after F1/F2, prerequisite qualification, ownership/durable writer and admission have passed applicable acceptance. No protected live/paper execution until A3 ordered source recovery/retention, B1/B2 OMS and fill reconciliation, C1/C2 outcome/ACK/history, integrated validation and explicit operator approval. Preserve current trading/financial paths and protectedReady false. No host-loss, failover or universal exactly-once guarantee.

This consolidated plan update is documentation only. No code, test execution, merge, Redis qualification or runtime changes performed.
