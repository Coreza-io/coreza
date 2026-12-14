# L1C — PR #1093 plan-review refinements (R1–R4)

**Status:** proposed, 2026-12-14. Reviewed current dev `e863b2d5d3e08f68b32494ef1b5e4b3955402b6a`, PR #1093 head `35ff597b05debe1e380e8db89951d6b33b438315`, base `de7c10eda20892ef163813509240d69fbaec815a`, branch `feat/l1c-inactive-reliability`, open/draft/unmerged. Implement on existing PR branch after safely incorporating dev's plan-only commits. No merge authorization.

**Normative relationship:** [Consolidated implementation plan](live-market-l1c-and-remaining-reliability-phases.md), particularly §8A (H1/H2/M1/M2 and P0–P12), remains governing. This is a narrow follow-up requested after review of §8A; it adds four precise acceptance requirements, not a competing C1/C2 design. Where this document tightens §8A, apply both with the stricter safety rule. Preserve all outstanding implementation and acceptance requirements. Do not interpret completion of R1–R4 as completion of C1, C2, B2, I1/I2 or L1. Do not repeat already completed #1093 foundations.

**Scope:** minimal necessary changes, no new tests/fixtures, test execution, compiler/build, Redis/SQL commands, migrations applied, broker requests, benchmarks, hosted access or deployment. Static source/diff verification only. Keep protectedReady=false and no active protected trading, production activation, automatic legacy fallback or new infrastructure. No relaxation of $vars RAM lifecycle, financial/account isolation, exact Decimal economics, current durability/ACL/ownership checks or original qualification gates.

## 1. Findings, priorities and ownership

| ID | Priority | Current issue | Primary work package |
|---|---|---|---|
| R1 | High | Adding protected history migration to bootstrapVersions can block existing completed installations without an explicit forward upgrade | P1/H1 |
| R2 | High | A protected SQL activation could be passed to existing legacy WorkflowRunner entry/restart path; local mode is insufficient | P1/H2, P10/I1 |
| R3 | High | No-effect budget does not establish financial-effect budget; naive completion allocation exceeds 30s | P3/C0 and P7 |
| R4 | Medium | Local ACK authorization presence is not a distributed mutation guard | P6/P8/C2.3 |

Keep H1/H2/M1/M2, schema 4 ledger, exact checkpoint, completion, ACK, source v2, C2 publication/receipt/retention and inactive composition in §8A. R1/R2 refine H1/H2; R3/R4 refine the implementation still missing, not defects in code that already implements C.

## 2. R1 — Explicit existing-installation upgrade and bootstrap lineage

**Evidence:** [setup/bootstrap-manifest.js:5–15](https://github.com/Coreza-io/coreza/blob/35ff597b/setup/bootstrap-manifest.js#L5-L15) currently stages two migrations, initial consolidated schema and archive; [setup/setup.js:1071–1128](https://github.com/Coreza-io/coreza/blob/35ff597b/setup/setup.js#L1071-L1128) classifies previous bootstrap lineage, checks interrupted manifest identity, then verifies all current bootstrapVersions on nonempty projects. [docs/SETUP.md:440–458,492–500](https://github.com/Coreza-io/coreza/blob/35ff597b/docs/SETUP.md#L440-L458) already prescribes reviewed explicit forward upgrades and recovery with original manifest. Protected migration currently unintegrated; variable_revision absent from consolidated schema as H1 documents.

**Selected approach:** keep setup's existing explicit-upgrade behavior and recovery safeguards. Do not introduce a migration manager, automatic database upgrade or blanket compatibility bypass. New installations get the full new manifest; older completed databases receive a documented, narrow forward migration before protected readiness. It is acceptable for setup to request an explicit upgrade when the new required schema is missing; make that intentional and actionable rather than mislabeling a healthy prior installation as interrupted.

### R1.1 Additive schema and manifest

- Complete H1 first: make the not-yet-applied protected history migration include compatible missing variable_revision metadata before the RPCs that reference it; if application history cannot be established, author a forward corrective migration and ensure dependency order works for both lineages. Never rewrite applied SQL, initial schema bytes or ledger history. Preserve nullable legacy metadata and no durable $vars values.
- Include the exact new required migration filename/version in bootstrap-manifest.js after archive migration; if multiple approved additive migrations needed, stage them in dependency order. Keep original manifest digest generation and exact staged bytes. Do not change initial migration identity or regenerate applied migration SQL.
- Extend existing database-contract/readiness inventory to verify relevant protected column types, constraints, activation marker, publication RPC signatures, guards, indexes and grants. If legacy-only readiness is intentionally supported, make it a distinct capability; missing protected contract can never authorize protected publication/claim. No general readiness refactor.

### R1.2 Explicit installer cases

| Installation | Required source behavior |
|---|---|
| Truly empty project, no previous incomplete intent | Stage current complete manifest and use existing explicit authorization path; verify exact versions and contract |
| Completed old installer bootstrap, both original versions present, new migration absent | Recognize prior valid lineage; report exact missing forward migration and link existing upgrade instructions; leave schema/ledger unchanged |
| Completed old bootstrap, new migration applied through approved upgrade | Verify all required current versions and schema, retain original completed-bootstrap lineage/evidence; do not require exact count of all historical/forward versions |
| Interrupted migration-intent/recovery-required/publishing/schema-verified | Keep original manifest identity/digest/contract and existing safety rules; require original installer or approved forward recovery, never treat as ordinary completed upgrade |
| Historical incremental installation | Existing nonempty contract and reviewed selected forward-migration procedure, no initial bootstrap replay |
| Unknown/inconsistent schema, wrong type, missing original migration, empty previously configured DB | Fail closed with existing recovery instructions, no auto repair/reset or inferred completion |

In setup.js, preserve verifyFresh's exact-ledger behavior for interrupted/new bootstrap. For previously completed old lineage, use minimal targeted missing-version diagnostics (existing error may be sufficient if it already gives exact migration and correct docs; avoid unnecessary code change). Distinguish required forward-upgrade versions from missing original bootstrap evidence without rewriting previous manifest or marking incomplete intent complete. Do not skip contract checking after an upgrade. If current setup cannot represent an upgraded completed lineage safely, record blocker and propose only narrow versioned metadata handling, preserving original historical evidence. No automatic remote migration push, history repair, reset or replay of full historical directory.

Update docs/SETUP.md bootstrap list, supported prior two-version completed upgrade path, exact migration ordering and dependency checks (including variable_revision), existing approved staging/remote verification procedure, and recovery wording that currently says both bootstrap versions. Instructions for future authorized use only; do not execute commands, access hosted DB or change a linked project in this cycle.

**Acceptance:** static trace empty/new, completed-old/absent and applied, historical incremental, interrupted mismatch, wrong lineage, unknown schema. A previously completed compatible upgraded installation can verify without resetting original identity; missing protected migration gives actionable upgrade, not silent readiness. Existing interrupted digest and explicit authorization protections unchanged. Actual replay, upgrade and privileges deferred.

## 3. R2 — Immutable activation mode and legacy runner exclusion

**Evidence:** [WorkflowRunnerManager.startRunner:39–89](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/services/workflowRunnerManager.ts#L39-L89) checks/replaces existing local runner, loads pinned snapshot, handles variable session, constructs normal WorkflowRunner; no protected mode check. [LiveStrategiesRepository.ts:23–44](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/repositories/LiveStrategiesRepository.ts#L23-L44) exposes ordinary claim/snapshot methods. [existing claim:224–239](https://github.com/Coreza-io/coreza/blob/35ff597b/supabase/migrations/20261206130000_run_scoped_execution_history.sql#L224-L239) marks workflow active when creating pending activation. H2 proposes marker at birth, so restart/routing must respect marker before enabling any protected activation creation.

**Selected approach:** existing manager + scoped repository read and trusted durable activation marker; no new manager, process registry, second scheduler or caller flag. The SQL marker is a routing prohibition for legacy execution, not permission to run protected. Exact Redis authority independently required for protected execution.

### R2.1 Trusted mode resolution

- Reuse H2's immutable protected_live_source marker from trusted atomic protected claim, exact tenant/workflow/activation/version/source binding; never infer mode from graph, environment flag, in-memory runner, executionId shape, user request or unverified Redis object.
- Resolve exact activation ID from trusted current workflow/activation relationship; match user/workflow/execution ID and pinned version. Where existing entry allows omitted executionId, check actual current activation rather than assuming legacy or generating an alternate ID. Preserve genuinely non-activation legacy/editor/backtest routes. If no activation can be proven where required, reject; missing marker column on deliberately supported pre-migration DB may allow legacy only via positively verified legacy-only contract, not generic query failure/unknown/null row. Do not mask protected lookup errors as ordinary snapshot fallback.
- Expose minimal repository method or extend existing trusted snapshot query with marker/mode if it preserves legacy reader semantics. No new per-event SQL query; check at activation start/restart/handoff and reuse immutable verified mode in existing session. Unknown/missing/mismatched required binding fails closed. Marker immutable under SQL guards; cannot downgrade/clear on stop.

### R2.2 Guard actual entry points

- Before any runner creation, local existing-runner reuse/replacement, variable session mutation, subscriber registration or live start, resolve trusted mode at WorkflowRunnerManager.startStrategy/startRunner or shared equivalent that all paths must traverse. Legacy path accepts only verified legacy activation (and compatible existing non-activation paths). Protected marker always rejects legacy runner construction, even if requested executionId matches a local runner; if incompatible runner already exists, stop/fence through existing lifecycle under recovery evidence, never silently reuse it. Do not create legacy run cache/random ID/ACK or publisher as a fallback.
- Audit actual call sites of startStrategy, direct new WorkflowRunner, scheduled live starts, startup/recovery/restart/resume and market registration paths. Require same invariant at any bypass, with minimal shared boundary. Do not assume WorkflowRecoveryService is a live restart worker merely because of its name. Ensure protected marker is checked before any default recovery/start logic that could route to legacy. Existing variable-dependent lost RAM always interrupts; no rehydration.
- Protected mode only routes to explicit independently enrolled C authority composition once available (P10); while protectedReady=false reject active execution. H2 trusted SQL claim/enrollment method remains inactive; no production protected marker creation via normal routes until all compatible readers/guards deployed. Missing marker proof or Redis target/epoch/source mismatch blocks startup, retains reporting/authority records, no alternate activation.
- Consider existing mixed-version deployment: an old backend does not know the marker. Require prior legacy processes drained/fenced or upgraded and compatible routing guards installed before permitting protected claim at rollout. SQL history write guard alone cannot stop a broker request. No protected account or market stream mixed with legacy writer. Preserve existing stop/drain and recovery records.

**Acceptance:** static call-path trace demonstrates protected-marked pending/running/stopped/restarted activation cannot enter ordinary WorkflowRunner or legacy market producer/ACK, even when local runner map empty or caller omits ID. Genuine legacy unchanged. Scope mismatch/lookup failure rejects; no authority minted from SQL marker. No protected active caller or new infrastructure. Actual restart/mixed-version safety qualification deferred.

## 4. R3 — Separate C1-A no-effect and C1-B financial deadlines

**Evidence:** [ownershipTransitions.ts:13–26](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/live/redis/ownershipTransitions.ts#L13-L26) defines lease 30,000ms, command 3,000ms, queue 1,000ms, sample 1,000ms, FSYNC 1,500ms within command, tolerance 250ms, admission work 10,000ms, consumption 6,000ms, consumption margin 7,250ms and admission lease budget 17,250ms. [consumeClaim/beginSyntheticOrderEffects:768–824](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/live/redis/redisOwnershipAuthority.ts#L768-L824) uses owner/producer and financial entry-age constraints; [writeFinancial:592–609, confirmFinancialWrite:637–655](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/live/redis/durableOwnershipWriter.ts#L592-L655) adds distinct mutation, barrier, verification and readback; authorize reserves consumption margin. [financial Lua:640–680](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/live/redis/ownershipTransitions.ts#L640-L680) bounds proof margin to existing admission budget. PR §16's nominal 17.25 + 1 + 4×3 = 30.25s exceeds 30s before reducer. Removing one read nominally gives 27.25s, **not a proven feasible budget**.

**Selected approach:** implement §8A.5's bounded C completion writer with explicit mode-specific required remaining time; no-effect step first. Reuse existing writer, exact CAS and fresh authoritative time checks. Keep v1–3/B1/B2 existing timing contract unchanged; C-specific checks only. No extra Redis writer, longer lease, global shorter timeout, weakening ACL/target or skipping WAITAOF.

### R3.1 Freeze actual budgets

| Mode | Required phase accounting | Gate |
|---|---|---|
| A no-effect | Admission queue + actual admission work + consume queue/work + bounded trusted reducer/capture + completion queue/work + clock/confirmation margin | Required before C-A permit |
| B synthetic order-bearing | A + bounded allowed effect inventory; per action intent/reservation, unique dispatch authorization, dispatch consume/evidence, financial root checks + final all-action outcome proof | Separate C-B eligibility; cannot inherit A |
| ACK/reaffirmation | Exact committed target and independently approved current nonexecuting recovery window, queue/work and same-socket confirmation | Not dependent on stale execution permit or fresh producer |
| Reporting/retention | Independent approved reporting/retention role, exact current durable state, bounded work and confirmation | Not counted in execution's market freshness; no execution rights |

Compute each budget from actual code control flow, not guessed throughput: enumerate every writer queue, verify() target/session checks (including filesystem/headroom), ACL probes, independent journal reads, Redis proof/mutation, fsync, postread, CPU/candidate serialization, clock/final margin. Existing overall work watchdogs encompass multiple commands; don't double count contained FSYNC or admission/consumption phase queue and tolerance. Don't omit actual admission queue before sample or source acquisition elapsed time. Only count overlapping work as overlap where proven. Record finite maximum number of action slots and allowed retries in step B, no unbounded external effect or preparation wait.

At each step use minimum conservative remaining time of current owner expiry, producer grant expiry, original entry-age deadline (entryMs + approved maxAgeMs, exact bounded ID parsing), local session/deadline and any financial attempt deadline. Actual Redis TIME and monotonic local elapsed/clock tolerance must agree; earlier snapshot bytes may serve as expected CAS but never a fresh clock sample. No resetting absolute deadline at later queue jobs. Require remaining budget before permit, again at consume, before each financial action/dispatch, before outcome freeze/queue/EVAL/final HSET and after confirmed readback. Reserve enough for all remaining mandatory work, including completion after financial dispatch, not merely current action. Use explicit trusted immutable mode and bounded effect slot inventory, no client numeric budget. Reaffirm/ACK uses current independent authorized recovery, not extended old execution deadline.

### R3.2 Actual completion path, not just arithmetic

- Implement named C outcome writer per §8A.5–7; reuse consumed exact root/claim bytes where final Lua freshly verifies root/source/PEL/raw/fence/revision/predecessor/clock. Current verify/ACL and postread semantics must remain satisfied. Eliminate redundant full pre-read only if all exact/fresh invariants are checked in actual mutation and same socket/qualified target proof. Preserve current clock rollback detection. No stale-sample exception to old mutate.
- Use bounded C work/queue deadline, reject before possible write if known no-write, latch uncertainty after possible EVAL or external effect, never infer no-write from timeout. Ensure watchdog also prevents continued local authorization after timeout; server script checks absolute deadline and margin independently. Same socket WAITAOF and exact postcondition. No result success after deadline. If actual command/verification sequence cannot fit 30s under safe bounded contract, explicitly gate mode; do not extend lease, remove validation or claim a deadline cap proves availability.
- C-A enrollment has no financial allocation/effect context and genuine deterministic reducer; no caller assertion of empty actionIds. Complete actual no-effect ledger/commit/ACK path (P4–P6) with source-level budget evidence. A can remain an inactive callable path with conditional eligibility; runtime success and repeatability unverified.
- C-B separately compute and enforce whole-path margin, including B1 intent and authorize mutation/confirmation, dispatch consumption, all-action evidence enumeration, any synthetic state progression and outcome. Existing Lua margin limit, currentEffect revision checks and reserve semantics must be explicitly compatible with C schema and larger remaining-work requirement. Do not merely increase old margin constants or pass caller-controlled numbers. Retain all B1/B2 financial proof, account commitments, attempt identity and unknown-outcome blocks. If B can't fit, reject before minting financial effect or reservation/dispatch authority, leave P7 partial with exact reason; C-A remains eligible only under own bound. No real broker calls or promise that B qualifies.
- Do not alter 30s leases/grants, 3s shared command timeout, 1s freshness or existing storage caps in this follow-up. Keep §4/8A 4-record/64KiB checkpoint/128KiB FULL/2MiB C root/64KiB reserve/5MiB ARGV limits with actual encoded preflight. Qualification later F3/F4/F6/D1/D2/Q1; measurement-dependent renewal/capacity/continuous I2 remains gated.

**Acceptance:** explicit A and B phase table tied to actual calls and code guards, independent eligibility and correct outcome/uncertainty semantics; no-effect success never qualifies orders. Any remaining path without defensible finite envelope clearly blocked. The budget is a static contract, not tested latency or guaranteed success.

## 5. R4 — Durable ACK state as publication-mutation boundary

**Evidence:** [eventLedger.ts:154–177](https://github.com/Coreza-io/coreza/blob/35ff597b/coreza-backend/src/live/eventLedger.ts#L154-L177) defines local AckAuthorization and retained receipt/committed/quarantined records. Existing authority permits bind exact root/activation revision; C1/C2 receipt transitions not yet implemented. §8A.9 already prohibits mutation while executing or ACK authorization in flight. Another process cannot observe a local authorization reliably. Redis exact CAS detects change but would still invalidate an issued handle if unrelated mutation were allowed.

**Selected approach:** durable ledger lifecycle predicate under same writer queue and exact prior-root CAS, no new lock, distributed local-handle registry, independent revision clock or new outbox.

### R4.1 Eligibility contract

For minimal finite C, inspect **all relevant retained activation records** (bounded four), not merely target history row. Publication-related Redis mutation is permitted only if no unresolved executing claim/effect and no pending or unverified ACK anywhere in the activation; all earlier retained dispositions needed for progression have confirmed receipts. Explicit independently approved retired state can permit limited receipt-only bookkeeping under exact resolved proof and no live execution/ACK handles; retirement alone never establishes ACK or trim eligibility. If doubt, defer mutation and retain bytes.

| Durable activation/event state | SQL exact publication | Redis publication receipt / cleanup / retention |
|---|---|---|
| Executing or unresolved claim/effect | Eligible prior committed FULL only | Defer all such mutations |
| Outcome committed, exact ACK still pending | Eligible committed FULL | Defer all such mutations |
| ACK uncertainty, absent receipt or unresolved disposition | Eligible immutable committed FULL if scope proof valid | Defer; require independent reconciliation/approved retirement |
| All required ACK receipts confirmed, no executing claim or pending ACK | Eligible | Allowed if independent reporting/retention role, exact CAS and dependency checks |
| Approved retired with unresolved ACK/effect evidence | Eligible committed FULL | Default defer; specifically authorized exact receipt-only bookkeeping if independently resolved authority and no active handles; never fabricate ACK, delete sole evidence or trim based on retirement |

SQL publication is not execution or acknowledgment authority; ambiguous response retains pending. No SQL call held inside Redis writer queue. Pending durable FULL bytes allow ACK based on confirmed outcome without waiting for SQL receipt, avoiding a circular dependency.

### R4.2 Implement in C1/C2 transitions

- Use existing schema-4 ledger record statuses (executing, committed/quarantined with null or verified receipt, durable block/resolution) and current activation lifecycle; no extra persistent lock. ACK authorization can be issued only for exact durable pending-ACK target. Re-read/reaffirm/ACK must be tied to that same record/current revision. After receipt confirmed, only retained evidence is returned, no new actionable authorization for already ACKed target.
- For receipt/cleanup/trim operations, verify independently approved role, same epoch/source and exact scope/obligation/SQL version before mutation, then enforce durable predicate **inside final Lua** over exact current slots/ledger. TypeScript precheck optional fast rejection, not sufficient distributed proof. Both normal and recovery roles obey predicate; recovery exceptions narrowly scoped with exact durable operator resolution and retained original evidence. Do not rely on local boolean, process-local ACK map, absence of pending PEL or elapsed time. CAS handles race with new admission; conflict returns known no-write/defer when exact, uncertain possible write retains all evidence.
- Use existing writer queue and bounded between-event opportunities to avoid starvation; prior SQL publication may finish while event executes, but keep immutable receipt candidate only as retryable local hint, durable FULL remains authoritative until confirmed receipt. If process crashes, reverify same exact SQL row and retry receipt at next safe eligible state. No new registry or durable duplicate outbox. Prior history receipt cannot invalidate an active completion/effect/ACK handle because eligibility remains false until complete disposition.
- Conditional payload cleanup requires confirmed exact publication receipt and all dependency/reference checks; safe sealed-source trim requires separate verified ACK receipts, exact source continuity/bound, producer unable to append, no reader/executing claim. Receipt-only exception never authorizes cleanup/trim. Preserve first block, pending history, original claim/checkpoint, reservations and safety tombstones as required. Keep initial protected history clear/expiry prohibited, eventual I2 disposal separate.
- Add explicit scoped status for deferred metadata mutation and pending bytes/count using existing bounded inventory, no new worker/service or high-cardinality metrics. Reuse fair RunSyncService step from §8A.9; no busy loop when durable state remains ineligible.

**Acceptance:** static trace concurrent prior SQL completion vs admission, executing effect, pending ACK, unverified ACK, exact confirmed ACK and recovery retirement. No background Redis revision changes during executing/pending ACK; once safe, exact publication receipt/cleanup can advance. Source/financial dependencies remain authoritative. No ACK inferred from SQL success, no extra lock or infinite retry.

## 6. Integration sequence and minimal affected files

| Work | Order | Expected files/areas |
|---|---|---|
| R1 + H1 | P1 | Existing additive migration(s), setup/bootstrap-manifest.js, setup/database-contract.sql, minimal setup.js diagnostics if needed, docs/SETUP.md, existing types |
| R2 + H2 | P1 and before any protected activation enrollment/start; P10 wiring | Existing claim SQL/repository, WorkflowRunnerManager and actual alternate entry/recovery paths only as needed |
| R3-A | P3 before P4–P6 permit/outcome | Existing ownershipTransitions, durableOwnershipWriter, redisOwnershipAuthority and C codec/registration; no global timeout changes |
| R3-B | P7 after A | Existing B1 proof/financial compatibility with C schema; explicit separate gate |
| R4 | Define in P6 ACK contract, enforce P8/C2.3 and P9 retention | Existing C ledger/writer/Lua and RunSyncService/repository, no second worker |
| Review | P12 | Record exact implemented/partial/missing findings, new commit(s), static checks and blockers in existing consolidated implementation record |

R1/R2/R3/R4 are refinements to work already planned. Do not finish only these refinements and stop with C1/C2 interfaces. Continue P1–P12 from §8A: M1/M2, actual schema4, no-effect reducer, atomic outcome+FULL, positive ACK and exact source continuation, reporting receipt/cleanup, safe sealed trim, synthetic financial compatibility and inactive composition where feasible. Prioritize P3–P6 core. If R3-B or actual broker/state/continuous I2 remains blocked, document specific reason and continue independent eligible no-effect/C2 work, no mock success. L2–L8 conditional roadmap unchanged.

## 7. Static acceptance and later qualification

| Requirement | Required static review evidence | Deferred future verification |
|---|---|---|
| R1 | Exact new/old bootstrap/upgrade branching and manifest/contract identity, safe missing-migration diagnostic, reviewed forward order | Fresh and upgrade replay, interrupted setup recovery, actual privileges |
| R2 | Every legacy start/restart/registration path excludes protected marker before side effects, unknown binding fails closed | Restart, mixed-version drain, stale runner and identity mismatch |
| R3 | Separate complete A/B budget/guard table, exact deadlines, no weakening, clear blocked mode | F3/F4/F6 timings/faults, same-socket durability, actual provider/state behavior |
| R4 | Durable state predicate in exact final mutation, no local-only gate, eligible post-ACK receipt and cleanup | Concurrent receipt/ACK/admission, lost replies, uncertain PEL and crash recovery |

No tests to write/run now, no compiler/build, actual migration application, Redis/SQL/broker access, benchmark or deployment. Inspect changed code, relevant existing tests as contracts, source/diff and call paths only. Do not claim runtime or production acceptance, actual safe continuous operation, measured speedup or exactly-once. Preserve parent §9–12 and D1/D2, F3/F4/F6, Q1, provider/portfolio and full integrated acceptance.

Rollback: unused inactive code only; if a migration has been applied or durable records exist, forward repair and compatible readers/guards, preserve original manifest lineage and all activation/source/journal/financial/ACK/FULL evidence. Disable protected admissions, no unsafe legacy fallback, no deleting pending history/reservations, no downgrading or resetting fences. No PR merge.

## 8. Planning record and limitations

Reviewed actual dev and PR #1093 head/base, consolidated §8A and prior review findings, root AGENTS.md, setup manifest/setup.js and docs/SETUP.md, WorkflowRunnerManager and LiveStrategiesRepository, existing eventLedger and authority/financial writer/transition budget code. Consulted repository planning-and-task-breakdown, software-architecture, redis-core, supabase, security-audit and Karpathy guidance. Chosen refinements: explicit forward upgrade (not auto-migration), durable marker routing exclusion, separate A/B budgets and durable ACK-based reporting predicate. Exact successful timing envelope, final SQL and legacy caller integration, actual supported state/provider, and runtime qualification remain unverified. No application changes, tests, PR changes or merge performed by this plan. This document supplements, does not replace, consolidated §8A.
