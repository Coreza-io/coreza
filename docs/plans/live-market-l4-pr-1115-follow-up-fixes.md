# L4 follow-up fixes for PR #1115

**Status** — Proposed. All four fixes are open. This document covers implementation only. Revised Fix 1 retires legacy inline root execution instead of maintaining a second claim path.

The [second review of PR #1115](https://github.com/Coreza-io/coreza/pull/1115) examined [833e4ffc](https://github.com/Coreza-io/coreza/tree/833e4ffc57b32d11135d8da6987daeb2935980d6). This plan supplements [the original corrective plan](live-market-l4-pr-1115-fix-plan.md), specifically F1, F2 and F4. For full workflow roots, Fix 1 below supersedes the earlier instruction to preserve inline execution. Historical inline reads and supported non-root execution modes remain compatible. It lives on `dev`. Apply the changes to the PR implementation or its merged equivalent. File paths below start at `coreza-backend/src/` unless specified.

## Delivery order

| Order | Priority | Change | Completion condition |
| --- | --- | --- | --- |
| 1 | High | Retire legacy inline root execution and automatic inline requeue | Every new full workflow root requires its original version binding and a successful exact SQL claim |
| 2 | High | Coordinate producer shutdown and outstanding reads | Every delivered ID is accounted for before a clean stop |
| 3 | High | Resume interrupted teardown for the same activation | A transient cleanup failure can recover without losing stop evidence |
| 4 | Medium | Reconcile queued manual retries | A matching request receives a truthful status for the original run |

Keep each change independently reviewable. Steps 2 and 3 share the same ownership rules and should ship together. Step 4 can be implemented independently using the versioned root contract from step 1. Keep the separate Redis batch and byte-budget trial out of these changes.

## 1. Retire legacy inline root execution

**Locations** — [utils/workflowWorker.ts](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/utils/workflowWorker.ts#L537-L595), `infra/jobQueue/addWorkflowJob.ts`, `infra/jobQueue/jobQueueManager.ts`, `infra/jobQueue/queueInterface.ts`, `workflow/WorkflowExecutionService.ts`, `workflow/WorkflowRunRepository.ts`, `utils/scheduledWorkflowWorker.ts`, `services/WebhookService.ts`, `workers/WorkflowRecoveryService.ts` and `repositories/LiveStrategiesRepository.ts`.

### 1.1 Architecture decision

The reviewed `inlineRoot` branch accepts an unversioned row even when its queued-to-running update claimed no row. A cancelled run can therefore enter the engine. New full workflow executions in the reviewed L4 PR already have a versioned admission path. Remove the obsolete executable fallback and require the existing versioned claim instead of adding more legacy claim logic.

| Path | Required contract after cutover |
| --- | --- |
| Full manual workflow | `create_workflow_reference_run` creates the original run and returns `workflowVersionId` tied to the saved revision |
| Active scheduler | `admitQueuedRun` and `liveGraph` preserve the pinned activation, version, revision and occurrence |
| Active webhook | `admitQueuedRun` and `liveGraph` preserve the pinned activation, version, revision and original webhook payload |
| Existing unversioned full workflow job | Reconcile the original obligation during cutover. Reject execution through the retired inline root route |
| Historical inline run | Preserve the original stored graph, results, metadata, scope and authorized read path |
| Cluster, editor-local execution, loop children and continuations, direct backtest | Preserve their established execution, graph and scope contracts |
| Market streaming workflows | Preserve `WorkflowRunner`, stream admission and ACK contracts. Steps 2–3 address their separate shutdown issues |

The removal concerns SQL-backed **full workflow roots**, including the obsolete recovery root producer. It does not remove inline graph representations still used by other execution modes or the graph arrays in current versioned BullMQ job data. Do not change graph transfer, SQL projection or backtest payload formats as part of this fix.

### 1.2 Close admission and dispatcher fallbacks

1. Recheck all root producers and direct queue writers against the implementation being changed. Full manual execution must receive a non-null version and the expected saved revision from its RPC before enqueue. If the RPC or version binding is missing, return the existing admission/reconciliation error. Do not fall back to an inline SQL insert or an unbound queue job. Keep the separate cluster insert contract.
2. At the queue admission boundary, require exactly one valid graph binding for the applicable full workflow root. Manual roots require `workflowVersionId` and their original workflow scope and revision. Scheduled and active webhook roots require `liveGraph` and their original activation. Preserve idempotency keys, deterministic job IDs, original inputs, queue retention and occurrence identity. Inactive webhook forwarding remains editor-local.
3. At worker entry, enforce the same contract independently of the producer. Remove `inlineRoot`, its unversioned start update and its permissive fallback. A missing, malformed or contradictory binding must fail before engine entry, broker dispatch or terminal writes. Ensure neither an omitted/unknown trigger nor a forged scope, storage mode or loop field can route a full workflow root into the remaining generic unbound start branch. Use the existing job names, scope and execution binding checks for supported alternative modes, including the relevant owned SQL identity where needed. Explicitly recognize previously emitted `recovery_retry` jobs as obsolete root jobs. Preserve the safe skip behavior for retired market-data queue jobs.
4. Keep the existing exact versioned SQL queued-to-running claim and terminal-state reporting. Preserve tenant, workflow, run, activation (where applicable), revision and scope. Only a positively confirmed claim permits execution. A running row after an ambiguous write does not establish ownership. A verified terminal row remains terminal. Unresolved disposition stays non-retryable and preserves the original run. Do not return success for rejected new work or create another run.
5. Simplify only the root-specific branches and checks made unreachable by removal. Keep the claim and reporting logic for the supported separate execution modes. Inspect existing cancellation, restart, history and cleanup callers for assumptions about inline root execution. Avoid a blanket database constraint requiring every historical or scoped row to have a workflow version.

### 1.3 Retire legacy automatic root requeue

[WorkflowRecoveryService](https://github.com/Coreza-io/coreza/blob/833e4ffc57b32d11135d8da6987daeb2935980d6/coreza-backend/src/workers/WorkflowRecoveryService.ts#L174-L379) currently falls back to checking `auto_retry_on_failure` for unversioned stale runs. Its `requeue` method reads the latest workflow, creates another inline row and submits `recovery_retry` without the original version or input. It may also be reached for other unversioned scopes because the stale-run query does not classify scope. This path conflicts with the versioned admission contract.

- Make stale-run disposition scope-aware using existing SQL fields and retained job identity. Keep the versioned recovery path and direct backtest recovery owner intact.
- Remove automatic creation of unversioned full workflow retry rows and `recovery_retry` jobs. The old generic whole-workflow reconstruction cannot safely recover a cluster execution either. Preserve legitimate scoped execution recovery and loop handling through their established contracts. Do not route them to a fresh full workflow root.
- Remove the legacy `requeue` and `checkAutoRetry` helpers and the `getLegacyExecutionSnapshot` dependency only where they have no remaining supported callers. Do not drop database columns, history, configuration or unrelated retry mechanisms.
- Keep BullMQ retries for the same existing eligible bound job under the existing claim contract. Do not construct a replacement job from the current graph, omit original input, resubmit a possibly executed order or infer ownership from an active-job scan. A Redis outage or incomplete lookup is unresolved evidence.
- For old unversioned obligations, leave known terminal runs unchanged. Record an owned queued-only cancellation/failure/interruption through the existing supported status contract only where there is definitive proof of no dispatch and no surviving writer. Retain uncertain started work and its history for reconciliation. Conditional status updates must match the original row and confirm their result.

### 1.4 Upgrade and removal sequence

1. Require the L4 graph-reference schema and compatible API/worker versions before reopening full root admission. Close old full root producers, including startup recovery, and exclude old worker processes before final cutover. Coordinate the rollout with the parent plan's existing activation and history drain.
2. Inventory legacy queued, waiting, delayed, active, stalled and retryable full-root jobs, their corresponding nonterminal SQL rows and live activations. Include old jobs without a deterministic ID or scope marker and unresolved recovery attempts. Use owned identities and original persisted input and graph evidence. Completed history and unrelated jobs are outside the retirement scope.
3. Let already admitted executions settle under their original identity and the supported outcome contract. Any remaining legacy queued work must be explicitly cancelled/failed as proven unstarted or reconciled. Do not start it simply to empty the queue. Never blindly replay, purge, trim or relabel an unresolved job as versioned. If disposition cannot be established, isolate the affected obligation and leave execution blocked.
4. On a clean installation there is no legacy execution obligation to migrate. On upgrades, once old producers are excluded and old pending work is accounted for, remove the legacy executable branch in the same release as mandatory versioned admission. Rejected residual jobs must still fail closed. If an independently supported deployment cannot yet exclude old producers or reconcile old obligations, defer enabling the affected full-root path until it can. Do not retain a permanent permissive compatibility worker.
5. Preserve all existing historical inline rows and their reader/detail/retention behavior. No historical backfill or conversion is required. Rollback must retain the mandatory versioned guard and compatible schema/readers. Close affected admission and use a compatible forward repair when an old worker would reopen unsafe inline execution.

### Completion criteria

- New full manual, scheduled and activated webhook roots use the original versioned admission and successful exact claim path exclusively.
- No legacy root can reach the engine through a missing reference, a zero-row claim, an unknown trigger, or the retired automatic requeue path.
- No new inline full-root execution rows are produced by startup recovery. Existing pending obligations remain accounted for without replay.
- Existing inline history remains readable. Cluster/editor, loop, market streaming and direct backtest contracts remain intact.
- No extra graph fetch or Redis read is introduced into the market event hot path.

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

1. Route both the initial idempotency lookup and the unique-conflict result from `createRun` through the same `reuse` decision. Preserve input-aware v2 fingerprints, legacy evidence checks and the existing 409 responses for changed or unverifiable requests. Legacy fingerprint compatibility remains useful for historical runs. A matching legacy unversioned nonterminal full-root run must follow step 1's retirement and reconciliation rules. Never treat the match as authorization to enqueue it or advertise it as newly accepted. Leave cluster behavior unchanged.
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
