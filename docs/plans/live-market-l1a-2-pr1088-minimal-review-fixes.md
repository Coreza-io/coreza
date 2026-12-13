# PR #1088 — Minimal A2.2/A2.3 review fixes (no testing in this pass)

**Status:** proposed targeted follow-up to [PR #1088](https://github.com/Coreza-io/coreza/pull/1088), 2026-12-14. Reviewed head `85289a717afb7c504b87d66c770385513607de79`, base `7e24d359e76fe4c8a9d4fb1dee7871d2f3d978ea`. Open, draft, unmerged at planning. Apply to the existing PR branch, not a new implementation PR. Re-fetch actual head before editing. Source: [approved A2.2/A2.3 plan](live-market-l1a-2-2-3-fenced-ownership-durable-writer-implementation.md), EventLedger and Redis-first ADR. Root AGENTS.md applies.

**Maintainer scope:** minimal targeted changes; no testing in this pass. No new test suite, fixture expansion, test execution, Redis operations, builds or benchmarks. Read-only source/diff inspection is appropriate. Keep D1/D2 actual acceptance and Q1 intended-deployment qualification outstanding; no waiver, no claim of verified completion and no merge/activation authorization. Update PR description and existing plan status to distinguish fixes implemented by static review from deferred verification.

## 1. Current state and disposition

The PR already implements actual inactive ownership and writer code; preserve the six-field root, canonical codecs, independent journal, bounded Lua, 32-digit fences, exact same-connection WAITAOF and quarantine behavior. Do not redo #1075 or A2.2/A2.3, change financial calculations or wire active execution.

| Finding | Current source | Action |
|---|---|---|
| F1 (P1.1) writer boundary bypass | durableWriter.ts:92–108,162–205,299–339; public raw open/mutate outside queue | Fix now |
| F2 (P1.2) clean expired recovery session cannot acquire | redisOwnershipAuthority.ts:289–344; ownershipTransitions.ts:118–141 | Fix now, narrow recovery-only takeover |
| F3 (P2.1) repeated full target verification | durableWriter.ts:213–243,299–339; authority snapshot:201–219 | Document and defer optimization until measured |
| F4 (P2.2) repeated full-budget headroom check | durableWriter.ts:231–239 | Retain conservative safety check for now, document semantics and deferred correction |
| F5 (P2.3) blocked active owner cannot drain | redisOwnershipAuthority.ts:355–395; ownershipTransitions.ts:149–168 | Fix now, recovery-only drain |
| F6 (P2.4) integration fixture and acceptance absent | Entire PR adds no test files | Deferred explicitly at maintainer request |

F3/F4 are performance/availability concerns, not evidence of unsafe success. Without runtime measurements or a reliable physical capacity model, changing those guards is riskier than keeping their conservative behavior. This plan deliberately does not promise to resolve them through unverified caching or weaker memory checks. If a demonstrated functional regression requires a scoped correction, record it separately. F6 remains mandatory before D1/D2 acceptance, not work for this no-testing pass.

## 2. F1 — Close raw writer bypass (first)

**Affected:** durableWriter.ts and redisOwnershipAuthority.ts only, plus minimal private types if necessary. Existing public entry point openIsolatedRedisOwnershipAuthority remains unchanged for callers.

The current low-level exported class can be opened with a target and called directly with raw root/prior/next-state arguments; run() only serializes cooperative callers. A TypeScript private constructor alone does not protect exported open()/mutate().

- Keep a single validated construction path that checks independent owner/scope/consumer approval, journal identity and reservation state, and target continuity. Raw Redis connection/session creation and arbitrary-key mutation must not be independently exposed as a supported callable API.
- Make raw mutation an implementation-private operation, reachable only from the approved authority through its exclusive serialized job. A minimal private closure/capability or co-location of the low-level entry point with the façade is sufficient; do not introduce DI framework, new service, generic locking layer or public trust-true flag. Prefer retaining existing modules; if necessary move only the code needed to make runtime privacy real, not a cosmetic renaming/private TypeScript annotation while leaving a bypass.
- If retaining a cross-module internal handle, ensure it can only be obtained after the actual approval checks; bind it to exact immutable owner, registered scope and journal. Bootstrap additionally requires that exact durable reservation, not a caller-supplied boolean. Never expose unrestricted writer/open/mutate via exported handle. Enforce one-use/current-job binding or structural exclusive invocation across the entire mutation + WAITAOF + post-check. No caller-invoked EVAL on the raw writer. A queue length/inFlight flag alone is not proof of the active job.
- Preserve existing bounded queue and cancellation behavior, read-only snapshot semantics, known rejection vs uncertainty, socket identity and post-confirmation validation. No new authority API for admission/ACK.

**Static acceptance:** trace every reachable mutation path from the approved construction boundary through scope/owner verification, reservation where required, exclusive queue, script and same-connection barrier. No exported bypass that accepts arbitrary root/next bytes. No parallel pair or unconfirmed applied result. Do not claim this is a sandbox against arbitrary same-process code with direct Redis credentials; this is an internal supported API invariant.

## 3. F2 — Narrow recovery-only acquisition (second, alongside F5)

**Affected:** redisOwnershipAuthority.ts acquire/execute; ownershipTransitions.ts acquire and block-invariant branches. Keep existing state layout, codecs and EventLedger result union.

Current recovery mode rejects all unblocked scopes, including an expired held lease left behind after an uncertain renewal. It is safe but cannot establish a recovery block with a new owner. Implement the smallest checked branch for **independently approved recovery-only session, known initialized scope, exact observed expired held ownership, no existing block**, under verified continuity and old-writer isolation.

- Reuse acquire and existing RecoveryBlock/PersistedRecoveryBlock. For the specific eligible expired clean case, construct first block (existing reason unverified_authority; null blockingDelivery for synthetic ownership-only uncertainty; new UUID and sampled Redis authority time), higher fence/revision, draining recovery lease and lifecycle recovery_required. Do not invent an event claim. Return confirmed recovery_required, never applied normal runnable lease. Existing blocked takeover preserves exact original block. Other unblocked states (ready/released or unexpired held) keep the conservative recovery-mode rejection; broader reconciliation deferred to A3.
- Pass recovery intent through a trusted operation-specific branch/constant, not a public caller-controlled override. Lua must independently check exact previous canonical bytes, eligibility using actual Redis TIME, old unblocked expired held state, owner/fence/revision, first block reason/locator/time, new draining lease and recovery lifecycle. Modify the unconditional block-preservation check only for this narrow first-block creation and existing mark operation; never replace/clear an existing block. Use same recovery capacity reserve policy and one final HSET. Normal-mode acquire must not accidentally take this branch. Retain exact-byte comparison, unchanged initial checkpoint/progress, no floating-point counters.
- Confirm through existing writer and conservative current-lease revalidation. Any ambiguity => uncertain and quarantine. No automatic normal execution after restart; no readback-derived authority; no resolveRecovery in this PR.

**Static acceptance:** recovery mode + expired clean held state leads only to a fenced durable recovery block, or no successful grant on failed precondition/confirmation. Same owner with valid unexpired lease cannot be replaced. Normal clean grant and existing blocked takeover retain their previous contracts.

## 4. F5 — Allow recovery-only drain and release (same lifecycle changes)

**Affected:** redisOwnershipAuthority.ts beginDrain/release; ownershipTransitions.ts drain branch. Do not change markRecoveryRequired's existing first-block semantics unnecessarily.

When markRecoveryRequired moves a running owner to recovery_required it retains an active lease. Today beginDrain rejects that lifecycle and release requires a draining lease.

- Extend beginDrain only for current valid active lease with lifecycle recovery_required and existing block. Change status to draining, increment revision, preserve owner/fence/source/expiry, checkpoint/progress and exact block; retain lifecycle recovery_required, not running. Existing running -> draining unchanged. Already draining or expired/stale lease remains rejected.
- Mirror exact permitted branch in Lua with original owner/fence/revision/time checks and exact block preservation. Use recovery reserve and same writer confirmation. Return confirmed recovery_required for the blocked transition; no normal lease authorization.
- Reuse current release path for recovery_required+draining, preserve block and released fence in stopped state. Future blocked acquisition is recovery-only. No block clear or replay.

**Static acceptance:** valid blocked active owner can drain and then release without waiting for expiry, yet no blocked state can transition to running or erase evidence. F2/F5 branches use the same lifecycle invariants in TS and Lua.

## 5. F3/F4 — Avoid unmeasured optimization in this pass

The current verify() performs INFO/CONFIG/ACL and filesystem/capacity checks on both connections at snapshot, pre-mutation and post-mutation. The full unused memoryBudgetBytes is required each time; after storing a record this can reject even a logically budgeted operation. It is safe but conservative and may unnecessarily quarantine.

For minimal no-testing follow-up, keep current checks, explicitly describe memoryBudgetBytes as required spare physical headroom in current implementation (in addition to manifest payload allocation); do not advertise it as remaining capacity or guaranteed fit. Do not merely remove the post-mutation check, lower the reserve, cache target verification across uncertain sessions, or subtract payload bytes from physical Redis used_memory. Keep failure outcomes honest. Record these as **deferred** findings, not fixed.

When measurements are authorized, profile startup vs operation verification and measure single/contending roots, exact payload vs Redis allocator overhead, transient script copies and AOF/disk cost. Separate independently verified target/config qualification from essential per-transition identity, current permissions, source, lease and durability checks only with proven invariants. For F4 define a conservative physical budget and reserve model accounting for already retained allocations, prospective growth and concurrent writers, with preflight rejection and post-confirmation safety. Keep existing fail-closed policy until evidence supports change. Reuse the same architecture; no new capacity service or per-event broad audit redesign now.

## 6. F6 — Deferred verification, implementation order and exit

No tests added or executed, no runtime probes, no build or benchmark in this pass. The earlier PR's focused type/syntax checks and 62 baseline diagnostics are historical evidence only; do not report them as passing for the new head. Existing plan O1–O6, D1–D5, A1/R1 remain required. When authorized, add/run actual isolated entrypoint, independent process contenders, journal crash/restart, lost mutation reply, same-connection fsync failure, expiry/recovery acquisition/drain/release, ACL and bounded capacity verification. Specifically include F1 raw bypass and exclusive writer, F2 expired clean recovery, F5 preserved block; measure F3/F4 before optimization. Do not simulate away actual Redis acceptance.

Order: F1 boundary -> F2/F5 coordinated TS and Lua -> document F3/F4/F6 and status -> static source/diff review. No unrelated edits or new infrastructure. Expected affected source: durableWriter.ts, redisOwnershipAuthority.ts, ownershipTransitions.ts; only necessary internal helper/type changes. Leave journal/codec schema unchanged unless F1 requires a narrowly justified access guard. Update existing PR plan/status and body; retain draft while D1/D2 pending. If private-boundary fix requires a mechanical move, justify it; avoid rewriting existing logic. Rollback unused code by ordinary revert if needed, never erase persisted evidence.

| Exit item | Required now |
|---|---|
| F1 | Closed supported raw mutation bypass and enforced serialization by source review |
| F2 | Narrow confirmed recovery-only acquisition path by source review |
| F5 | Recovery-only drain/release preserves exact block by source review |
| F3/F4 | Explicitly deferred, conservative checks retained |
| F6/D1/D2 | Unverified, mandatory future acceptance |
| Q1 | Deferred as already approved, mandatory before protected integration |

Do not declare all six findings resolved or A2.2/A2.3 complete. No active trading, new synchronous SQL, financial/portfolio changes, new dependencies, broker requests, protectedReady change, PR merge or closure. A2.4 remains next after the ownership/durability acceptance gate. Documentation-only creation of this plan performed no source changes or testing.
