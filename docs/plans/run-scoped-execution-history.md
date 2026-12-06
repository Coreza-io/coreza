# Run-scoped execution history and workflow snapshots

## Expected behavior

- In the workflow editor’s **Executions** tab, show the currently running Backtest or Live activation. When neither is running, show the most recently started run. Choose the run by its actual start time, then apply the existing log filters within that run. A run with no captured events shows an empty history.
- From **Backtest Results** or **Live Strategy Results**, the Workflow link opens that specific run’s workflow in read-only mode, with its own execution logs. Later edits apply to future runs. The regular workflow link continues to open the editable workflow.

## Reuse the stored run identities

1. **Backtests.** Add a nullable `backtests.workflow_run_id` reference and set it at creation from the database-backed backtest’s `context.runId`. [WorkflowLifecycleService](../../coreza-backend/src/workflow/WorkflowLifecycleService.ts) already saves nodes, edges, nested clusters, and the source revision on the parent `workflow_runs` row. [BacktestBarHistory](../../coreza-backend/src/backtest/session/BacktestBarHistory.ts) already associates each bar with that parent through `scope_snapshot.backtestParentRunId`. Keep one graph on the parent. Validate that the referenced parent is a Backtest run for the same workflow and owner.
2. **Live.** Save the workflow graph and revision once on the existing `live_strategies` activation record when the activation is claimed. Persist and execute the same accepted graph. Use it when restarting that activation’s stream runner and when scheduling or dispatching webhook work that belongs to that activation. Live stream event rows already carry `workflow_runs.execution_id` through [RunSyncService](../../coreza-backend/src/workers/RunSyncService.ts). Populate the same field with the reporting activation ID on scheduled and webhook event rows when those events belong to a Live report. Keep each event’s own row ID and recorded results.
3. Add the nullable fields and scoped query indexes in an additive migration. Update the installer schema and generated types. Use the existing reporting ownership rules and backend writes for snapshots. Store the canonical graph and node configuration, excluding resolved credentials and runtime outputs.

## Scope the existing history and results views

- Resolve the default scope from the owned workflow’s `active_execution_id` when it identifies a Backtest parent or Live activation. Otherwise select the latest Backtest parent or Live activation by `started_at` with a stable ID tie-breaker. Resolve this independently of log filters and page limits. Keep the workflow-wide history for workflows with no Backtest or Live run.
- In [useExecutionHistory](../../src/hooks/useExecutionHistory.ts), select a Backtest parent and its bar rows by parent ID, or Live event rows by activation ID. Apply the same scope to pagination, selected details, counts, polling and realtime updates. Clear cached rows and selection when the scope changes. Keep the existing per-bar capture setting and live log pipeline.
- In [BacktestResults](../../src/pages/BacktestResults.tsx), use the selected Backtest ID or Live activation ID in the Workflow link. Resolve that ID under the existing owner and workflow checks. An explicit results link stays on its selected run during refresh. Reuse [ExecutionDetailView](../../src/components/workflow/ExecutionDetailView.tsx) to render the saved graph before a log is selected and overlay the selected log’s node results afterward.
- For existing Backtests, recover the link when exactly one retained parent for the same owner and workflow recorded that `backtest_id` in its BacktestInit output. Older Live events can keep showing their saved event graphs. Where the run-level snapshot is unavailable, say so and keep any attributable logs accessible.

## Retention and clearing

The current [history cleanup](../../coreza-backend/src/workflow/WorkflowRunRepository.ts) expires completed history after 24 hours, including Backtest parent graphs. Keep linked snapshots and captured logs while their Backtest or Live result exists. Scope **Clear execution history** to the displayed completed run and preserve the result record and snapshot. Deleting a result makes its history eligible for cleanup. Keep the existing expiry for unlinked history. This increases storage for retained logs and preserves the current capture settings.

This PR contains the implementation plan. Testing is outside its scope.
