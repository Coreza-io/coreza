# L4 revision 5 — common graph references for activated live workflows only

Status: proposed; documentation-only revision of draft PR #1103, target dev, reviewed head 716535d4 (application code at 32b0af29). User-approved scope: Activate Workflow with streaming, scheduler or webhook trigger, including non-reporting workflows. Supersedes revision 4's all-execution proposal and the streaming-only target of live-market-l4-implementation-status.md. The latter remains factual implementation status. No application implementation, deployment or test execution in this revision.

## 1. Review verdict and requirements

Revision 4 was over-scoped: manual/full/cluster, editor actions, nested agent runs and backtest history do not need this conversion. Preserve their existing graphs, versioning, idempotency, journals and lifecycle. Recovery is in scope only insofar as it retries an affected activated live run; do not refactor generic recovery. Optimize repeated history for an activation, not every execution in Coreza. Activated scheduled/webhook jobs are in scope even though their queue executionMode is "manual"; inactive webhook forwarding to the editor is out of scope. Backtest activation is explicitly excluded despite using the Activate Workflow control. Paper/live broker environments do not alter the rule.

Capture the canonical workflow graph once at accepted live activation, reuse the existing version if revision matches, use it for the lifetime of the activation, and persist version ID/revision, counts, complete results and existing metadata per invocation. Stop and reactivate to use a new revision. This is already the reporting graph model; for non-reporting scheduler/webhook, which currently select the current saved graph, activation-time pinning is an intentional behavior decision under this plan, not a claim of existing parity. Keep existing save/editor behavior; don't silently change a running activation's graph. Confirm UI/API communicates that edits take effect on reactivation if edits are allowed. No new graph table, storage-mode columns, ordinary feature flag, generic execution engine, result compression, event ledger or infrastructure.

## 2. Source evidence and review findings

| Evidence at reviewed head | Status / correction |
| --- | --- |
| 20261206130000_run_scoped_execution_history.sql:114-148, 203-206, 234-238 | Existing capture_workflow_version, unique workflow/revision, graph version on save and reporting activation. Capture locks workflow but does not itself check that a newly inserted revision is current; use locked current row in activation claim. |
| WorkflowLifecycleService.ts:40-113, 125-154, 278-280 | Reporting claim gated by isBrokerPortfolioWorkflow; scheduler/webhook use reporting pin where present. Non-reporting uses ordinary activation update, may have no durable active ID. Backtest has separate lease path. |
| LiveStrategiesRepository.ts:31-35, 145-188, 206-217 | PR currently selects streaming claim, uses positional flags, verifies streaming trigger, and derives retained scope by trigger. Generalize only ordinary live graph binding, preserve protected routing. |
| scheduledWorkflowWorker.ts:62-110; WebhookService.ts:345-432 | Both select graph then insert arrays and enqueue. Active webhook backend branch distinct from inactive frontend branch. Preserve schedule_key, webhook auth/filter/payload, reporting execution ID and full result. |
| WorkflowRepository.ts:161-201; backend types/supabase.ts:28-30 | Non-reporting activation currently sets active_execution_id optionally, with no active version FK; ordinary deactivate does not always clear active_execution_id. Cannot assume a durable graph pin or use a random runner ID as reporting ID. |
| WorkflowRunner, StreamingLifecycleAdapter, workflowRunnerManager, redisRunStorage, RunSyncService | Existing reference writer/batch sync work for reporting streaming, partial and unqualified. Reuse, no per-tick graph lookup or new transport. |
| 20261217080000_live_graph_references.sql, WorkflowRunRepository.clearExecutionHistory | Draft guard rejects all reference row updates/deletes and retained streaming activation deletion; unsuitable for queued scheduled/webhook state transitions or safe clear. Current release blocker. |
| WorkflowExecutionService.executeManual, WorkflowRunRepository.createRun, direct backtest lease/journal | Existing inline manual/scoped and backtest versioning. No conversion or scope reconstruction required. Regression coverage only. |

Current code remains streaming-only, and no runtime qualification is claimed.

## 3. Simplest target design

Reuse workflow_versions, workflow_runs.workflow_version_id, source_workflow_revision, current activation lifecycle and existing reporting pins. A common live activation graph resolver returns exact canonical graph, version/revision, activation ID and *optional* reporting ID. Do not overload reporting ID with non-reporting session identity; maintain existing reporting, retention, portfolio and UI semantics.

| Path | Version binding |
| --- | --- |
| Reporting streaming/scheduler/webhook | Existing live_strategies pin captured transactionally on activation. Same version for every event/job/request. |
| Non-reporting streaming/scheduler/webhook | Pin at same accepted activation boundary; require a durable owner/workflow/activation/version binding and use it at runner start, schedule fire and active webhook admission. |
| Protected isolated execution | Existing protected source and pin, unchanged authority; separately qualified SQL reference projection, default OFF. |
| Manual / inactive webhook / editor / cluster / backtest | Existing behavior, no conversion. |

### Decision for non-reporting activations

Prefer reuse of an existing durable association if the implementation inventory proves one. Current inspected workflow row has active_execution_id but no version pointer, and reporting rows have financial/reporting meanings. Do not create fake live_strategies reports, put a version UUID into active_execution_id, use a mutable latest-version query, or rely on process RAM/Redis TTL as durable retention.

If no existing association satisfies the activation-time requirement, the smallest recommended schema extension is one nullable workflows.active_workflow_version_id FK (not a storage-mode flag), paired with the existing active_execution_id for non-reporting live starts. Use it only for the non-reporting pin; avoid a second copy of the reporting pin. Capture, claim and publish the pair in one owner/revision-checked SQL transaction; protect against untrusted changes and use owner-conditional completion/release. Do not release the pin while any pending writer needs it; drain/verify before replacing it or prove another existing durable retention reference covers that obligation. A pointer alone is not a historical activation ledger or a pending-work proof. If this minimal extension cannot satisfy post-stop publication and existing lifecycle, stop and specify the exact missing primitive for review rather than add a table or new state machine speculatively. This is a proposed design choice, not an applied or pre-approved schema change. The alternative of capturing the current graph at each non-reporting invocation avoids an active pin but violates the requested activation-time semantics; not selected. A full new activation ledger or synthetic reporting rows increases scope and is not selected.

### History contract

Existing reference columns; SQL nodes/edges NULL and existing empty node_clusters representation for new eligible runs. Validate exact owner/workflow/version/revision/counts and live activation provenance at admission/publication; use explicit existing live origin/identity, not just trigger text or absent arrays. Preserve full inline historical snapshots, and distinguish existing backtest parent/child reference shapes. Keep non-reporting history in its existing retention/UI scope (do not populate reporting execution_id merely to satisfy a SQL check). Use existing activation identity in the Redis descriptor and, only if required, existing scope_snapshot for non-reporting history provenance; audit existing scope readers before adopting it. Persist no new storage discriminator. Malformed or missing required pins fail closed; never load latest mutable graph for reference history. Keep queue graph payload for now; removing BullMQ graph transport is not required for this history optimization and would expand worker/recovery risk.

Example: activate at revision 5. All incoming events, scheduled occurrences or active webhook invocations execute V5 and history references V5. Stop, save revision 6 and reactivate: future runs reference V6. Old runs retain V5. Repeated activation of unchanged revision reuses V5. Separate result, variable revision, status and timestamps per run; no shared runtime state.

## 4. Implementation sequence and acceptance

### L4-C0 — Confirm contract (prerequisite)
- [ ] Inventory current activation/start/recovery/deactivation, SQL guards/ACL and installer schema, all affected live writers/readers/retention paths, and existing tests. Confirm actual non-reporting identity and durable association; settle the minimal proposed pin and post-stop pending retention design before schema edits. No assumptions about applied migrations. Check existing frontend/API save rules; communicate reactivation semantics.
- Gate: exact owner and version source for each live trigger, no artificial reporting or manual/backtest change, explicit approved minimal schema decision if needed.

### L4-C1 — Common activated-live graph pin
- [ ] Reuse reporting claim/capture; remove streaming-only storage selection and positional streamingRunner boolean from shared graph validation where appropriate. Keep necessary trigger routing checks, protected_live_source/metadata rejection, source digest and existing protected claim path.
- [ ] Implement non-reporting claim/pin in existing lifecycle with owner/revision compare-and-set, same-ID idempotent verification after unknown response, concurrent-start conflict and ownership-conditional cleanup. Trigger startup/subscription/scheduling and recovery must consume exactly the claimed graph. No run before pin is confirmed; do not treat pending or stale activation as admitted. Resolve stop/start races without releasing a successor's pin.
- Gate: same revision one version, edited revision new version, bad owner/foreign pin/revision race and lost claim response fail safely, no changed reporting identity. Non-reporting activation does not expose a synthetic portfolio.

### L4-C2 — Apply live history writers
- [ ] Keep existing optimized reporting streaming runner and Redis batch sync; generalize validation for non-reporting live session without inventing reporting links. Load once, no graph arrays or extra DB lookups per event. Preserve TTL/caps, insert-or-verify, exact conditional cleanup, result/variable metadata and ordinary admission semantics. Retain unresolved pending data within existing limits; no claim of new durability.
- [ ] Convert only scheduledWorkflowWorker and active WebhookService backend inserts to references through a small shared live-run admission helper/RPC. Verify pin/owner/active state and create queued row together. Preserve schedule_key uniqueness, auth/filters/payload, queue identity/graph, cancellation and error handling. Queue failure and retries must not bind a different revision. Audit recovery of affected runs; fail closed if exact graph/identity unavailable, do not re-run a possibly effected order merely for history repair.
- [ ] Rework streaming-specific draft SQL predicates/guard: immutable graph/owner bindings, allow legitimate queued/running/cancelling/terminal result transitions, retain immutable terminal Redis publication and protected writer authority. Do not accidentally classify manual/backtest rows as new live references. Scope all service RPCs and prevent untrusted writes.
- Gate: all three activated live triggers, reporting and non-reporting, produce correct references and exact results; status updates and retries work. Manual, inactive webhook and backtest retain existing shapes and behavior.

### L4-C3 — History readers
- [ ] Reuse PR version-aware detail/scope hydration in WorkflowRunRepository, useExecutionHistory, useExecutionHistoryScope and affected readers. Non-reporting reference rows remain discoverable through existing unlinked history UI/retention. Preserve old inline arrays, parent/journal behavior and reporting metrics. Lists fetch metadata, detail resolves exact authorized version; no new N+1 or substitution with latest graph.
- Gate: after edits/restart, historical graph and results remain exact, missing/foreign versions rejected, manual and backtest unaffected.

### L4-C4 — Safe stop, clear, expiry and delete (release blocker)
- [ ] Replace trigger-only retention checks with actual live pins, pending publication obligations and existing FK dependencies. Reject unauthorized mutation of retained versions. Coordinate admission cutoff, stop/runner/producer/queue exclusion, exact pending disposition and owner-conditional release before clear/delete/expiry. Reuse existing clear/prune and protected lifecycle contracts; do not treat stop request, empty pending count or TTL as proof. Stale producer cannot recreate cleared history. For scheduled/webhook queued/running rows, preserve cancellation/terminalization; for unlinked/non-reporting expiry, do not block normal retention indefinitely. Versions shared by multiple runs or active pins stay retained.
- [ ] Resolve pre-cutover ambiguity by coordinated stop/drain before new writers, not permanent trigger-wide prohibition or historical data deletion. If proof is unavailable, keep safe rejection and draft status until a minimal reviewed solution exists.
- Gate: active/pending deletion is safely rejected; after verified stop, normal history clear and workflow deletion succeed; publish-vs-delete, retry and partial clear races cannot orphan graph/history. No weakening of protected retirement or backtest lifecycle.

### L4-C5 — Protected boundary and qualification
- [ ] Keep protected_live_source, claimProtected, original FULL v1 graph bytes, digest, source, independent witness, ACK, ownership, financial and retirement logic unchanged. SQL projection remains separate default OFF; both publication paths verify stored row shape on retry. No real broker dispatch enabled.
- Gate: ordinary bypass and wrong source rejected; protected inline/reference retry and lost response preserve existing proof.

### L4-C6 — Migration and release checks
- [ ] Amend only confirmed unapplied draft L4 migrations; otherwise forward repair. Update installer schema/contract, types and docs only as needed. Validate isolated clean install and upgrade, ACL/RLS and readiness. Drain old live producers/jobs and pending inline history before coordinated deployment; exclude old writers. Keep compatible readers and guards on rollback until pins/pending references are safely resolved.
- [ ] Preserve existing unresolved L4 gates: lost ordinary claim response, Redis response/cleanup byte bounds, sustained churn fairness, mixed-version migration/runtime qualification. No FULL v2, XADD tuning, additional general queue redesign or benchmark claim. Existing ordinary retention/admission limitations remain documented. Do not deploy until release blockers and relevant gates are resolved.
- Gate: isolated runtime checks pass and measured equivalent-workload SQL/Redis graph payload reduction, no new streaming hot-path queries or changed financial outcomes. Record tests/builds/checks executed and skipped; no production DB or real trade access.

## 5. Review / verification matrix

| Requirement | Evidence now | Completion check |
| --- | --- | --- |
| Live reporting streaming dedup | Source implemented, unqualified | C1-C2 isolated existing topology regression |
| Live reporting schedule/webhook | Inline rows now | C2 queued status, result, duplicate/retry, auth and version tests |
| Non-reporting live triggers | No durable common pin shown | C0-C2 exact pin, start/stop/restart and unlinked publication tests |
| Manual/editor/cluster/backtest | Existing implementations | C2-C3 regression only; no conversion |
| Historical version fidelity | Partial PR readers | C3 old inline, current edited, missing/cross-tenant graph tests |
| Stop/clear/delete/expiry | Current guard blocks retained scopes | C4 concurrency, pending and safe clear tests |
| Protected boundaries | Existing source + optional projection | C5 isolated source/digest/ACK/retry regression |
| Schema rollout and performance | Unverified | C6 isolated migrations, role checks, comparative measurements |

Use existing package-specific focused tests, build/typecheck, isolated SQL/Redis runtime and existing financial/backtest regression checks at implementation/qualification, not as a claim of work done today. No testing or runtime changes were performed for this plan review. Retain all non-superseded L4 status requirements. Read latest dev AGENTS.md, architecture-analysis, software-architecture, planning-and-task-breakdown and Karpathy guidance; planning definition of done consulted. Directory AGENTS.md lookups under backend/src and docs/plans returned no content; recheck affected directories during implementation. No deployment, merge or application changes authorized by this review.
