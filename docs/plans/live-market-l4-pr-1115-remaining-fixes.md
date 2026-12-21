# PR #1115 — Remaining L4 fixes after review of fd2e7886

**Decision** — Request changes. This is an implementation plan on `dev`. All tasks below are open. No rollout or activation is authorized by this document.

| Reference | Revision |
| --- | --- |
| [PR #1115](https://github.com/Coreza-io/coreza/pull/1115) | [fd2e7886](https://github.com/Coreza-io/coreza/tree/fd2e788683efefd82d530b9f4bf53f6529ec2621), PR base `c747b1cc` |
| [Revised four-fix plan](https://github.com/Coreza-io/coreza/blob/149110b92c211e18eb621377e067f7d01fe24a5b/docs/plans/live-market-l4-pr-1115-follow-up-fixes.md) | `dev` at `149110b9` before this document |
| [Earlier corrective plan](live-market-l4-pr-1115-fix-plan.md) and [parent L4 plan](live-market-l4-full-completion-and-redis-optimization.md) | Keep their remaining compatibility, verification and release gates. The revised decision to retire inline roots stands. |

Apply these changes to the reviewed implementation or its merged equivalent. Recheck the branch tips before implementation. Source links below point to the reviewed PR because some symbols are absent from the development baseline. Paths are relative to `coreza-backend/` unless marked otherwise.

## What remains

| Previous requirement | Observed at the reviewed head | Remaining task and completion gate |
| --- | --- | --- |
| Fix 1 · Retire inline roots | Implemented in source. BullMQ probes rejected inline, retired retry, cancelled and unclaimed roots with zero engine calls. Valid manual, scheduled and webhook claims each entered the stub engine once. | Preserve these guards. Task 4 must retain execution parity and the original migration policy. Actual upgrade inventory remains unverified. |
| Fix 2 · Account for final input | Partial. A late delivered event blocked stop and stayed pending. An unread event with zero pending deliveries allowed the gate to drain and blocked the next activation. | Task 1 must align the stop and restart rules before releasing ownership. |
| Fix 3 · Resume cleanup | Partial. A failed fill flush recovered with a fresh stop token. A failed producer marker write left no usable proof on retry. | Task 2 must resume producer retirement safely or explicitly retain unresolved work. |
| Fix 4 · Confirm manual reuse | Behavior passed isolated probes for absent, matching and changed submissions and SQL advancement. The new reuse code fails type checking. | Task 3 must restore the typed contract without changing response or enqueue behavior. |
| Regression evidence | Two additional stop failures compared with the same suites on dev. No test files changed in the PR. | Task 4 must resolve those failures and preserve evidence for the new cases. Track shared failures separately. |

**Order** — Start with Task 1. Task 2 uses its definition of a complete stop and should ship with it. Task 3 can proceed independently. Task 4 covers all three before the next merge decision.

## Task 1 · High — Detect unread entries before declaring a stream drained

**Evidence.** The [stop check](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/src/workflow/StreamingLifecycleAdapter.ts#L425-L505) verifies markers and `XPENDING`. The [next dedicated activation](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/src/workflow/StreamingLifecycleAdapter.ts#L335-L374) additionally checks the delivery cursor and unread tail. Redis adds an entry to the pending list only after delivering it. A local dedicated-stream probe appended one event before the first read. Stop accepted both markers, the gate reached `drained`, and the next reservation returned 0. The stream contained one unread entry and no pending entries. The earlier implementation also lacked this comparison at stop.

**Files** — `src/workflow/StreamingLifecycleAdapter.ts`, `src/workflow/WorkflowLifecycleService.ts`, `src/services/WorkflowRunner.ts` and the existing Redis key and route helpers where needed.

- [ ] After producer retirement and reader settlement, inspect the actual stream on its owning Redis connection. For a dedicated stream, combine the existing group, consumer, marker and pending checks with the restart cursor rules in one read-only Lua operation. Refuse a missing or unexpected group, a missing cursor, or an unverifiable nonzero cursor. Look for one entry strictly after the last delivered ID with a bounded `XRANGE`. A cursor of `0-0` is valid for an empty group. Do not use total stream length as the unread count. Acknowledged history can remain in the stream.
- [ ] Reuse the cursor predicate in both stop and reservation so their rules cannot drift. Keep the reservation's existing atomic ownership change separate. Check the shared `strategy-group` on the shared route as well. Retain activation-specific proofs and server identity. Verify the route and key placement before combining operations. Do not assume cross-Redis atomicity or depend on a Redis version-specific lag field.
- [ ] On unread, pending or uncertain input, return 409 with the activation ID and a distinct stage such as `unread_stream`. Keep the gate closed, release only the attempt's stop lock, and retain the graph pin, original group, pending history and proofs. Exit before the transition to `drained`, SQL release and destructive session cleanup. Keep the current protection for a partially processed batch.
- [ ] Protect startup and rollback too. Before `clearSessionData` can remove a shared stream, detect outstanding work from an older activation, including installations upgraded after an earlier false drain. Preserve the separate never-opened rollback. If a producer registered or a group was reserved before startup failed, account for its retained input before declaring cleanup complete. A missing proof or stale token must never authorize deletion or successor cleanup.
- [ ] Keep this check on lifecycle boundaries. Do not add per-event Redis lookups. Do not auto-ACK, consume to advance the cursor, trim, reset, delete or replay input to make restart pass. Preserve the L1 requirement for durable disposition of unresolved work. Report the blocked activation and stage without payloads.

**Completion** — Empty and fully acknowledged streams can stop and restart. An unread tail, pending ID, missing cursor or uncertain route keeps the activation recoverable with its pin intact. A clean stop cannot produce a cursor that the next reservation rejects under unchanged ownership. This task prevents false success. Recovery of a genuinely unresolved event remains a separate L1 responsibility.

## Task 2 · High — Make producer stop proof retryable

**Evidence.** [MarketDataSubscriber](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/market-stream-service/src/services/MarketDataSubscriber.ts#L378-L457) removes the registration before publishing the producer marker. Only a local variable retains the original registration. With a failure injected before the marker reached Redis, a second unregister returned true with no producer marker. [MarketControlHandler](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/market-stream-service/src/services/MarketControlHandler.ts#L503-L519) can then remove the cleanup request. The backend still blocks release, but retry cannot complete the stop.

**Files** — `market-stream-service/src/services/MarketDataSubscriber.ts`, `market-stream-service/src/services/MarketControlHandler.ts`, `src/services/RegistrationService.ts` and `src/workflow/StreamingLifecycleAdapter.ts`.

- [ ] Keep retirement progress separate from active routing. Under the existing lifecycle and registration locks, capture the user, workflow, activation, original registration identity, route, Redis generation, pending delivery settlement and proof stage before removing routing. Retain at most one record per unresolved owned retirement. Keep failed retirement from being silently overwritten by a successor. Never restore routing to retry cleanup.
- [ ] Settle the original delivery queues outside the registration lock. Confirm every required append settled and the publisher remained healthy. Preserve delivery errors and pauses. Revalidate the expected activation and route before each protected step. A stop retry may use a new authorized cutoff token for the same closed activation.
- [ ] On an ambiguous write, read back the exact dedicated group marker or activation-specific shared proof with its original server identity. Accept an existing valid proof. If absent, retry just the marker write only while the same process still holds affirmative evidence of quiescence, ownership and continuity. If the process restarted, generation changed, an append is uncertain, or evidence expired, keep reconciliation required. Missing registration alone cannot prove retirement.
- [ ] Distinguish confirmed retirement, stale request for a different activation, and unresolved retirement in the gateway. Release subscription claims only for the confirmed owner. Remove a demonstrably stale request without affecting the successor. Retain unresolved cleanup with bounded retry and existing backoff. Make subscription release idempotent across lost replies. Preserve editor listener IDs and never-opened rollback semantics.
- [ ] Keep the runner's existing resumable teardown, positive ACK accounting and independent proof. Clear producer progress after confirmed cleanup. Never extend or recreate an expired proof solely to bypass reconciliation.

**Completion** — A transient pre-write failure can finish on the next authorized attempt without another append, read, execution or duplicate release. A lost reply after a successful write is resolved by readback. A process restart without trusted evidence, a stale owner or changed Redis identity cannot produce a clean stop.

**Checkpoint after Tasks 1–2** — The backend can release the original activation only after confirming both stop proofs, a valid cursor with no unread tail, zero pending deliveries and the existing verified history drain. A failed attempt leaves enough evidence for the next safe action.

## Task 3 · High — Restore type-safe manual run reuse

**Evidence.** In [WorkflowExecutionService.ts](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/src/workflow/WorkflowExecutionService.ts#L95-L148), the inferred non-null result of `findIdempotentRun` collapses to `never` with the installed client types. The service adds six TS2339 errors and one TS2345 error. The [repository](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/src/workflow/WorkflowRunRepository.ts#L163-L185) also spreads the inferred value in the unique-key race path. Passing runtime probes with transpilation does not establish a valid build.

- [ ] Check the installed Supabase client and the generated `src/types/supabase.ts` row contract. In `src/workflow/WorkflowRunRepository.ts`, define an explicit `IdempotentRun` projection from `Database["public"]["Tables"]["workflow_runs"]["Row"]`. Select exactly `id`, `status`, `request_fingerprint`, `workflow_version_id`, `source_workflow_revision`, `scope_kind` and `execution_id`. Preserve nullability and the workflow, initiating user and key filters.
- [ ] Give `findIdempotentRun` the return type `Promise<IdempotentRun | null>`. Narrow the projected result at the repository boundary. Reject malformed rows and read failures. Only a successful lookup with no row means absent. Never start a fresh run because a lookup failed.
- [ ] Give `createRun` a discriminated result. An existing row recovered after SQLSTATE `23505` carries `idempotent_existing: true` and the complete projection. A validated new RPC or cluster insert result carries `false` and the fields its callers need. Check other callers before changing the return shape. Preserve the revision conflict and ambiguous admission responses.
- [ ] In the service, remove the inferred `never` alias and local union assertion. Pass the narrowed existing row to the same reuse function from both paths. Keep scoped cluster handling, the original input fingerprint, legacy submission verification, exact job identity and the final SQL status read. Avoid new `any`, unchecked assertions, type suppression or schema changes to hide diagnostics.

**Completion** — Both paths compile and produce the outcomes below. Neither path enqueues another job or creates a second run on reuse.

| Existing full-workflow submission | Required result |
| --- | --- |
| Same request, exact queued job and matching SQL ownership | Return the original run ID and confirmed status. |
| Still queued with no matching job, missing ownership proof or unavailable status confirmation | Return 503 `workflow_admission_unconfirmed` with the known run ID. |
| Worker advances SQL during the queue check | Return the confirmed advanced status for that run. |
| Changed fingerprint or conflicting legacy evidence | Return 409 `idempotency_key_conflict`. |
| Legacy request without verifiable original submission | Return 409 `idempotency_key_unverified`. |

## Task 4 · Resolve the regression evidence before merge

These checks belong to the future implementation. This plan changes documentation only.

- [ ] Correct the two outdated cases in [explicitMarketDelivery.test.ts](https://github.com/Coreza-io/coreza/blob/fd2e788683efefd82d530b9f4bf53f6529ec2621/coreza-backend/tests/explicitMarketDelivery.test.ts#L56-L66). Initialize a genuine idle owner and verify the guarded Lua marker operation and resulting proof. For an interrupted runner, require a reconciliation error and no clean marker. Keep active and never-started cases distinct. Do not relax runtime checks to satisfy a direct `XGROUP` mock.
- [ ] Exercise Tasks 1–2 on isolated dedicated and shared routes with actual Redis groups. Record cursor, first unread ID if present, pending count, both proofs, gate state, graph pin and restart result. Cover clean empty and acknowledged history, a pre-read append, an append during a blocked read, partial batch, missing nonzero cursor, failed startup and stale cleanup after successor registration. Verify no early release, replay, deletion or fabricated ACK.
- [ ] Inject a failure before producer proof publication and a lost reply after publication. Retry with a fresh authorized token. Include a failed fill flush, uncertain delivery and Redis identity change. Assert that only recoverable cases complete, no subscriptions are released twice and unresolved cleanup remains visible.
- [ ] Force both manual reuse paths for every Task 3 outcome. Confirm unchanged queue counts. Preserve worker rejection of obsolete inline roots, retired recovery retries, cancelled runs and failed SQL claims. Confirm valid versioned manual, scheduled and webhook roots still execute once. Preserve graph and cluster identity, editor and loop behavior, tenant isolation, RAM-only live `$vars`, execution ordering and order safeguards.
- [ ] Compare the same dependency lock, Node version, TypeScript configuration and package commands on the updated candidate and its baseline. From `coreza-backend/` run `NODE_OPTIONS=--max-old-space-size=6144 ./node_modules/.bin/tsc --noEmit --pretty false` in a POSIX shell. Compare diagnostics by file, code and affected expression. Check the repository spread and related worker narrowing in `src/utils/workflowWorker.ts` as well as the service. Record the backend and market-stream build results separately.
- [ ] Repeat the seven focused Jest suites under equivalent conditions. Record each failed assertion and compare with the baseline. Preserve independent failures as open items. Do not skip tests, reset shared data or count a forced test process exit as evidence of clean shutdown.

### Baseline from the review

| Check | Observed evidence | How to use it |
| --- | --- | --- |
| Backend type check | 119 diagnostics on the PR. Targeted comparison showed seven in the execution service versus zero there on dev. A complete baseline diagnostic comparison was unavailable. | Remove the seven and resolve all other introduced errors. Report remaining build failures separately. |
| Focused Jest comparison | PR 52 passed, 16 failed. Dev 54 passed, 14 failed. Same 68 cases, isolated transpilation, serial execution and forced exit. | Two additional failures in explicit market delivery. The other 14 occurred in portfolio trade aggregation and prepared order abort on both revisions. Investigate independently. |
| [Windows installer CI](https://github.com/Coreza-io/coreza/actions/runs/50728423983/job/156536501347) | TCP connection owner verification timed out. Attribution to these changes is unresolved. | Check the required Windows job independently before declaring CI green. |
| Local behavior probes | Redis 7.4.12, BullMQ 5.67.2 and Node 24.24.0. SQL, engine, broker and selected service boundaries were simulated. | Useful for reproducing specific failures. Real database permissions, full service integration, multiprocess recovery and production parity remain unverified. |

The seven suites under `tests/` were `explicitMarketDelivery`, `portfolioTradeAggregation`, `workflowCancellationOwnership`, `workflowRunExecutionHistory`, `workflowResultContract`, `live/preparedOrderAbort` and `live/eventIdentity`, all ending in `.test.ts`.

**Completion** — Attach revision-specific results for the three fixes, the corrected assertions and the build comparison to the next review. Classify each remaining failure and identify any required checks still blocked. Passing this focused comparison alone does not qualify production use.

## Release and recovery boundaries

1. **Before merge** — Review the coordinated backend and market-stream changes together. Hold approval for any false drain, lost cleanup request, duplicate admission, newly introduced compiler error or unresolved required check. Keep the original L4 verification requirements in force.
2. **Before activation** — Follow the [previous upgrade sequence](live-market-l4-pr-1115-follow-up-fixes.md#14-upgrade-and-removal-sequence). Close affected admissions, inventory legacy roots and reconcile uncertain jobs and activations before replacing workers. Preserve historical inline reads. Confirm actual Redis ownership, database permissions, durable evidence, admission and execution guards in the intended environment under separate authorization.
3. **If a stop fails** — Identify the owner and blocked stage. Retry only the same verified retirement when safe. Keep unresolved work closed and pinned for reconciliation. If incompatible versions are running, pause the affected admissions and apply a compatible forward repair. Never roll back to a worker that accepts unversioned roots, reopen a closed activation or resubmit an uncertain order.
4. **Scope limit** — Leave the separate 64-candidate and 4 MiB Redis batching trial, long-term compression and L1 recovery redesign outside this change. Keep the current 500-candidate fetch setting until the separate performance decision. No performance gain, live activation or production qualification is claimed.
