# L4 follow-up fixes for PR #1115

**Status** — Proposed. All four fixes are open. This document covers implementation only.

The [second review of PR #1115](https://github.com/Coreza-io/coreza/pull/1115) examined [833e4ffc](https://github.com/Coreza-io/coreza/tree/833e4ffc57b32d11135d8da6987daeb2935980d6). This plan supplements [the original corrective plan](live-market-l4-pr-1115-fix-plan.md), specifically F1, F2 and F4. It lives on `dev`. Apply the changes to the PR implementation or its merged equivalent. File paths below start at `coreza-backend/src/` unless specified.

## Delivery order

| Order | Priority | Change | Completion condition |
| --- | --- | --- | --- |
| 1 | High | Require an exact SQL claim for inline jobs | A worker that loses the claim never enters the engine |
| 2 | High | Coordinate producer shutdown and outstanding reads | Every delivered ID is accounted for before a clean stop |
| 3 | High | Resume interrupted teardown for the same activation | A transient cleanup failure can recover without losing stop evidence |
| 4 | Medium | Reconcile queued manual retries | A matching request receives a truthful status for the original run |

Keep each change independently reviewable. Steps 2 and 3 share the same ownership rules and should ship together. Step 4 is independent. Keep the separate Redis batch and byte-budget trial out of these changes.

## 1. Require a successful inline claim

**Location** — [utils/workflowWorker.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/utils/workflowWorker.ts#L537-L595), inside `inlineRoot`.

The fallback currently accepts an unversioned row after the conditional update returns no row. A cancelled run can therefore reach the engine and report success.

1. Keep the current boundary for SQL-backed manual, scheduled and webhook roots. Preserve the separate paths for versioned jobs, Redis-backed work, clusters, loops and backtests.
2. Match the run ID, workflow ID, initiating user, eligible root scope, null workflow version and queued state in one conditional update. Enforce the original trigger and execution binding where recorded. Preserve valid legacy representations of those fields. Reject a conflicting binding before changing the row.
3. Continue only when the update returns the exact run ID with no error. Do not issue a second start update. A timeout, exception, missing row or ambiguous reply goes to an identity-scoped status read. Reading a running row cannot prove which worker started it.
4. Reuse `unclaimedResult` for verified terminal states. A cancelled run returns cancellation, a completed run skips execution and a failed run remains failed. For running, cancelling, still queued, absent, mismatched or unreadable rows, return a non-retryable reconciliation outcome. Keep this path outside failure handlers that could overwrite the original run.
5. Ensure all exits without a claim bypass engine entry, broker calls, completion writes and success reporting for new work. Preserve the existing cancellation checks after a successful claim.

## 2. Coordinate shutdown with the last Redis read

**Locations** — `workflow/WorkflowLifecycleService.ts`, [workflow/StreamingLifecycleAdapter.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/workflow/StreamingLifecycleAdapter.ts#L424-L469), [services/WorkflowRunner.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/services/WorkflowRunner.ts#L259-L315), `utils/streamHistoryGate.ts` and the market service's `MarketControlHandler.ts` and `MarketDataSubscriber.ts`.

The history gate closes before the producer unregisters. While the adapter awaits runner shutdown, an outstanding `XREADGROUP` can receive an event. Redis places it in the pending entries list even if the loop exits before processing it. Both stop markers can then exist with a pending count of one.

### Stop sequence

1. Keep the existing gate close as the admission cutoff. Bind the attempt to user, workflow, activation, graph version and revision, current stop token and Redis route/generation. Prevent new reads and new admissions immediately. Keep the prepared, never-opened rollback path separate.
2. Split producer retirement from general listener, filter and fill cleanup. Request retirement as soon as ownership is verified, before waiting for the blocked reader. Carry the expected live activation through the cleanup request and the market service registration lock. A delayed request must never unregister a successor. Preserve the separate listener registration ID semantics.
3. Let the producer retire its routing entry and settle in-flight appends before publishing its own marker. In parallel, join the existing read and allow already admitted work to finish under the existing terminal-write and ACK rules. Do not start further reads or execute new events after cutoff. Await both outcomes before final cleanup. A timeout leaves the gate closed.
4. Record the IDs returned by the final read before checking the loop exit flag. Account for the unprocessed tail of an existing batch as well. Distinguish a definitive admission rejection from a lost admission response. Keep only bounded per-batch bookkeeping, with no extra Redis lookup in the normal event loop.
5. Use the disposition rules below. Earlier producer retirement narrows the race but cannot retract an append already in flight. Keep queue Redis continuity checks and independently verify the market route, exact consumer group, producer marker, runner marker and zero pending deliveries. Only then finish history synchronization, mark the gate drained and release the SQL activation and graph pin.

| Delivery evidence | Required disposition |
| --- | --- |
| No delivery, including an initialized runner stopped before its first read | Complete the normal owned stop when both proofs are present and pending is zero |
| Admitted before cutoff | Preserve the original run and finish through the existing durable outcome and ACK path |
| Delivered but demonstrably never admitted | Retain the exact IDs for L1 reconciliation. Do not execute them after cutoff or acknowledge them solely because the gate closed |
| Unknown read, admission, broker effect, terminal write or ACK | Keep the activation closed, preserve evidence and return reconciliation required |

**Dependency for automatic recovery.** If a never-admitted delivery remains pending, require an explicit L1 disposition before allowing automatic cleanup. That disposition must durably bind the stream, group, activation and message ID to the verified cutoff and prove no execution began. Until that contract exists, preserve the pending entry and return 409. A local list of IDs alone cannot authorize an ACK. Never force a clean stop by trimming the stream, deleting a consumer, resetting the group or bypassing the pending check.

## 3. Resume a failed stop without discarding the runner

**Locations** — [services/WorkflowRunner.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/services/WorkflowRunner.ts#L694-L787), [services/workflowRunnerManager.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/services/workflowRunnerManager.ts#L408-L416) and `workflow/StreamingLifecycleAdapter.ts`.

A temporary fill flush failure sets `stopIncomplete`. On retry that flag suppresses `proofPending` even after the flush succeeds. The manager can then remove the runner without its marker, including when the runner never read a delivery.

1. Capture original stop eligibility once, before changing `running`. Retain initialization, read attempts, active work, consumer identity and route generation. Track completed teardown steps on the existing runner. Keep unresolved delivery or ownership uncertainty separate from a retryable cleanup error.
2. Serialize concurrent stops through the existing manager transition. Share an in-flight promise only for the same authorized attempt. After an error clear the rejected promise and retain progress. A later request may acquire a fresh stop token after unlock. Validate that token against the same closed gate, activation and graph before continuing. Reject stale owners and successor activations.
3. Resume at the first incomplete step. Join the original reader and settle the original active task once. Retry a safe flush using the original activation ID. Guard engine destruction, portfolio retirement, key cleanup and disconnect against repetition. An uncertain read or outcome stays unresolved even when a later flush succeeds.
4. For an opened dedicated stream, require a confirmed runner marker before resolving the owned stop. After a lost marker reply, read back the exact group and consumer under unchanged ownership. Retry the marker write only if eligibility and continuity are still proven. Never clear `stopIncomplete` unconditionally or allow a cached successful promise to bypass missing proof.
5. Delete a manager entry only if it still references the same runner and the required runner proof is complete. Preserve the instance on retryable errors. If the process has already lost it, rely only on surviving verified evidence. Missing evidence requires reconciliation. The adapter still owns the final producer and pending checks from step 2.

## 4. Confirm manual admission on idempotent reuse

**Locations** — [workflow/WorkflowExecutionService.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/workflow/WorkflowExecutionService.ts#L94-L146), `infra/jobQueue/jobQueueManager.ts`, `infra/jobQueue/queueInterface.ts` and [infra/jobQueue/addWorkflowJob.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/infra/jobQueue/addWorkflowJob.ts#L20-L62).

A failed enqueue can leave a queued SQL row without a BullMQ job. The first request returns 503 while the same key and input can subsequently return queued from SQL alone.

1. Route both the initial idempotency lookup and the unique-conflict result from `createRun` through the same `reuse` decision. Preserve input-aware v2 fingerprints, legacy evidence checks and the existing 409 responses for changed or unverifiable requests. Leave cluster behavior unchanged.
2. For a matching queued, versioned manual root, reconstruct the expected submission with the existing run ID, owner, workflow, pinned version, verified source revision, scope and normalized input. Never substitute the latest graph for missing original evidence.
3. Expose a read-only queue operation using the bounded `readWorkflowJob` lookup, deterministic `workflowJobId` and the existing normalized payload comparison. Share the comparison and state rules with admission. Keep this path free of `queue.add`, job replacement, automatic failure writes and scheduler-specific keys.
4. Read the exact bound SQL status after the queue observation to account for a concurrent claim or completion. Apply the table below to both reuse paths. Return the original run ID on confirmed or unresolved admission. Do not create another run or repeat any broker operation.

| Evidence after identity checks | Response |
| --- | --- |
| SQL queued and exact job waiting, prioritized, delayed or active | Return the original run ID and queued status. An active queue job alone does not prove a SQL claim |
| SQL has advanced to running, cancelling or a terminal state | Return the verified durable status of the same run. Do not require retention of a completed queue job |
| SQL still queued with missing, mismatched, failed, completed or unknown job, Redis timeout or unverified SQL binding | Return HTTP 503 with `workflow_admission_unconfirmed` and `details.run_id` for the authorized run. Leave disposition to the existing recovery owner |

## Operational boundaries

Keep reconciliation errors actionable by recording the failed stage and authorized run or activation ID. Exclude inputs, job bodies, broker details and full results. Keep the original admission and stop protections enabled if a change must be backed out. Preserve pending deliveries, historical results and pins. Do not reopen a closed activation or resubmit an uncertain run as part of rollback.
