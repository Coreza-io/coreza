# L1A-0 — PR #1070 contract remediation

**Target:** dev; implement in existing [PR #1070](https://github.com/Coreza-io/coreza/pull/1070), not a new runtime PR. Reviewed head: 40eb3a76b7851ce7e18ceeb4b669b8bf0cb37b86. **Status:** proposed, documentation only. PR #1069 is not a merge dependency. Replacement plan is available in [PR #1069](https://github.com/Coreza-io/coreza/pull/1069); existing [L1 plan](live-market-l1-event-ownership-and-order-reliability.md) and [0V validation](live-market-l1a-0v-redis-modernization-and-durability-validation.md) remain references. PR #1062 was discarded. Re-fetch latest #1070 and dev before editing; if already merged, use a focused follow-up instead.

## Scope

Modify only the two existing #1070 files: coreza-backend/src/live/eventLedger.ts and docs/plans/live-market-l1a-storage-decision.md. Preserve provisional Redis-first authority, current execution and portfolio paths, asynchronous Supabase history, conservative no automatic interrupted-event replay, existing logging and protected-disabled gate. No runtime Redis commands/scripts, migrations, dependencies, broker calls, financial calculation changes or rollout. A1 supplies mirrored producer types and identity helpers; A2+ requires minimum 0V qualification.

## F1 (P1) — Durable activation recovery state

Reviewed eventLedger.ts lines 169–232: RecoveryBlock and TransitionFailure exist, but the authority interface lacks a durable activation recovery lifecycle.

Define ActivationState with trusted source/epoch/generation, lifecycle (ready/running/draining/recovery_required/stopped), ownership and retained monotonic fence, exact checkpoint, admitted/disposed versus applied progress, oldest unresolved delivery, persistent recovery block and conditional revision. Distinguish verified absence from unavailable/uncertain reads. Add logical readActivation, markRecoveryRequired and resolveRecovery operations (names illustrative). A recovery-required response that represents durable state must follow confirmed persistence; if authority unavailable, stop locally and require authoritative reconciliation before resuming. Every mutation checks scope, current owner/fence where applicable, lifecycle and expected revision. Takeover and release cannot erase unresolved work or reset the fence. Persist gap blocks independently of PEL/ACK, including quarantine gaps. Resolution requires exact immutable evidence and approved disposition, no generic clear/reset; never returns execution or dispatch permission, never discards uncertain orders/reservations. Define operator reconciliation authorization and retain evidence across stop/restart. Actual store/lifecycle implementation in A2/A3.

Acceptance: restart/takeover with block, stale owner resolution, revision conflict, quarantine ACK with unresolved gap, missing authority evidence, and unresolved broker effect cannot permit new admission or replay.

## F2 (P1) — Durability after ambiguous write/confirmation

Reviewed ADR lines 11, 24–31: WAITAOF must confirm the write on its originating connection, but readback after disconnect does not independently prove original durability. Define a logical recovery durability barrier for ACK eligibility and other recovered obligations; no fresh execution/dispatch permit via readback.

1. Verify current storage epoch/continuity, source, generation/group, owner/fence and exact existing record/version/digest and all referenced obligations.
2. Conditionally persist a new, non-no-op reaffirmation write tied to the exact record and expected revision on the same qualified primary; do not overwrite conflicting data or advance state speculatively.
3. Confirm local fsync via WAITAOF on that writing connection, with required successful result and unchanged connection/authority. The new barrier must cover the retained obligations in the verified same storage history; do not treat an unrelated write or reconnect WAITAOF as proof. If continuity or referenced durable content is unknown, pause for reconciliation.
4. Only then authorize eligible ACK (or recover exact receipt); recheck fence/group/disposition at actual XACK. Lost/zero ACK response requires exact positive prior evidence or a safe retry of the exact ACK, not missing PEL alone. No new execution/dispatch authorization or reservation release from reconfirmation. Keep uncertainty explicit; never treat readback alone as durable commit.

Acceptance: lost admission/dispatch response never reissues permit; lost outcome/quarantine durability response cannot authorize ACK until barrier succeeds; stale owner, changed payload/version, missing artifact, epoch mismatch, timeout/disconnect or insufficient WAITAOF fails closed. Document logical transitions only; implement and benchmark during A2/C1.

## F3 (P2) — Checkpoint and history consistency guards

Reviewed eventLedger.ts lines 56–122. Explicitly require:
- Trusted tenant, deterministic run ID and exact immutable history version/digest match claim and payload or verified publication receipt.
- Artifact decoded byte length and digest match actual bytes or verified immutable reference; history artifact version/digest correspond to the exact FULL version, not merely an unrelated matching reference.
- State/variable revision and checkpoint content bound to original claim/predecessor; no reuse of same revision for different content. Applied watermark equals committed checkpoint progress, not quarantine/disposed progress. Preserve original immutable claim and input on redelivery.
- Publication verifies exact tenant/run/version/digest and prevents stale overwrite or deleting newer/only copies; verify references exist and are retained. Conflicts cause recovery-required, never silent replacement or ACK.

Acceptance: corrupted content, wrong length/digest, stale history receipt, cross-tenant/run reference, changed checkpoint under same revision and wrong watermark cannot authorize ACK or cleanup. Logical contracts and ADR only; runtime tests in later slices.

## F4 (P2) — Broker-specific fill identity scope

Reviewed eventLedger.ts lines 284–287. Account + executionId alone assumes account-wide uniqueness without adapter evidence. Add a versioned canonical fill identity scope supporting account, instrument, order, trading segment and composite scope as verified for each broker/environment. Use typed canonical components rather than ambiguous concatenation. Scope to canonical physical account including credential aliases; verify stable execution identity and treat conflicting economic content as reconciliation-required. If uniqueness or identity is unverified, do not silently dedup distinct fills or invent an execution ID from price/time/quantity. No change to quantity, fee, partial/cumulative fill or portfolio calculations now. Actual broker normalization, guarantees and fixtures in L1B-2.

Acceptance: same ID in distinct legitimate scopes remains distinct; replay of same verified execution is deduped; conflicting or ambiguous identity requires reconciliation; aliases for same physical account resolve consistently.

## Review and delivery

| Step | Required outcome |
|---|---|
| 1 | Re-fetch current PR head/base, update existing PR #1070 with F1–F4 |
| 2 | Align decision record and type contracts; document acceptance and deferred runtime work |
| 3 | Static review of exact changed files, no changes outside contract scope |
| 4 | Merge #1070 only after contract review; #1069 need not merge |
| 5 | Start L1A-1 identity and mirrored producer contracts; complete minimum 0V before A2 |
| 6 | A2/A3/B/C and integrated fault/performance/financial parity gates before protected rollout |

Check no mandatory synchronous SQL per event, no blind replay, no unconfirmed ACK, no loss of persistent recovery block, no assumption of universal broker fill ID uniqueness. Preserve all previous F1–F5 requirements from the original review (distinct from numbering in this remediation). Windows process verification timeout, isolated restart recovery, live baseline and deployment qualification remain pending; successful provider installation is not production evidence. No tests/builds or runtime validation performed for this documentation commit. No merge of #1070 or actual implementation authorized by this plan alone.
