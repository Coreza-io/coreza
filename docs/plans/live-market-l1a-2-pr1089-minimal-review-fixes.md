# PR #1089 — Minimal A2.4 review fixes (no testing)

**Status:** proposed follow-up, 2026-12-14. Apply to existing [PR #1089](https://github.com/Coreza-io/coreza/pull/1089), branch feat/l1a2-atomic-event-admission, reviewed head 9e7bb8f773be07054d8051be443d086bde37b75e, base 75badf3d9803cb2f1cc547f80720382255669d9f. Open and unmerged at planning; re-fetch actual head before implementation. Follow root AGENTS.md, [A2.4 plan](live-market-l1a-2-4-atomic-event-admission-implementation.md), [remaining plan §4/4.1](live-market-l1a-2-remaining-redis-authority-implementation.md) and existing EventLedger contracts.

**Maintainer scope:** minimal surgical changes, no testing. No new tests/fixtures, compiler checks, builds, Redis operations, or benchmarks in this pass. Static source/diff review only. No new PR, merge, activation or production operations authorized. Retain A2.5/A2.6, D1/D2, F3/F4/F6 and intended-deployment Q1 as outstanding. Keep protectedReady=false.

| Finding | Action |
|---|---|
| P2.1 admission/renewal timing gap | Fix |
| P2.2 candidate ignored in redelivery classification | Fix |
| P3.1 authority module growth | Defer refactoring |

## 1. F1 — Align renewal eligibility with admission budget

Evidence: ownershipTransitions.ts:9–21,259–263,280–282,315–324; redisOwnershipAuthority.ts:356,381–383,580–586.

Current 30,000 ms lease, 10,000 ms renewal window and 17,250 ms admission lease budget leave a nominal 7,250 ms gap: admission requires at least 17,250 ms remaining, but renewal rejects until remaining <=10,000 ms. Network and validation delays can further reduce the usable time. No measured latency claim.

Use the existing explicit renew(owner, expectedRevision) operation and existing durable writer. Prefer a narrowly scoped admission-aware renewal branch: independently approved admission-capable normal session, running active unblocked owner and no unresolved claim. For this branch allow renewal at remaining <= max(RENEW_MS, ADMISSION_LEASE_BUDGET_MS), currently 17,250 ms. Retain the existing 10,000 ms window for ownership-only, draining, blocked or unresolved-claim renewals. A private operation selector (e.g. renewAdmission, sharing the existing renew Lua branch) can carry the trusted scope eligibility if necessary; Lua independently checks current running/active/unblocked/claim-free state and applies the corresponding threshold. Do not add a public override flag or new public API. A shared derived constant prevents TS/Lua drift. The approved factory and private writer remain the sole supported entry point.

- Apply identical inclusive window eligibility in TypeScript and Lua; for admission use the existing minimum budget unchanged. Select the applicable threshold from validated current state, not caller flags. If using an internal operation name, update its type and script map, retain all existing checks and argument/permission plumbing. No unrelated script changes.
- Keep exact owner, fence, revision, unexpired lease, Redis TIME, bounded sample, strictly increasing expiry, same fence, incremented revision, existing queue, same-connection WAITAOF and post-check. Never renew an expired lease or resurrect ownership. A rejected renewal must not mutate. Keep lease duration and admission/consumption deadlines unchanged.
- Caller explicitly renews before fresh admission when remaining time is insufficient, then retries with the newly confirmed revision. No nested queue operation, automatic retry, per-event renewal or stale expected revision substitution. Any intervening revision invalidates issued permits as today.
- This removes the fixed policy gap, not every possible delay or stale sample rejection. Do not promise continuous throughput or shorten safety margins without evidence. At 17,250 ms both admission and admission-aware renewal may be eligible; caller chooses one serialized operation; below that admission rejects and eligible explicit renewal can proceed.

Static acceptance: trace the same threshold and conditions in both languages for remaining >17,250, =17,250, between 10,000 and 17,250, <=10,000 and expired; ensure non-admission and unresolved/blocked states retain previous rules. Verify by reading source only, not executing scripts or tests.

## 2. F2 — Classify the actual validated candidate in redelivery

Evidence: redisOwnershipAuthority.ts:324–355 and 394–420. admit() detaches and validates candidate but redelivery(binding,snap,retained) ignores it, using only the retained claim and actual stream bytes. As a result a later-entry request can enter the retained claim's interruption path. Existing code prevents another permit, but request classification is imprecise.

Pass the detached validated candidate into redelivery. Use existing delivery/identity/source comparisons, semantic payloadDigest and exact input digest/base64/bytes. No new public result type or persistent fields. Compare duplicate identity before fresh predecessor checks, preserve independent source validation and existing stale owner/revision/drain checks.

| Candidate / evidence | Required behavior |
|---|---|
| Different entry in same verified source | Known no-write precondition_failed because one unresolved claim already exists; do not classify as redelivery, do not mark old claim interrupted solely because a subsequent entry was requested |
| Same delivery and exact retained bytes/identity | Exact duplicate; verify original actual stream bytes, group and consumer; no second permit |
| Same delivery and identity, equal semantic digest but different candidate bytes | Semantic equivalent (e.g. timing-only changes); verify original actual bytes, retain exact original claim; no second permit |
| Same delivery but conflicting candidate identity/semantic content, actual original unchanged and valid outstanding issuance | Known no-write precondition_failed; never create identity_conflict solely from candidate |
| Same delivery, verified actual stream bytes differ from retained bytes | Existing admissionBlock identity_conflict with original retained claim, same checked atomic script and barrier; if proof unavailable or mutation uncertain, pause uncertain |
| Same delivery, actual original unchanged but no valid original local issuance / established interruption | Existing interrupted_execution block based on original evidence, not on candidate conflict; confirmed recovery_required only after same-writer barrier and current checks |
| Existing recovery block / uncertain source, root or stream proof | Preserve existing fail-closed behavior; no permit or unsupported ack_only |

For same-delivery requests verify exact retained stream entry even when candidate content differs. Do not short-circuit a proven actual stream conflict into a benign duplicate. A candidate alone is not authority for a persistent block. Retain issued/consuming reservation semantics, original input and predecessor, claim/index/digest, fence, revision and quota. If valid original issuance remains and exact actual raw bytes match, reject without write for duplicates or conflicting candidates. If original issuance is no longer valid, existing independently established interruption logic may persist a block; do not suppress real interruption for same-delivery requests merely because candidate differs. A different-entry rejection does not establish that old work is healthy, or resolve/release the original claim; reconciliation remains through the original claim and existing recovery path. No additional source scan or producer/consumer mutation. No new claim, token, XACK, commit or execution.

Keep exact stored-vs-actual byte comparison as authoritative. Only use existing AdmissionResult rejection/recovery/uncertain categories; distinctions can be internal even when public rejection kind is shared. Avoid ceremonial classifications whose results are discarded: use the identity/semantic comparison explicitly in the decision path, with comments explaining identical public no-write result where appropriate. No new logging of raw payloads. Preserve current admissionBlock Lua checks and WAITAOF; modify script only if required by F1 or a directly related proven invariant.

Static acceptance: trace exact/semantic duplicate, same-delivery conflicting candidate with unchanged original, changed actual raw bytes, subsequent entry, lost issuance and ambiguous proof; no extra permit or overwritten claim. Check no-write paths cannot reach mutate and any recovery_required returned from this path requires confirmed mutation. No tests in this pass.

## 3. P3.1 — Defer structural work

redisOwnershipAuthority.ts is about 1,034 lines. Keep the module-private writer and frozen authority boundary. No file split, generic abstraction or broad cleanup for these two fixes. Future A3/OMS additions should use focused modules, not expand this file indefinitely. F3/F4 repeated verification and conservative physical headroom checks remain unchanged until measured.

## 4. Delivery and verification

Order: F1 (shared timing rule, matching TS/Lua) -> F2 (candidate-aware decision) -> update PR body and A2.4 implementation status -> static diff/source review. Expected source files only ownershipTransitions.ts and redisOwnershipAuthority.ts; documentation in existing A2.4 status. No new dependencies, Redis schema changes, journal/codec changes, active workflow wiring, financial calculation changes or sync SQL. Preserve AGENTS.md $vars and execution parity. Revert inactive code if necessary; never delete/downgrade retained evidence.

| Exit item | Acceptance in this pass |
|---|---|
| F1 | No nominal admission/renewal policy gap for eligible fresh admission, all existing safety checks retained |
| F2 | Candidate-aware classification, no second permit, only trusted evidence can establish durable conflict/interruption |
| P3.1 | Explicitly deferred, no refactor |
| Runtime acceptance | Not performed; D1/D2 and A2.5/A2.6 open |

When authorized later, add/run boundary renewal and lease expiry, concurrency and stale revision, duplicate/candidate/actual-byte differences, subsequent entry with retained claim, consumed/burned issuance and fault paths as part of the existing combined isolated acceptance matrix. No fixtures or tests added now. Existing #1089 source review/diff check is historical, not verification of the new head. No performance or runtime guarantees inferred. Keep draft pending acceptance; no merge authorization. Q1 remains mandatory before active protected integration. Plan creation only, no source implementation or runtime operations.

Root AGENTS.md and planning-and-task-breakdown and redis-core guidance consulted; applicable nested AGENTS.md paths returned 404. The scoped earlier-renewal policy and no-write different-entry handling are proposed minimal design decisions in this plan.
