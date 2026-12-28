import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { apiClient } from "@/lib/apiClient";
import type { ExecutionRun } from "./useExecutionHistory";

export interface ExecutionHistoryScope {
  kind: "backtest" | "live";
  id: string | null;
  reportId: string | null;
  versionId: string | null;
  graphOmitted?: boolean;
  status: string;
  historyCleared?: boolean;
  liveJournal?: {
    mode: "journal_storage_v1"; generation: string; published: string; epoch: number;
    state: "claimed" | "open" | "closing" | "settled"; pending: number | null; oldestMs: number | null;
  };
  journal?: {
    state: "capturing" | "uploading" | "available" | "incomplete" | "failed" | "retrying" | "quota_blocked" | "missing" | "clearing" | "cleared" | "expired";
    captureState: "capturing" | "complete" | "incomplete" | "failed";
    archivedEvents: number;
    expectedEvents: number | null;
    readSource?: "local" | "remote";
    readableEvents?: number;
    storageVerifiedAt: string | null;
    archivedAt: string | null;
    expiresAt: string | null;
    archivedObjects: number;
    storedBytes: number;
    rawBytes: number;
  };
  startedAt: string | null;
  completedAt: string | null;
  graph: Pick<ExecutionRun, "nodes" | "edges" | "node_clusters"> | null;
}

export function useExecutionHistoryScope(
  workflowId: string | null, enabled: boolean, backtestId?: string | null, liveExecutionId?: string | null,
) {
  const { user, session } = useAuth();
  const token = session?.access_token;
  const key = JSON.stringify([user?.id, workflowId, backtestId, liveExecutionId]);
  const [state, setState] = useState<{ key: string; scope: ExecutionHistoryScope | null | undefined; error: string | null }>();
  const refreshRef = useRef<() => void>();
  useEffect(() => {
    if (!enabled || !workflowId || !user?.id || !token) {
      setState(undefined);
      return;
    }
    let active = true;
    let loading = false;
    let refreshQueued = false;
    let lastCheck = 0;
    let previous: ExecutionHistoryScope | null | undefined;
    const controller = new AbortController();
    const refresh = async (manual = false) => {
      if (!active) return;
      if (loading) {
        refreshQueued ||= manual;
        return;
      }
      loading = true;
      lastCheck = Date.now();
      try {
        const query = new URLSearchParams();
        if (backtestId) query.set("backtestId", backtestId);
        if (liveExecutionId) query.set("liveExecutionId", liveExecutionId);
        if (previous?.id && previous.graph) {
          query.set("knownRunId", previous.id);
          if (previous.kind === "live" && previous.versionId) query.set("knownVersionId", previous.versionId);
        }
        const response = await apiClient.request(
          `/workflows/${encodeURIComponent(workflowId)}/execution-history-scope?${query}`,
          { token, signal: controller.signal },
        );
        if ([401, 403, 404].includes(response.status) || (response.status === 409 && previous?.liveJournal)) {
          previous = undefined;
        }
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "Could not load execution history");
        if (!active) return;
        const scope = data.scope as ExecutionHistoryScope | null;
        if (scope && previous && scope.id === previous.id && scope.kind === previous.kind && scope.versionId === previous.versionId && !scope.graph &&
            !scope.historyCleared && (scope.kind === "backtest" || scope.graphOmitted === true)) {
          scope.graph = previous.graph;
        }
        previous = scope;
        setState({ key, scope, error: null });
      } catch (error) {
        if (active) setState({ key, scope: previous, error: error instanceof Error ? error.message : "Could not load execution history" });
      } finally {
        loading = false;
        if (refreshQueued) {
          refreshQueued = false;
          void refresh();
        }
      }
    };
    refreshRef.current = () => { void refresh(true); };
    void refresh();
    const onVisible = () => { if (!document.hidden) void refresh(true); };
    if (backtestId || liveExecutionId) {
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("focus", onVisible);
      window.addEventListener("online", onVisible);
    }
    const interval = window.setInterval(() => {
      if (!document.hidden && (previous?.journal?.state !== "available" || Date.now() - lastCheck >= 15_000)) void refresh();
    }, 5000);
    return () => {
      active = false;
      controller.abort();
      refreshRef.current = undefined;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [enabled, workflowId, user?.id, token, backtestId, liveExecutionId, key]);

  const refresh = useCallback(() => refreshRef.current?.(), []);
  const current = enabled && state?.key === key ? state : undefined;
  return { scope: current?.scope, error: current?.error, loading: enabled && !current, refresh };
}

export function snapshotExecution(workflowId: string, scope: ExecutionHistoryScope): ExecutionRun | null {
  const runId = scope.id ?? scope.reportId;
  if (!scope.graph || !runId) return null;
  return {
    ...scope.graph, id: runId, workflow_id: workflowId, workflow_version_id: scope.versionId,
    status: scope.status, started_at: scope.startedAt ?? "", completed_at: scope.completedAt,
    result: null, error_message: null, initiated_by: null, node_count: null, edge_count: null,
    parent_run_id: null, bar_symbol: null, bar_time: null, bar_index: null,
    execution_mode: scope.kind, bar_history: null, execution_id: scope.kind === "live" ? scope.id : null,
  };
}
