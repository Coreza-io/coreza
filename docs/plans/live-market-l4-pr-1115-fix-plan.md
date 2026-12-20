# L4 corrective plan for PR #1115

**Status** — Proposed work on `dev`. All implementation and qualification items below are open.

| Reference | Revision or scope |
| --- | --- |
| [PR #1115](https://github.com/Coreza-io/coreza/pull/1115) | Draft branch `codex/live-market-l4-redis` at [34e482e3](https://github.com/Coreza-io/coreza/tree/34e482e394b43d7c73f80961b9bc7e8fb3201eb8) |
| [Development baseline](https://github.com/Coreza-io/coreza/tree/c747b1cc266e2553486e7ef41241c293cf47664c) | `dev` at `c747b1cc` before this document |
| [Parent L4 plan](live-market-l4-full-completion-and-redis-optimization.md) | Keep its R0–R9 dependencies, V01–V20 tests and production gates |
| [Implementation status](live-market-l4-implementation-status.md) | Update alongside fixes with commit IDs, test results, measured limits and remaining risks |

## Decision and delivery order

Keep #1115 in draft while fixing queue acceptance, streaming stop and cancellation reporting. Add the manual retry correction as an independently reviewable commit. Use the PR head for files introduced by #1115, including `addWorkflowJob.ts`. Recheck the diff against current `dev` before coding. Do not assume the draft has merged.

| Order | Work | Why it matters | Parent coverage |
| --- | --- | --- | --- |
| F0 | Freeze fixtures, reproduce failures and correct the ACK description | Separate mock evidence, production behavior and performance changes | R0, R1, R9 |
| F1 · High | Confirm duplicate and uncertain queue admissions | An accepted job must belong to the original request | R3, V07 |
| F2 · High | Close the immediate start/stop race | A clean activation with no reads must be stoppable and restartable | R2, V04–V06 |
| F3 · Medium | Return the committed cancellation outcome | SQL, worker result and logs must agree | R3, V03, V07 |
| F4 · Medium | Bind manual idempotency to input | Detect a changed request under the same key | R3, V07, V17 |
| F5 | Run integration, installer and regression checks | Supply review evidence for the changed paths | R1–R4, R9 |
| F6 | Measure, then trial bounded Redis processing separately | Isolate the effect of each performance change | R0, R5–R7 |

F1 and F2 can proceed independently after F0. F3 shares the run-state contract with F1. F4 can proceed independently if it preserves cluster behavior. F5 runs throughout. The isolated baseline and managed receipt tests can proceed alongside correctness work. Rebaseline when a shared contract changes.

### Invariants for every change

- Preserve the original tenant, workflow, activation, pinned revision/version, run, scope, reporting identity and input. A scheduled retry retains the original occurrence. Each admitted webhook invocation remains independent.
- Only the successful SQL queued-to-running claimant may execute. Neither a queue lookup nor history repair authorizes a second execution. Never retry a broker call to recover a receipt.
- Retain complete results and per-node outcomes. Preserve graph references, old inline readers, protected FULL v1, default-off protected SQL projection, variable RAM isolation and existing backtest journal behavior.
- Keep admission closed and retain pins when ownership or disposition is uncertain. No time-based force unlock, automatic queue purge, history deletion or invented stop acknowledgements.
- Use disposable Redis and SQL targets with mock sources and broker stubs. Keep credentials, job bodies, FULL results and Redis arguments out of logs and metrics.

## F0 — Reproduce before changing behavior

The source review exercised isolated mocks. The queue helper accepted a simulated duplicate with different data and a retained failed job. A rapid stop missed the runner marker. A concurrent cancellation produced a success response. A changed manual input reused the previous run. The latter startup and fingerprint issues already exist on the baseline. These observations need executable regressions against the supported services.

- [ ] Add deterministic tests under `coreza-backend/tests/` using the existing Jest configuration. Use deferred promises or barriers at the exact transition points. Disable real broker clients. Record the failing assertion on the reviewed revision and the passing assertion on the fix.
- [ ] Record the locked BullMQ version (5.67.2 on this baseline), Node version, Redis routing, SQL migration versions, process identities and fixture hashes. Verify the existing deterministic ID round-trips through add, lookup, worker, cancellation and recovery. Preserve existing IDs during this fix.
- [ ] Correct the parent plan, implementation status and PR description when implementing. In [WorkflowRunner](../../coreza-backend/src/services/WorkflowRunner.ts), `recoveryRequired()` throws. When `hasMarketStream || graphReference` and the terminal write is unconfirmed, control exits before the subsequent ACK. Test both guarded routes, the legacy route separately, invalid input, a failed write and an uncertain ACK. Assert zero ACK attempts for an unconfirmed guarded outcome.
- [ ] Keep per-delivery UUIDs, pending-entry reclaim and uncertain external effects under L1 qualification. The ACK guard alone cannot establish safe replay. Do not change dispatch, reclaim or ACK semantics in these fixes.

## F1 — Verify the persisted job and reconcile its state

**Files** — `infra/jobQueue/addWorkflowJob.ts`, `infra/jobQueue/jobQueueManager.ts`, `utils/scheduledWorkflowWorker.ts`, `services/WebhookService.ts`, `workflow/WorkflowExecutionService.ts`, `repositories/LiveStrategiesRepository.ts`, `workers/WorkflowRecoveryService.ts` and `utils/workflowWorker.ts` under `coreza-backend/src/`.

[Duplicate job IDs](https://docs.bullmq.io/guide/jobs/job-ids) can leave a retained job in place even when add resolves. The current helper compares stored data only on an exception and accepts a matching payload without checking its state.

1. Keep the existing job name, ID, attempts, backoff and retention. Limit extra verification to versioned root jobs. Preserve inline, cluster, loop and backtest behavior. Do not add queue lookups to the market event loop.
2. For a versioned admission, read the persisted job by its deterministic ID after either a resolved add or an ambiguous response. Use a bounded lookup and state check. A preflight lookup alone races another enqueue. Initially favor the explicit readback, measure its bytes and latency, and optimize only with equivalent evidence.
3. Compare the stored name, ID and complete JSON-normalized job data to the original submission. Include graph arrays, input, activation/version/revision, trigger, reporting fields, scope and execution mode. Verify the schedule key against its SQL row on occurrence recovery. Ignore BullMQ-generated metadata outside the submitted data. Never log either body.
4. Treat the lookup as a snapshot. Use the SQL claim as the execution fence. Recheck the exact run on a terminal, missing, changing or contradictory observation. At worker entry, validate the expected root job ID, mutually exclusive binding and scope before dispatch. A producer readback cannot prevent an already-active worker from running. If payload integrity before dispatch cannot be proven with existing evidence, document that gap and require a separately reviewed admission-bound digest before claiming that guarantee.
5. Distinguish confirmed acceptance, confirmed terminal state, definitive unstarted failure and unresolved admission. Update all three callers. A generic catch must not turn a Redis timeout or identity conflict into a failed SQL run. A conditional update must return evidence of the affected row or trigger an exact reread. Never overwrite a running, cancelling or terminal row.

| Stored evidence | Required behavior |
| --- | --- |
| Exact waiting, prioritized or delayed root job and compatible queued SQL row | Accept the same job. Preserve its delay and retry policy. |
| Exact active job, SQL queued or running | Allow only the existing claimant to progress. Do not enqueue a replacement. Return the durable status where exposed. |
| SQL cancelling or terminal | Preserve cancellation or the verified terminal receipt. Never advertise a fresh queued execution. |
| Failed or completed job with SQL still queued | Check the exact binding and claim history. Conditionally fail only proven unstarted work. Treat contradictory completion evidence as unresolved. |
| Missing job after add, removal race, unknown state, Redis outage or mismatched data | Check SQL for a matching receipt. Otherwise report reconciliation required. Never retry, remove or replace a conflicting job automatically. |
| Stale queued row with a confirmed missing job and no possible dispatch | Use the existing recovery path and queued-only conditional update. A lost update response requires reread. Preserve uncertain started work. |

- [ ] Test a resolved duplicate with identical and changed data, concurrent adds, a lost add reply, lookup failure, a retained failed job, rapid completion/removal, and active-to-terminal races using real BullMQ. Assert the original run ID, at most one engine entry per claimed run, no new order calls on reconciliation and no false queued response.
- [ ] Test duplicate scheduler delivery before and after start, explicit SQL rejection, lost admission response, active webhook payload and auth parity, manual retry and process restart. For an ambiguous queued-to-running response, never infer ownership from a running flag. On redelivery, distinguish a terminal receipt from an uncertain running claim. Return a reconciliation outcome for the latter and assert that the engine was never entered again. A stale job missing original input cannot be rebuilt from the latest workflow. Retain interrupted unlinked pins until exclusion and disposition are proven.

## F2 — Stop a runner that initialized before its first read

**Files** — [WorkflowRunner](../../coreza-backend/src/services/WorkflowRunner.ts), [runner manager](../../coreza-backend/src/services/workflowRunnerManager.ts), [stream adapter](../../coreza-backend/src/workflow/StreamingLifecycleAdapter.ts), [lifecycle service](../../coreza-backend/src/workflow/WorkflowLifecycleService.ts) and [history gate](../../coreza-backend/src/utils/streamHistoryGate.ts).

**Reproduction** — On dedicated market Redis, pause the initialized runner while it waits for the prepared gate. Complete SQL activation, open the gate, then stop before the runner next polls. It can exit with `wasRunning === false`. The stop adapter requires both producer and runner markers. Removing the runner without its marker can leave every subsequent stop unconfirmed.

1. Serialize start and stop for the same workflow using the existing manager transition. Keep the exact activation instance and track preparation completion, stop requested, first read attempted and shutdown completion. Mark read attempted **before** sending any read or reclaim request. A lost reply still counts as attempted.
2. Close admission under the matching owner, graph and Redis incarnation. Signal the startup wait to settle and join it. Recheck stop intent after awaits and immediately before entering the read loop. Never hold a manager transition waiting for an open that depends on that transition returning.
3. Allow the original runner to record its existing stop marker on the dedicated route only after verified initialization and consumer ownership, closed admission, settled startup, no possible outstanding read or work, unchanged route/group and clean teardown. For the never-read case also verify no pending deliveries. Retain all existing checks for a previously running reader. A missing local runner or empty pending list alone proves nothing.
4. On a lost marker response, verify the exact group and marker under continuous ownership. Keep the instance or sufficient retry evidence until verified. Ensure a cached resolved stop promise cannot suppress a required proof check on retry. A retry may finish the same stop. It must never stop a successor. Keep producer proof independent and preserve the separate never-opened rollback path.
5. Verify producer and runner exclusion, reconcile admitted hashes and exact SQL receipts, check zero pending and no residual run markers, then drain the gate and release the SQL pin. Preserve existing unread-stream checks before reactivation. When evidence is incomplete, retain state and return an actionable reconciliation error.

- [ ] Run the deterministic immediate-stop case with zero events. Require both actual stop proofs, no reads or engine calls, successful repeated stop and fresh activation. No polling delay adjustment may be used as the fix.
- [ ] Repeat before prepare, during startup, after first read, during execution, with unread input, lost stop replies, process death, Redis restart, wrong owner and stale successor. Verify clean stops recover and uncertain ones remain fenced. Cover reporting and unlinked activations, dedicated and shared Redis separately.

## F3 — Return the terminal state SQL actually committed

**Files** — [LiveStrategiesRepository](../../coreza-backend/src/repositories/LiveStrategiesRepository.ts), [workflow worker](../../coreza-backend/src/utils/workflowWorker.ts), [job result types](../../coreza-backend/src/types/workflowJobResult.ts), [queue manager](../../coreza-backend/src/infra/jobQueue/jobQueueManager.ts) and [run repository](../../coreza-backend/src/workflow/WorkflowRunRepository.ts).

- [ ] Make `finishQueuedRun()` return the confirmed terminal status on both the normal write and exact readback. Preserve one atomic write of result, status, completion time, error and cancellation acknowledgement where applicable. Keep the running and cancelling predicates mutually exclusive and scoped to the same owner, workflow, run, version and activation or manual scope.
- [ ] When cancellation wins, retain outputs already produced, write the acknowledgement against the cancelling row, return the typed `cancelled: true` worker result, and emit a cancellation log. Apply the decision to both engine success and engine error branches. Use the existing reason vocabulary and preserve an unknown reason explicitly if the source cannot establish it.
- [ ] When completion wins, a late cancellation returns the durable terminal state. When a write reply is lost, compare the exact outcome including result, timestamp, error and applicable acknowledgement. When the receipt cannot be verified, surface reconciliation and prohibit re-execution. An unconfirmed success write must never become a synthetic execution failure.
- [ ] Exercise manual cancel, activation stop and bulk cancellation. Check zero affected rows on a queued-only update before reporting success. Preserve existing cluster and backtest cancellation paths.

| Controlled ordering | Expected SQL and worker outcome |
| --- | --- |
| Cancel before queued claim | Cancelled, no engine entry |
| Cancel after claim, before success write | Cancelled with acknowledged partial or complete result, no success log |
| Cancel before failure write | Cancelled with available failure evidence, no execution retry |
| Success or failure commits first | Original terminal state preserved, late cancellation cannot overwrite it |
| Terminal response lost, readback matches | Same confirmed outcome returned without another dispatch |
| Terminal response lost, conflicting or unavailable readback | Unconfirmed, no fabricated success or replay |

## F4 — Include manual input in the idempotency fingerprint

**Files** — [WorkflowExecutionService](../../coreza-backend/src/workflow/WorkflowExecutionService.ts), [request schema](../../coreza-backend/src/workflow/schemas.ts) and [WorkflowRunRepository](../../coreza-backend/src/workflow/WorkflowRunRepository.ts).

1. Limit this correction to full manual workflow requests. Keep the cluster fingerprint and its boundary/reference semantics unchanged. Fingerprint the validated `input_data` with its existing empty-object default, alongside the current workflow, revision, scope and other fingerprint fields. Preserve JSON types and array order. Canonicalize object keys recursively using deterministic ordering.
2. Use a distinguishable version such as `v2:<digest>` in the existing text field after verifying readers and supported schemas. Store only the digest. Keep the SQL uniqueness constraint on workflow, initiating user and key. No migration is expected for this change.
3. Apply one comparison policy to the initial lookup and the concurrent unique-conflict fallback. Same key and equivalent input returns the original run and current status. Changed input under the same key returns HTTP 409 `idempotency_key_conflict` with no new row or enqueue.
4. Proposed compatibility policy for legacy fingerprints — the old digest omitted input. If the old fingerprint matches and retained trusted submission evidence proves identical input and binding, return the original run. If equality cannot be established, return a distinct 409 indicating the original request cannot be verified. Give the authorized caller the original run identifier for status inspection. Never infer empty input from an absent job, silently rewrite an old digest or automatically resubmit under a fresh key. Document this client-visible behavior before rollout.
5. Deploy compatible comparison logic to all API writers before generating v2 values in a mixed fleet, or coordinate a drained cutover. Verify rollback can still recognize existing keys and prevent redispatch.

- [ ] Test omitted input versus `{}`, reordered nested keys, changed scalar/type, array order, null values, simultaneous matching and conflicting requests, different users, revision conflicts, legacy rows with and without retained jobs and requests without a key. Assert row count, queue submission count and returned run ID. Verify cluster and editor-local behavior is unchanged.

## F5 — Evidence required for review

### Integration and CI

- [ ] Use disposable targets to test both managed streaming scopes from admission through terminal hash, SQL publish-or-verify and conditional cleanup. Inject a lost SQL response after commit, a lost cleanup response, modified fields, a damaged descriptor, wrong queue, missing run marker and mismatched incarnation. Verify one exact row, no deletion of changed evidence, at most one release of each obligation and no duplicate mock effect.
- [ ] Exercise clean installation and supported upgrade through the 20261217080000–20261217080400 migrations. Check backend-role access to `live_graph_references_ready`, `queued_live_graph_references_ready` and `stream_history_lifecycle_ready`, denied unauthorized access, stale schema cache retry and cleanup permissions including `SISMEMBER`. Use the real Data API against isolated SQL for scope filters and conditional writes.
- [ ] Reproduce [Windows CI run 50650677426](https://github.com/Coreza-io/coreza/actions/runs/50650677426) on a comparable Windows runner. The failing disposable TCP owner test timed out in process verification. Compare base and candidate under the same conditions. Record elapsed time, state and rerun links. If independent, track separately. Preserve process identity checks and avoid masking the timeout with skipped tests.
- [ ] Check exact run/result parity, zero new dispatch on retry, mock partial fills and cancellation. Exercise legacy inline runs, editor/cluster actions and direct backtests. Attach anonymized test output, environment versions, branch SHAs and evidence for each covered V-case. Mark any remaining case open.

Run from the repository root after installing the locked dependencies and configuring isolated test services. The Jest commands describe the intended runs once the new tests exist. Run the installer regression on Windows.

```sh
npm --prefix coreza-backend run build
npm --prefix coreza-backend run validate:module-boundaries
npm --prefix coreza-backend test -- --runInBand
npm --prefix coreza-backend run test:integration -- --runInBand
node --test setup/test/supabase-setup-safety.test.js
node --test setup/test/redis-startup.test.js setup/test/redis-stage.test.js
```

### Decision for #1115

- [ ] F1–F4 have failing-before and passing-after evidence. Tests validate actual persisted jobs, SQL rows and Redis group state. No unresolved result is reported as success, no clean stop is permanently blocked and no uncertain effect is repeated.
- [ ] Build and relevant suites pass. Required CI checks are green. Record any independent failure with base comparison and explicit disposition. Confirm status documentation and PR description accurately distinguish implemented code, measured results and release blockers.
- [ ] Keep missing owner proof, interrupted unlinked pins, uncertain replay, unsupported topology and unresolved capacity visible in the parent plan. Merging a reviewed correction into `dev` does not authorize live rollout.

## F6 — Separate performance follow-up

The current sync pass can fetch 500 complete hashes per queue class and build a cleanup pipeline carrying FULL values. The 100-row / 4 MiB SQL target acts after fetch. It cannot bound Redis reply memory or cleanup traffic. The ten-second timer alone provides a ceiling of 50 candidates/s per class before busy skips or unresolved rows.

1. **Baseline.** Use the same observation code on both sides of each comparison. Record an instrumentation-only baseline, then the corrected implementation as the control for optimization. Generate all nine workload combinations from the PR. Validate that each fixture reaches the intended nodes and measure actual serialized FULL sizes. Verify the variable case crosses the target in the stored result. Input padding alone is insufficient evidence.
2. **Measure.** Run at least five matched windows per retained change. Separate cold and steady operation. Extend steady load across multiple timer cycles with unique event identities. Include sustained backlog above the timer ceiling, a hot user alongside quiet users, a bounded SQL outage and recovery. Compare p50/p95/p99 runner, publish and queue age, max observed result, request/reply bytes, Redis commands and CPU, SQL bytes, RSS, GC, event-loop lag and verified cleanups/s. Report observer overhead and the cost of F1 queue verification separately.
3. **Entry condition.** Begin the managed R5.1/R5.2 trial after G0 and the early managed G1 receipt checks pass. Start with 64 rows, a 4 MiB Redis reply budget and an independent 4 MiB cleanup request budget. These are trial settings. Size and fetch consistently under mutation, account for framing and script bytes, and release each chunk before accumulating the next. Preserve exact SQL verification before conditional cleanup. Keep legacy behavior isolated.
4. **Oversize and progress.** Test a single record larger than either budget, multibyte payloads, exact boundaries, changed hashes and expired deadlines. Preserve the complete existing result. Measure any single-record fallback separately and document that it exceeds the trial budget. If safe processing is impossible, retain evidence, expose the reason and continue other eligible work. No hard bound claim without a supported envelope or approved overflow design under R5.3.
5. **Decision.** Require identity and result parity, measured improvement beyond run variance and sustained verified cleanup above the declared ingress rate while backlogged. Investigate unaffected tail regressions above 5%. Measure oldest pending age and per-user progress. Trial R6 continuation or fairness changes only if justified. Defer R7 unless measured command cost warrants it. Keep R8 separately conditional.

### Rollback and evidence record

Stop affected admissions before reverting incompatible workers. Preserve pins, job identity, FULL evidence, SQL receipts and compatible fingerprint readers. Reconcile outstanding work before restarting. Roll back performance changes independently to the corrected control. Never rerun an uncertain execution to reconstruct history.

For every change, record the reviewed and fixed SHAs, test name, injected fault, expected and actual SQL/Redis/worker states, mock dispatch count, evidence link, performance impact and remaining limitation. Close the corresponding parent-plan item only when its own acceptance criteria pass.
