import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useUserPreferences } from "@/contexts/UserPreferencesContext";
import { ExecutionDetailView } from "@/components/workflow/ExecutionDetailView";
import {
  EMPTY_EXECUTION_HISTORY_FILTERS, ExecutionHistoryPanel, toExecutionFilters,
} from "@/components/workflow/ExecutionHistoryPanel";
import { useExecutionHistory } from "@/hooks/useExecutionHistory";
import { backtestTradesHistoryUrl, snapshotExecution, useExecutionHistoryScope } from "@/hooks/useExecutionHistoryScope";

export default function WorkflowRunHistory() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const backtestId = params.get("backtestId");
  const liveExecutionId = params.get("liveExecutionId");
  const validTarget = Boolean(backtestId) !== Boolean(liveExecutionId);
  const { timezone: preferredTimezone } = useUserPreferences();
  const timezone = preferredTimezone || "UTC";
  const [filters, setFilters] = useState(EMPTY_EXECUTION_HISTORY_FILTERS);
  const executionFilters = useMemo(() => toExecutionFilters(filters, timezone), [filters, timezone]);
  const run = useExecutionHistoryScope(id ?? null, validTarget, backtestId, liveExecutionId);
  const history = useExecutionHistory(id ?? null, executionFilters, Boolean(run.scope), run.scope);
  const snapshot = useMemo(() => id && run.scope ? snapshotExecution(id, run.scope) : null, [id, run.scope]);
  const execution = history.selectedExecution ?? snapshot;
  const backUrl = backtestId
    ? `/dashboard/backtests/${encodeURIComponent(backtestId)}`
    : liveExecutionId ? `/dashboard/live/${id}?executionId=${encodeURIComponent(liveExecutionId)}` : "/dashboard/workflows";
  const refresh = () => { run.refresh(); void history.refresh(); };

  return (
    <div className="flex h-screen min-h-0 flex-col">
      <header className="flex items-center gap-4 border-b py-4 pl-16 pr-4">
        <Link to={backUrl} className="text-sm text-primary hover:underline">Back to results</Link>
        <h1 className="text-sm font-semibold">Workflow at run</h1>
        {run.scope?.versionId && run.scope.graph && (
          <Link
            to={`/dashboard/workflow/${id}?restoreVersion=${encodeURIComponent(run.scope.versionId)}`}
            className="ml-auto text-sm text-primary hover:underline"
          >
            Restore to Editor
          </Link>
        )}
      </header>
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <ExecutionHistoryPanel
          workflowId={run.scope ? id ?? null : null} runScope={run.scope} selectedExecution={history.selectedExecution}
          selectedExecutionId={history.selectedExecutionId} onSelectExecution={history.setSelectedExecution}
          autoRefresh={history.autoRefresh} onAutoRefreshChange={history.setAutoRefresh}
          onRefresh={refresh} onRetry={refresh}
          onClearHistory={async () => {
            const deleted = await history.clearHistory();
            run.refresh();
            return deleted;
          }}
          executions={history.executions} loading={run.loading || history.loading}
          getDuration={history.getDuration} hasMore={history.hasMore} loadingMore={history.loadingMore}
          onLoadMore={history.loadMore} filters={filters} onApplyFilters={setFilters}
          timezone={timezone} error={run.error ?? history.error}
        />
        {execution && Array.isArray(execution.nodes) && Array.isArray(execution.edges) ? (
          <ExecutionDetailView
            execution={execution} timezone={timezone} nodes={[]} edges={[]}
            nodeExecutions={history.selectedExecution ? history.getNodeExecutions(history.selectedExecution) : []}
            loading={history.detailLoading}
            backtestTradesUrl={backtestTradesHistoryUrl(run.scope)}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            {run.loading ? "Loading workflow snapshot…" : run.error ?? "Workflow snapshot unavailable"}
          </div>
        )}
      </div>
    </div>
  );
}
