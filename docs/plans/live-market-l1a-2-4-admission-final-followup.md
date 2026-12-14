# L1A-2.4 — Admission final follow-up

Status: implemented for static review. Runtime acceptance remains open. Target existing PR [#1089](https://github.com/Coreza-io/coreza/pull/1089), branch `feat/l1a2-atomic-event-admission`. Reference head `0c9aec99`; refresh before implementation. Preserve original A2.4 plan and all acceptance gates. Minimal changes; no new tests, test execution, compiler checks, builds, Redis operations or benchmarks in this slice.

## 1. R1 — Renewal boundary contract

The prior F1 fix closes the gap between renewal and admission eligibility. Retain 30,000 ms lease, 10,000 ms ordinary renewal threshold, 17,250 ms admission-aware threshold and admission budget, 10,000 ms admission deadline, 6,000 ms consumption deadline, 1,000 ms consumption queue allowance and 250 ms clock tolerance. Time elapsed between snapshot and Lua can cause safe no-write rejection at the boundary.

Document future caller behavior: establish current activation, owner, fence, revision, lifecycle and renewal eligibility using validated authority state; explicitly renew when eligible and needed; retry only with the confirmed new revision and original input after a known no-write rejection. Generic `precondition_failed` is not proof of insufficient lease time. Bound retries; stop on uncertainty, recovery-required state or lost ownership. No nested or automatic renewal, stale revision substitution or active caller implementation in this slice. No source change required.

## 2. R2 — Simplify redelivery

In `coreza-backend/src/live/redis/redisOwnershipAuthority.ts`, `redelivery()` at reference head lines 394–428, remove `sameIdentityAndPayload` and `originalInput` selection. After existing inline-kind validation and trusted stream read, compare `raw` directly with `Buffer.from(claim.input.base64, "base64")`. Keep `isDeepStrictEqual` import if used elsewhere. Keep candidate validation, different-entry early rejection, stream proof, issuance checks and recovery block mutation unchanged.

Acceptance: exact duplicate, timing variant and conflicting candidate cannot replace retained bytes or receive a second permit; verified changed stream bytes or interrupted issuance may establish a block through existing durable transition; ambiguous proof remains uncertain. No additional Redis operations.

## 3. P3.1 — Writer module separation (included in current scope)

Mechanically extract `DurableOwnershipWriter` from `redisOwnershipAuthority.ts` to `coreza-backend/src/live/redis/durableOwnershipWriter.ts`. Move exclusively writer-owned helpers, types and constants; share only necessary internal types and helpers, with acyclic dependencies. Preserve existing public type exports and authority factory/frozen façade compatibility. Keep raw Redis clients and writer instance private; no public barrel export or new bypass path. Restrict internal writer import to authority and inspect call sites; module export alone is not an access-control boundary. Do not introduce a second writer, service, worker or connection.

Authority retains scope/ownership/fencing decisions, admission and redelivery, recovery and permit registry. Writer retains serialized queue, connection and target checks, ACL checks, Lua execution, same-socket WAITAOF, exact post-read, deadlines, clock validation and quarantine. Preserve callback wiring so quarantine/close invalidates permits. Preserve Redis route resolution, command arguments, ordering, timeouts, error mapping and socket continuity; do not weaken safety checks or rewrite logic. Keep existing schema and storage contracts. Static review moved code, imports, dependencies and public exports; runtime equivalence deferred to acceptance.

## 4. R3/R4 — Carry forward mandatory runtime acceptance

A2.5/A2.6 must establish independent enrollment and exclusive synthetic producer/consumer lifecycle, group start at 0-0, no trimming/recreation/reset/out-of-band writes, actual Redis ACL and first-pending proof. Verify concurrent admissions, duplicate/timing/conflicting candidates, stale revisions, lease boundaries, lost replies, disconnect after mutation, WAITAOF failure, restart, takeover, corrupted records and indexes, permit copy/forge/reuse/races/expiry, renewal/drain invalidation and quarantine. No replacement permit after consumption or restart. Preserve D1/D2 and all original plan requirements; do not mark these verified by static review.

F3 repeated target verification and F4 physical memory headroom remain deferred pending equivalent workload measurement; F6 fixtures remain part of combined acceptance. Preserve all current safeguards. Q1 intended-deployment qualification remains mandatory before active integration. Keep `protectedReady=false`.

## 5. Implementation order and files

1. Refresh PR head/base, read AGENTS.md and relevant skills; confirm scope against original plan.
2. Simplify redelivery byte comparison.
3. Document renewal boundary contract.
4. Mechanically extract writer and necessary internal dependencies.
5. Review module boundaries, unchanged Redis operations, callback wiring and exact diff.
6. Update original plan status and PR description; keep draft and acceptance gates open.

Expected files: `redisOwnershipAuthority.ts`, new `durableOwnershipWriter.ts`, original `docs/plans/live-market-l1a-2-4-atomic-event-admission-implementation.md`, and this follow-up plan. Avoid changes elsewhere unless strictly necessary for internal type compatibility; document any deviation.

## 6. Verification, rollback and completion

Static source/diff review only under the inherited no-testing direction. No test files, test runs, compiler checks, builds, Redis operations, benchmarks, deployment or live effects. Record unrun checks explicitly. No changes to financial calculations, workflow execution, $vars, OMS, ACK, cleanup or active runner integration. Preserve schema 1/2 compatibility, original checkpoint, single claim, indexes, recovery reserve and exact CAS.

Rollback by reverting follow-up code; never downgrade, delete or reset retained schema 2 roots. Completion means static delivery of R1/R2/P3.1 and explicit carry-forward of R3/R4, not runtime correctness or merge readiness. Proceed to combined A2.5/A2.6 acceptance; no automatic merge or activation.

Source: prior review and plan at `0c9aec99`; latest head must be refreshed before implementation. Prior planning consulted root AGENTS.md (Karpathy), planning-and-task-breakdown and redis-core.

## 7. Implementation record

R1 is documented in the [original implementation status](live-market-l1a-2-4-atomic-event-admission-implementation.md#final-admission-follow-up). R2 now compares actual stream bytes directly with the retained bytes. P3.1 uses an internal writer module. The approved authority factory retains credentialed client creation and supplies it to the writer after checking approval and enrollment. The writer holds the clients and performs the existing connection checks, serialized mutation, same-socket confirmation, and quarantine.

Source and diff inspection covered the move and call boundaries. No runtime or compiler checks ran. D1/D2, A2.5/A2.6, F3/F4/F6, and Q1 remain open.
