/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { useId, useState, useEffect, useCallback, useRef, useMemo } from "react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { apiClient } from "@/lib/apiClient";
import type { ExecutionHistoryScope } from "./useExecutionHistoryScope";
import { normalizePersistedNodeResult } from "@/utils/persistedNodeResult";
import { formatExecutionElapsed, isMeasuredDuration } from "@/utils/executionDuration";

const PAGE_SIZE = 20;
const MAX_CACHED_EXECUTIONS = 200;
const BAR_PARENT = "scope_snapshot->>backtestParentRunId";
const BAR_SYMBOL = "scope_snapshot->>backtestBarSymbol";
const BAR_TIME = "scope_snapshot->>backtestBarTime";
const BAR_INDEX = "scope_snapshot->backtestBarIndex";
const SUMMARY_COLUMNS: string = `id,workflow_id,execution_id,status,started_at,completed_at,error_message,initiated_by,node_count,edge_count,parent_run_id:${BAR_PARENT},bar_symbol:${BAR_SYMBOL},bar_time:${BAR_TIME},bar_index:${BAR_INDEX},execution_mode:scope_snapshot->>executionMode,bar_history:scope_snapshot->barHistory,elapsed_ms:scope_snapshot->backtestElapsedMs`;
export type ExecutionSummary = Omit<ExecutionRun, "result" | "nodes" | "edges" | "node_clusters">;

export type ExecutionStatus =
  | "all"
  | "success"
  | "failed"
  | "running"
  | "pending"
  | "cancelled";

export type ExecutionHistorySort = "newest" | "oldest";

export interface ExecutionFilters {
  status?: ExecutionStatus;
  sort?: ExecutionHistorySort;
  dateFrom?: Date | null;
  dateTo?: Date | null;
  barSymbol?: string;
  barFrom?: string;
  barTo?: string;
  hideWarmupBars?: boolean;
}

export interface NodeExecutionLog {
  nodeId: string;
  nodeName: string;
  startedAt: string;
  completedAt: string;
  durationMs?: number;
  status: "success" | "failed" | "skipped";
  input: unknown;
  output: unknown;
  itemCount: number;
  error?: string;
}

type ExecutionNodeResult =
  | {
      success?: boolean;
      status?: string;
      data?: unknown;
      error?: string;
      [key: string]: unknown;
    }
  | unknown;

export interface ExecutionResultPayload {
  success?: boolean;
  nodeResults?: Record<string, ExecutionNodeResult>;
  executionOrder?: string[];
  timing?: Record<string, { avgMs: number; totalMs: number; count: number }>;
  error?: string | { code?: string; phase?: string; message?: string };
  data?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface ExecutionRun {
  archive_sequence?: number;
  live_cursor?: string;
  elapsed_ms?: number | null;
  id: string;
  workflow_id: string;
  execution_id?: string | null;
  workflow_version_id?: string | null;
  source_workflow_revision?: number | null;
  live_activation_id?: string | null;
  status: string;
  started_at: string;
  completed_at: string | null;
  error_message: string | null;
  result: ExecutionResultPayload | null;
  initiated_by: string | null;
  // Workflow snapshot at execution time
  nodes: unknown[] | null;
  edges: unknown[] | null;
  node_clusters: unknown;
  node_count: number | null;
  edge_count: number | null;
  parent_run_id: string | null;
  bar_symbol: string | null;
  bar_time: string | null;
  bar_index: number | null;
  execution_mode: string | null;
  bar_history: boolean | null;
}

// Compare only the selected run on refresh, with a bounded traversal of persisted JSON.
// If the budget is exceeded, accept the fresh record so real updates are never hidden.
function sameExecution(previous: ExecutionRun, next: ExecutionRun): boolean {
  let remaining = 20000;
  const equal = (a: unknown, b: unknown, depth = 0): boolean => {
    if (--remaining < 0 || depth > 64) return false;
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every(key => Object.prototype.hasOwnProperty.call(b, key) &&
      equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], depth + 1));
  };
  const fields: (keyof ExecutionRun)[] = [
    "id", "workflow_id", "execution_id", "workflow_version_id", "status", "started_at", "completed_at", "error_message", "elapsed_ms",
    "result", "initiated_by", "source_workflow_revision", "live_activation_id", "nodes", "edges", "node_clusters", "node_count", "edge_count", "parent_run_id", "bar_symbol", "bar_time", "bar_index", "execution_mode", "bar_history",
  ];
  return fields.every(field => equal(previous[field], next[field]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toExclusiveDateTo(date: Date): Date {
  const end = new Date(date);
  end.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + 1);
  return end;
}

function filtersBars(filters: ExecutionFilters): boolean {
  return Boolean(filters.barSymbol || filters.barFrom || filters.barTo);
}

function matchesExecutionFilters(
  execution: ExecutionSummary,
  filters: ExecutionFilters,
): boolean {
  if (
    filters.status &&
    filters.status !== "all" &&
    execution.status !== filters.status
  ) {
    return false;
  }

  const startedAtMs = new Date(execution.started_at).getTime();

  if (filters.dateFrom) {
    const fromMs = filters.dateFrom.getTime();
    if (startedAtMs < fromMs) {
      return false;
    }
  }

  if (filters.dateTo) {
    const exclusiveEndMs = toExclusiveDateTo(filters.dateTo).getTime();
    if (startedAtMs >= exclusiveEndMs) {
      return false;
    }
  }

  if (filters.hideWarmupBars && execution.bar_index !== null && execution.bar_index < 0) return false;

  if (filtersBars(filters)) {
    if (!execution.bar_time || (filters.barSymbol && execution.bar_symbol !== filters.barSymbol)) return false;
    const barTime = Date.parse(execution.bar_time);
    if (filters.barFrom && barTime < Date.parse(filters.barFrom)) return false;
    if (filters.barTo && barTime > Date.parse(filters.barTo)) return false;
  }
  return true;
}

function inHistoryScope(run: ExecutionSummary, kind?: ExecutionHistoryScope["kind"], id?: string | null): boolean {
  if (!kind) return true;
  if (!id) return false;
  return kind === "backtest" ? run.id === id || run.parent_run_id === id : run.execution_id === id && !run.parent_run_id;
}

function applyFiltersToQuery(workflowId: string, filters: ExecutionFilters, runKind?: ExecutionHistoryScope["kind"], scopeId?: string | null) {
  let query = supabase
    .from("workflow_runs")
    .select(SUMMARY_COLUMNS)
    .eq("workflow_id", workflowId);
  if (runKind === "backtest" && scopeId) query = query.or(`id.eq.${scopeId},${BAR_PARENT}.eq.${scopeId}`);
  if (runKind === "live" && scopeId) query = query.eq("execution_id", scopeId).is(BAR_PARENT, null);

  if (filters.status && filters.status !== "all") {
    query = query.eq("status", filters.status);
  }

  if (filters.dateFrom) {
    query = query.gte("started_at", filters.dateFrom.toISOString());
  }

  if (filters.dateTo) {
    query = query.lt(
      "started_at",
      toExclusiveDateTo(filters.dateTo).toISOString(),
    );
  }

  if (filtersBars(filters)) query = query.not(BAR_TIME, "is", null);
  if (filters.barSymbol) query = query.eq(BAR_SYMBOL, filters.barSymbol);
  if (filters.barFrom) query = query.gte(BAR_TIME, filters.barFrom);
  if (filters.barTo) query = query.lte(BAR_TIME, filters.barTo);
  // Warm-up bars have negative indexes. Runs without a bar index stay visible.
  if (filters.hideWarmupBars) query = query.or(`${BAR_INDEX}.is.null,${BAR_INDEX}.gte.0`);
  return query;
}

function barMetadata(snapshot: unknown) {
  const fields = isRecord(snapshot) ? snapshot : {};
  return {
    live_activation_id: typeof fields.liveActivationId === "string" ? fields.liveActivationId :
      typeof fields.streamHistoryActivationId === "string" ? fields.streamHistoryActivationId : null,
    parent_run_id: typeof fields.backtestParentRunId === "string" ? fields.backtestParentRunId : null,
    bar_symbol: typeof fields.backtestBarSymbol === "string" ? fields.backtestBarSymbol : null,
    bar_time: typeof fields.backtestBarTime === "string" ? fields.backtestBarTime : null,
    bar_index: typeof fields.backtestBarIndex === "number" ? fields.backtestBarIndex : null,
    execution_mode: typeof fields.executionMode === "string" ? fields.executionMode : null,
    bar_history: typeof fields.barHistory === "boolean" ? fields.barHistory : null,
    elapsed_ms: isMeasuredDuration(fields.backtestElapsedMs) ? fields.backtestElapsedMs : null,
  };
}

const toSummary = (run: ExecutionSummary): ExecutionSummary => ({
  id: run.id, workflow_id: run.workflow_id, execution_id: run.execution_id, status: run.status, started_at: run.started_at,
  completed_at: run.completed_at, error_message: run.error_message, initiated_by: run.initiated_by,
  node_count: run.node_count, edge_count: run.edge_count,
  parent_run_id: run.parent_run_id, bar_symbol: run.bar_symbol, bar_time: run.bar_time, bar_index: run.bar_index,
  execution_mode: run.execution_mode, bar_history: run.bar_history, archive_sequence: run.archive_sequence, live_cursor: run.live_cursor,
  elapsed_ms: run.elapsed_ms,
});

type HistoryTime = "started_at" | "bar_time";
type JournalSearch = { token: string; rows: ExecutionSummary[]; after?: ExecutionSummary };

function compareSummaries(a: ExecutionSummary, b: ExecutionSummary, timeColumn: HistoryTime): number {
  const aTime = a[timeColumn] ?? "";
  const bTime = b[timeColumn] ?? "";
  if (aTime !== bTime) return aTime > bTime ? -1 : 1;
  return b.id.localeCompare(a.id);
}

function mergeSummaries(
  current: ExecutionSummary[], incoming: ExecutionSummary[], compare: (a: ExecutionSummary, b: ExecutionSummary) => number,
): ExecutionSummary[] {
  const byId = new Map(current.map(run => [run.id, run]));
  for (const run of incoming) {
    const previous = byId.get(run.id);
    const next = toSummary(run);
    byId.set(run.id, previous && Object.keys(next).every(key => previous[key as keyof ExecutionSummary] === next[key as keyof ExecutionSummary]) ? previous : next);
  }
  return [...byId.values()].sort(compare);
}

function getItemCount(data: unknown): number {
  if (Array.isArray(data)) {
    return data.length;
  }

  if (data === null || data === undefined) {
    return 0;
  }

  return 1;
}

export function useExecutionHistory(
  workflowId: string | null,
  filters: ExecutionFilters = {},
  enabled = true,
  runScope?: ExecutionHistoryScope | null,
) {
  const { user, session } = useAuth();
  const runKind = runScope?.kind;
  const scopeId = runScope?.id;
  const scopeGraph = runScope?.graph;
  const versionId = runScope?.versionId;
  const graphAvailable = Boolean(scopeGraph);
  const live = runKind === "live" ? runScope?.liveJournal : undefined;
  const journalMode = Boolean(live || (runKind === "backtest" && runScope?.journal));
  const journalPath = journalMode && workflowId && scopeId
    ? `/workflows/${encodeURIComponent(workflowId)}/${live ? "live" : "backtest"}-history/${encodeURIComponent(scopeId)}`
    : null;
  const historyCleared = Boolean(runScope?.historyCleared);
  const canRead = enabled && !runScope?.historyCleared && (!runKind || Boolean(scopeId));
  const [executions, setExecutions] = useState<ExecutionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [continuingSearch, setContinuingSearch] = useState(false);
  const journalSearch = useRef<JournalSearch>();
  const browsingLiveSnapshot = useRef(false);
  const archiveSnapshot = useRef<string>();
  const liveDetailSnapshot = useRef<string>();
  const journalPageSource = useRef<"local" | "remote">();
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const [selectedExecution, publishSelectedExecution] = useState<ExecutionRun | null>(null);
  const [selectedExecutionId, setSelectedExecutionId] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { status, barSymbol, barFrom, barTo, hideWarmupBars } = filters;
  const ascending = filters.sort === "oldest";
  const dateFrom = filters.dateFrom?.getTime();
  const dateTo = filters.dateTo?.getTime();
  const dataScope = useMemo(() => ({}), [user?.id, workflowId, status, dateFrom, dateTo, barSymbol, barFrom, barTo, hideWarmupBars, runKind, scopeId, versionId, graphAvailable, journalMode, live?.generation, live?.epoch, historyCleared]);
  const previousDataScope = useRef<object | null>(null);
  const previousAscending = useRef(ascending);
  const scope = useMemo(() => ({ owner: user?.id, workflowId, status, dateFrom, dateTo, barSymbol, barFrom, barTo, hideWarmupBars, ascending, enabled: canRead, runKind, scopeId, versionId, graphAvailable, historyCleared, dataScope }), [user?.id, workflowId, status, dateFrom, dateTo, barSymbol, barFrom, barTo, hideWarmupBars, ascending, canRead, runKind, scopeId, versionId, graphAvailable, historyCleared, dataScope]);
  const currentScope = useRef<typeof scope | null>(scope);
  currentScope.current = scope;
  const selectedArchiveSequence = useRef<number>();
  const selection = useRef<string | null>(null);
  const detailRequest = useRef(0);
  const journalDetailRequest = useRef<AbortController>();
  const journalPageRequests = useRef(new Set<AbortController>());
  const details = useRef(new Map<string, ExecutionRun>());
  const cursor = useRef<ExecutionSummary | null>(null);
  const firstRow = useRef<ExecutionSummary | null>(null);
  const firstFlight = useRef<object | null>(null);
  const pageFlight = useRef<object | null>(null);
  const channelId = useId();
  const subscriptionVersion = useRef(0);
  const detailFlight = useRef<{ id: string; promise: Promise<void>; queued: boolean } | null>(null);
  const normalizedFilters = useMemo(() => ({ status, dateFrom: dateFrom === undefined ? undefined : new Date(dateFrom), dateTo: dateTo === undefined ? undefined : new Date(dateTo), barSymbol, barFrom, barTo, hideWarmupBars }), [status, dateFrom, dateTo, barSymbol, barFrom, barTo, hideWarmupBars]);
  const timeColumn: HistoryTime = filtersBars(normalizedFilters) ? "bar_time" : "started_at";
  const timeQueryColumn = timeColumn === "bar_time" ? BAR_TIME : timeColumn;
  const compare = useCallback((a: ExecutionSummary, b: ExecutionSummary) =>
    ascending ? compareSummaries(b, a, timeColumn) : compareSummaries(a, b, timeColumn), [ascending, timeColumn]);
  const isCurrent = useCallback(() => currentScope.current === scope, [scope]);

  const fetchJournalPage = useCallback(async (
    after?: ExecutionSummary, pending?: JournalSearch, snapshot?: string,
  ): Promise<{ rows: ExecutionSummary[]; unavailable?: boolean; snapshot?: string; detailSnapshot?: string; next?: JournalSearch; readSource?: "local" | "remote"; restart?: boolean }> => {
    if (!journalPath) return { rows: [] };
    const query = new URLSearchParams();
    if (status && status !== "all") query.set("status", status);
    if (ascending) query.set("ascending", "1");
    if (normalizedFilters.dateFrom) query.set("dateFrom", normalizedFilters.dateFrom.toISOString());
    if (normalizedFilters.dateTo) query.set("dateTo", toExclusiveDateTo(normalizedFilters.dateTo).toISOString());
    if (barSymbol) query.set("barSymbol", barSymbol);
    if (barFrom) query.set("barFrom", barFrom);
    if (barTo) query.set("barTo", barTo);
    if (hideWarmupBars) query.set("hideWarmup", "1");
    const afterTime = after?.[timeColumn];
    if (after && afterTime) {
      query.set("afterTime", afterTime);
      query.set("afterId", after.id);
      if (after.live_cursor) query.set("afterToken", after.live_cursor);
    }
    if (pending) query.set("continuation", pending.token);
    if (snapshot) query.set("snapshot", snapshot);
    const controller = new AbortController();
    journalPageRequests.current.add(controller);
    try {
      const response = await apiClient.request(`${journalPath}?${query}`, {
        token: session?.access_token, signal: controller.signal, headers: { "X-Coreza-History-Source": "local" },
      });
      if (response.status === 404 || (runKind === "live" && [401, 403].includes(response.status))) {
        return { rows: [], unavailable: true };
      }
      const body = await response.json();
      if (body.unavailable) return { rows: [], unavailable: true };
      if (response.status === 409 && body.code === "HISTORY_SNAPSHOT_RESTART") return { rows: [], restart: true };
      if (!response.ok) throw new Error(body.message || "Failed to load archived history");
      const rows = mergeSummaries(pending?.rows ?? [], body.rows, compare).slice(0, PAGE_SIZE);
      const page = { rows, snapshot: body.snapshot as string | undefined, detailSnapshot: body.detailSnapshot as string | undefined,
        readSource: body.readSource as "local" | "remote" | undefined };
      if (!body.more) return page;
      const boundary = rows[PAGE_SIZE - 1]?.[timeColumn];
      if (boundary) {
        const nextBound = Date.parse(body.more.nextBound);
        const last = Date.parse(boundary);
        // Strict comparison leaves same-millisecond ties to the complete scan.
        if (ascending ? nextBound > last : nextBound < last) return page;
      }
      return { ...page, next: { token: body.more.token as string, rows, after } };
    } finally {
      journalPageRequests.current.delete(controller);
    }
  }, [journalPath, runKind, status, ascending, normalizedFilters, barSymbol, barFrom, barTo, hideWarmupBars, timeColumn, session?.access_token, compare]);

  const updateJournalSearch = useCallback((next?: JournalSearch) => {
    journalSearch.current = next;
    setContinuingSearch(Boolean(next));
  }, []);

  const loadDetail = useCallback((runId: string, force = false): Promise<void> => {
    if (!isCurrent() || !scope.enabled || !scope.owner || !scope.workflowId) return Promise.resolve();
    if (detailFlight.current?.id === runId) { detailFlight.current.queued ||= force; return detailFlight.current.promise; }
    const cached = journalPath && runId !== scopeId ? undefined : details.current.get(runId);
    if (cached && !force) { setDetailLoading(false); publishSelectedExecution(cached); return Promise.resolve(); }
    const request = ++detailRequest.current;
    setDetailLoading(true); setError(null);
    const promise = (async () => {
      try {
        let next: ExecutionRun;
        if (journalPath && runId !== scopeId) {
          journalDetailRequest.current?.abort();
          const controller = new AbortController();
          journalDetailRequest.current = controller;
          const sequence = selectedArchiveSequence.current;
          const locator = scope.runKind === "live" && liveDetailSnapshot.current
            ? `?snapshot=${encodeURIComponent(liveDetailSnapshot.current)}` : sequence === undefined ? "" : `?sequence=${sequence}`;
          const response = await apiClient.request(`${journalPath}/events/${encodeURIComponent(runId)}${locator}`, {
            token: session?.access_token, signal: controller.signal, headers: { "X-Coreza-History-Source": "local" },
          });
          if (!response.ok) {
            if ((response.status === 404 || (scope.runKind === "live" && [401, 403, 409].includes(response.status))) &&
                isCurrent() && request === detailRequest.current && selection.current === runId) {
              details.current.delete(runId);
              publishSelectedExecution(null);
            }
            const body = await response.json().catch(() => null);
            throw new Error(body?.message || "Failed to load archived history");
          }
          next = (await response.json()).event;
        } else {
          let query = supabase.from("workflow_runs")
            .select("id,workflow_id,initiated_by,status,started_at,completed_at,error_message,result,execution_id,schedule_key,nodes,edges,node_clusters,workflow_version_id,source_workflow_revision,scope_kind,scope_cluster_id,scope_snapshot,idempotency_key,request_fingerprint,cancel_requested_at,cancel_acknowledged_at,node_count,edge_count,variable_revision,protected_live_publication")
            .eq("workflow_id", scope.workflowId!).eq("id", runId);
          if (scope.runKind === "backtest" && scope.scopeId) query = query.or(
            `id.eq.${scope.scopeId},${BAR_PARENT}.eq.${scope.scopeId}`,
          );
          if (scope.runKind === "live" && scope.scopeId) query = query.eq("execution_id", scope.scopeId).is(BAR_PARENT, null);
          const { data, error: queryError } = await query.single();
          if (queryError) throw queryError;
          if (data.scope_snapshot && typeof data.scope_snapshot === "object" &&
              "streamHistoryActivationId" in data.scope_snapshot && data.result &&
              typeof data.result === "object" && "corezaLivePackV1" in data.result) {
            const response = await apiClient.request(
              `/workflows/${encodeURIComponent(scope.workflowId!)}/runs/${encodeURIComponent(runId)}/status`,
              { token: session?.access_token },
            );
            const body = await response.json();
            if (!response.ok || body?.run?.id !== runId || body.run.workflow_id !== scope.workflowId ||
                body.run.initiated_by !== scope.owner || body.run.execution_id !== data.execution_id ||
                body.run.workflow_version_id !== data.workflow_version_id || !("result" in body.run)) {
              throw new Error("Live history detail is unavailable. Refresh and retry.");
            }
            data.result = body.run.result;
          }
          next = { ...(data as Omit<ExecutionRun, keyof ReturnType<typeof barMetadata>>), ...barMetadata(data?.scope_snapshot) };
        }
        if (!isCurrent() || request !== detailRequest.current || selection.current !== runId) return;
        if (!inHistoryScope(next, scope.runKind, scope.scopeId)) throw new Error("Execution is outside the selected run");
        const hasInlineGraph = scope.runKind !== "backtest" && !next.parent_run_id &&
          Array.isArray(next.nodes) && Array.isArray(next.edges);
        // Stored inline arrays are authoritative. A live row with a version but
        // without inline arrays must resolve its own activation's immutable graph.
        if (scope.runKind === "live" && next.workflow_version_id && !hasInlineGraph &&
            (next.nodes !== null || next.edges !== null || next.initiated_by !== scope.owner ||
              scope.versionId !== next.workflow_version_id)) {
          throw new Error("Live history graph reference is invalid or unavailable");
        }
        if (next.live_activation_id && (!next.workflow_version_id || next.nodes !== null || next.edges !== null ||
            next.initiated_by !== scope.owner || (next.execution_id && next.execution_id !== next.live_activation_id))) {
          throw new Error("Queued live history graph reference is invalid");
        }
        if (hasInlineGraph) {
          // Inline arrays are the historical record. Only recover absent legacy
          // cluster metadata from the matching activation snapshot.
          if (scope.runKind === "live" && !next.workflow_version_id && scopeGraph &&
              (!Array.isArray(next.node_clusters) || next.node_clusters.length === 0) &&
              JSON.stringify(next.nodes) === JSON.stringify(scopeGraph.nodes) &&
              JSON.stringify(next.edges) === JSON.stringify(scopeGraph.edges)) {
            next = { ...next, node_clusters: scopeGraph.node_clusters };
          }
        } else if (scopeGraph && (scope.runKind === "backtest" ||
            (next.workflow_version_id != null && next.workflow_version_id === scope.versionId) ||
            (scope.runKind === "live" && !next.workflow_version_id &&
              (!Array.isArray(next.nodes) || (JSON.stringify(next.nodes) === JSON.stringify(scopeGraph.nodes) &&
                JSON.stringify(next.edges) === JSON.stringify(scopeGraph.edges)))))) {
          next = { ...next, ...scopeGraph };
        } else if (next.parent_run_id || next.workflow_version_id) {
          const { data: parent, error: parentError } = next.parent_run_id
            ? await supabase.from("workflow_runs")
              .select("nodes,edges,node_clusters,workflow_version_id,source_workflow_revision")
              .eq("workflow_id", scope.workflowId!).eq("id", next.parent_run_id).is(BAR_PARENT, null)
              .maybeSingle()
            : { data: next, error: null };
          if (!isCurrent() || request !== detailRequest.current || selection.current !== runId) return;
          if (parentError) throw parentError;
          const { data: graph, error: graphError } = parent?.workflow_version_id
            ? await supabase.from("workflow_versions").select("nodes,edges,node_clusters,source_workflow_revision")
              .eq("workflow_id", scope.workflowId!).eq("id", parent.workflow_version_id).maybeSingle()
            : { data: parent, error: null };
          if (!isCurrent() || request !== detailRequest.current || selection.current !== runId) return;
          if (graphError || !graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
            throw new Error("The execution graph snapshot is unavailable");
          }
          const fullRunReference = next.workflow_version_id && !next.parent_run_id &&
            scope.runKind !== "backtest" && next.execution_mode !== "backtest";
          if (fullRunReference && (next.nodes !== null || next.edges !== null || next.initiated_by !== scope.owner ||
              graph.source_workflow_revision !== next.source_workflow_revision || graph.nodes.length !== next.node_count ||
              graph.edges.length !== next.edge_count || !Array.isArray(graph.node_clusters))) {
            throw new Error("Execution history graph reference does not match the saved version");
          }
          next = { ...next, nodes: graph.nodes, edges: graph.edges, node_clusters: graph.node_clusters };
        }
        if (!matchesExecutionFilters(next, normalizedFilters)) {
          details.current.delete(runId);
          setExecutions(previous => previous.filter(run => run.id !== runId));
          selection.current = null; setSelectedExecutionId(null); publishSelectedExecution(null);
          return;
        }
        const previous = details.current.get(runId);
        const detail = previous && sameExecution(previous, next) ? previous : next;
        details.current.delete(runId);
        details.current.set(runId, detail);
        while (details.current.size > 3) details.current.delete(details.current.keys().next().value!);
        publishSelectedExecution(detail);
      } catch (err) {
        if (isCurrent() && request === detailRequest.current) setError(err instanceof Error ? err.message : "Failed to load execution detail");
      } finally {
        if (isCurrent() && request === detailRequest.current) {
          const queued = detailFlight.current?.queued;
          setDetailLoading(false); detailFlight.current = null;
          if (queued && selection.current === runId) void loadDetail(runId, true);
        }
      }
    })();
    detailFlight.current = { id: runId, promise, queued: false };
    return promise;
  }, [scope, scopeGraph, isCurrent, normalizedFilters, journalPath, scopeId, session?.access_token]);

  const setSelectedExecution = useCallback((run: ExecutionSummary | null) => {
    if (!isCurrent()) return Promise.resolve();
    if (run && !inHistoryScope(run, runKind, scopeId)) return Promise.resolve();
    if (run && selection.current === run.id && detailFlight.current?.id === run.id) return detailFlight.current.promise;
    journalDetailRequest.current?.abort();
    selection.current = run?.id ?? null;
    selectedArchiveSequence.current = run?.archive_sequence;
    setSelectedExecutionId(run?.id ?? null);
    detailRequest.current += 1;
    detailFlight.current = null;
    if (!run) { publishSelectedExecution(null); setDetailLoading(false); return Promise.resolve(); }
    publishSelectedExecution(journalPath && run.id !== scopeId ? null : details.current.get(run.id) ?? null);
    // Selection is an explicit refresh boundary, even for cached terminal runs.
    return loadDetail(run.id, true);
  }, [loadDetail, isCurrent, runKind, scopeId, journalPath]);

  const resetJournalSnapshot = useCallback(() => {
    firstFlight.current = pageFlight.current = null;
    for (const request of journalPageRequests.current) request.abort();
    cursor.current = firstRow.current = null;
    archiveSnapshot.current = undefined;
    liveDetailSnapshot.current = undefined;
    browsingLiveSnapshot.current = false;
    journalPageSource.current = undefined;
    updateJournalSearch();
    detailRequest.current++;
    detailFlight.current = null;
    journalDetailRequest.current?.abort();
    setLoading(false);
    setLoadingMore(false);
    setDetailLoading(false);
  }, [updateJournalSearch]);

  const resetHistoryRows = useCallback((unavailable = false) => {
    resetJournalSnapshot();
    void setSelectedExecution(null);
    details.current.clear();
    setExecutions([]);
    setHasMore(false);
    setLoading(false);
    setLoadingMore(false);
    if (unavailable && runKind === "live") setError("Live history is unavailable or has been cleared.");
  }, [resetJournalSnapshot, setSelectedExecution, runKind]);

  const fetchExecutions = useCallback(async function fetchPage(manual = false): Promise<void> {
    if (!isCurrent() || !canRead || !workflowId || !scope.owner) return;
    if (journalPath && manual) resetJournalSnapshot();
    if (firstFlight.current) return;
    if (journalPath && !manual && journalPageSource.current === "local") return;
    if (!manual && journalPath && (browsingLiveSnapshot.current || journalSearch.current || pageFlight.current)) return;
    if (manual) {
      pageFlight.current = null;
      for (const request of journalPageRequests.current) request.abort();
      setLoadingMore(false);
    }
    const flight = {}; firstFlight.current = flight;
    setLoading(true); setError(null);
    try {
      let rows: ExecutionSummary[];
      if (journalPath) {
        const page = await fetchJournalPage(undefined, undefined, manual ? undefined : archiveSnapshot.current);
        if (!isCurrent() || firstFlight.current !== flight) return;
        if (page.unavailable) { resetHistoryRows(true); return; }
        if (page.restart) {
          if (!manual) await fetchPage(true);
          else setError("Execution history changed. Refresh and retry.");
          return;
        }
        archiveSnapshot.current = page.snapshot;
        liveDetailSnapshot.current = page.detailSnapshot;
        journalPageSource.current = page.readSource ?? "remote";
        updateJournalSearch(page.next);
        if (page.next) { setHasMore(true); return; }
        rows = page.rows;
      } else {
        const { data, error: queryError } = await applyFiltersToQuery(workflowId, normalizedFilters, runKind, scopeId)
          .order(timeQueryColumn, { ascending }).order("id", { ascending }).limit(PAGE_SIZE);
        if (queryError) throw queryError;
        rows = (data ?? []) as unknown as ExecutionSummary[];
      }
      if (!isCurrent() || firstFlight.current !== flight) return;
      const boundary = rows[rows.length - 1];
      const hasGap = boundary && firstRow.current && compare(boundary, firstRow.current) < 0;
      firstRow.current = rows[0] ?? null;
      if (manual || !cursor.current || rows.length < PAGE_SIZE || hasGap) {
        pageFlight.current = null;
        setLoadingMore(false);
        setExecutions(mergeSummaries([], rows, compare));
        cursor.current = boundary ?? null;
        setHasMore(rows.length === PAGE_SIZE);
      } else {
        setExecutions(previous => {
          // A first-page load is authoritative for its covered time range.
          // Keep subsequent pages and retain the window nearest the pagination cursor.
          const retained = previous.filter(run => compare(run, boundary) > 0);
          return mergeSummaries(retained, rows, compare).slice(-MAX_CACHED_EXECUTIONS);
        });
      }
      const selectedId = selection.current;
      const selectedSummary = rows.find(row => row.id === selectedId);
      const selectedDetail = selectedId ? details.current.get(selectedId) : undefined;
      if (selectedId && (manual || (selectedDetail && ["pending", "queued", "running"].includes(selectedDetail.status)) || (selectedSummary && selectedDetail && selectedSummary.status !== selectedDetail.status))) {
        await loadDetail(selectedId, true);
      }
    } catch (err) {
      if (isCurrent() && firstFlight.current === flight) setError(err instanceof Error ? err.message : "Failed to fetch executions");
    } finally {
      if (isCurrent() && firstFlight.current === flight) { firstFlight.current = null; setLoading(false); }
    }
  }, [canRead, workflowId, scope.owner, normalizedFilters, runKind, scopeId, ascending, compare, timeQueryColumn, isCurrent, loadDetail, journalPath, fetchJournalPage, resetHistoryRows, resetJournalSnapshot, updateJournalSearch]);

  const refreshClearedHistory = useRef<(owner: string, workflowId: string, clearedLiveId?: string) => Promise<void>>();
  refreshClearedHistory.current = async (owner, clearedWorkflowId, clearedLiveId) => {
    if (!isCurrent() || scope.owner !== owner || workflowId !== clearedWorkflowId) return;

    // Invalidate requests and cached pages that may contain deleted runs.
    resetHistoryRows();
    // The caller refreshes the scope. A cleared journal no longer serves pages.
    if (live && clearedLiveId && clearedLiveId === scopeId) return;
    await fetchExecutions(true);
  };

  const clearHistory = useCallback(async (backtestRunId?: string): Promise<number> => {
    const token = session?.access_token;
    if (!canRead || !workflowId || !scope.owner || !token || !isCurrent()) throw new Error("Sign in to clear execution history");

    if (runKind && !scopeId) throw new Error("No execution history is available for this run");
    const id = runKind ? scopeId : backtestRunId;
    const key = runKind === "live" ? "liveExecutionId" : "backtestRunId";
    const query = id ? `?${key}=${encodeURIComponent(id)}&batch=1` : "";
    let deleted = 0;
    let clearedLiveId: string | undefined;
    try {
      for (;;) {
        const response = await apiClient.delete(`/workflows/${encodeURIComponent(workflowId)}/runs${query}`, token);
        const result = await response.json().catch(() => null);
        if (!response.ok || typeof result?.deleted !== "number") {
          throw new Error(result?.message || "Failed to clear execution history");
        }
        deleted += result.deleted;
        if (!result.hasMore) {
          if (runKind === "live" && scopeId) clearedLiveId = scopeId;
          return deleted;
        }
        // Leave room for history refreshes under the API rate limit.
        await new Promise<void>(resolve => setTimeout(resolve, 150));
      }
    } finally {
      // Earlier batches may have succeeded even if the request failed.
      await refreshClearedHistory.current?.(scope.owner, workflowId, clearedLiveId);
    }
  }, [canRead, workflowId, scope.owner, session?.access_token, isCurrent, runKind, scopeId]);

  const loadMore = useCallback(async () => {
    const pending = journalSearch.current;
    if (!isCurrent() || !canRead || !workflowId || !scope.owner || !hasMore || pageFlight.current || firstFlight.current
      || (!cursor.current && !pending)) return;
    if (journalPath && runKind === "live") browsingLiveSnapshot.current = true;
    const flight = {}; pageFlight.current = flight;
    const after = pending ? pending.after : cursor.current ?? undefined;
    setLoadingMore(true); setError(null);
    try {
      let rows: ExecutionSummary[];
      if (journalPath) {
        const page = await fetchJournalPage(after, pending, archiveSnapshot.current);
        if (!isCurrent() || pageFlight.current !== flight) return;
        if (page.unavailable) { resetHistoryRows(true); return; }
        if (page.restart) { await fetchExecutions(true); return; }
        archiveSnapshot.current = page.snapshot;
        liveDetailSnapshot.current = page.detailSnapshot;
        journalPageSource.current = page.readSource ?? "remote";
        updateJournalSearch(page.next);
        if (page.next) return;
        rows = page.rows;
      } else {
        if (!after) return;
        const afterTime = after[timeColumn];
        const operator = ascending ? "gt" : "lt";
        const { data, error: queryError } = await applyFiltersToQuery(workflowId, normalizedFilters, runKind, scopeId)
          .or(`${timeQueryColumn}.${operator}.${afterTime},and(${timeQueryColumn}.eq.${afterTime},id.${operator}.${after.id})`)
          .order(timeQueryColumn, { ascending }).order("id", { ascending }).limit(PAGE_SIZE);
        if (queryError) throw queryError;
        rows = (data ?? []) as unknown as ExecutionSummary[];
      }
      if (!isCurrent() || pageFlight.current !== flight) return;
      // Keep the cursor independent of retained rows so eviction cannot skip or repeat a page.
      if (!after) firstRow.current = rows[0] ?? null;
      cursor.current = rows[rows.length - 1] ?? after ?? null;
      setExecutions(previous => mergeSummaries(after ? previous : [], rows, compare).slice(-MAX_CACHED_EXECUTIONS));
      setHasMore(rows.length === PAGE_SIZE);
    } catch (err) {
      if (isCurrent() && pageFlight.current === flight) setError(err instanceof Error ? err.message : "Failed to load more executions");
    } finally {
      if (isCurrent() && pageFlight.current === flight) { pageFlight.current = null; setLoadingMore(false); }
    }
  }, [canRead, workflowId, scope.owner, hasMore, normalizedFilters, runKind, scopeId, ascending, compare, timeColumn, timeQueryColumn, isCurrent, journalPath, fetchJournalPage, fetchExecutions, resetHistoryRows, updateJournalSearch]);

  useEffect(() => {
    currentScope.current = scope;
    detailRequest.current += 1;
    firstFlight.current = pageFlight.current = null; detailFlight.current = null;
    const filtersChanged = previousDataScope.current !== dataScope;
    if (filtersChanged) {
      previousDataScope.current = dataScope;
      selection.current = null; setSelectedExecutionId(null); details.current.clear(); publishSelectedExecution(null);
    }
    if (filtersChanged || previousAscending.current !== ascending) {
      previousAscending.current = ascending;
      cursor.current = firstRow.current = null;
      archiveSnapshot.current = undefined;
      liveDetailSnapshot.current = undefined;
      browsingLiveSnapshot.current = false;
      journalPageSource.current = undefined;
      updateJournalSearch();
      setExecutions([]); setHasMore(false); setError(null);
    }
    setLoading(false); setLoadingMore(false); setDetailLoading(false);
    void fetchExecutions();
    if (enabled && selection.current) void loadDetail(selection.current, true);
    return () => {
      journalDetailRequest.current?.abort();
      for (const request of journalPageRequests.current) request.abort();
      if (currentScope.current === scope) currentScope.current = null;
    };
  }, [scope, dataScope, ascending, fetchExecutions, enabled, loadDetail, updateJournalSearch]);

  const liveCutoff = useRef<string>();
  useEffect(() => {
    const previous = liveCutoff.current;
    const changed = live?.published !== undefined && previous !== undefined && previous !== live.published;
    // Keep a paged snapshot until explicit refresh. Let an in-flight first page or detail finish.
    const refresh = changed && canRead && !browsingLiveSnapshot.current;
    if (refresh && (firstFlight.current || detailFlight.current || journalSearch.current)) return;
    liveCutoff.current = live?.published;
    if (refresh) void fetchExecutions(true);
  }, [live?.published, canRead, loading, detailLoading, continuingSearch, fetchExecutions]);

  const archivedEvents = runScope?.journal?.archivedEvents ?? 0;
  const readSource = runScope?.journal?.readSource;
  const cloudComplete = runScope?.journal?.captureState === "complete" && archivedEvents === runScope?.journal?.expectedEvents;
  const previousArchive = useRef<{ path: string; events: number; source?: "remote" | "local"; refreshQueued: boolean }>();
  useEffect(() => {
    if (!journalPath || !canRead) {
      previousArchive.current = undefined;
      return;
    }
    const previous = previousArchive.current;
    const sameRun = previous?.path === journalPath;
    const sourceChanged = sameRun && previous?.source !== readSource &&
      ((readSource === "local" && journalPageSource.current !== "local") ||
        (cloudComplete && journalPageSource.current === "local"));
    const refreshQueued = sameRun && journalPageSource.current !== "local" &&
      (previous?.refreshQueued === true || archivedEvents > (previous?.events ?? archivedEvents));
    const next = { path: journalPath, events: archivedEvents, source: readSource, refreshQueued };
    previousArchive.current = next;
    if (sourceChanged) {
      next.refreshQueued = false;
      void fetchExecutions(true);
      return;
    }
    if (refreshQueued && !journalSearch.current && !firstFlight.current && !pageFlight.current) {
      next.refreshQueued = false;
      // New ranges can sort into already loaded pages. Start a fresh snapshot.
      void fetchExecutions(true);
    }
  }, [journalPath, canRead, archivedEvents, readSource, cloudComplete, continuingSearch, loading, loadingMore, fetchExecutions]);

  useEffect(() => {
    if (live?.generation || !canRead || !workflowId || !scope.owner) return;
    let disposed = false;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let summaryTimer: ReturnType<typeof setTimeout> | null = null;
    const refreshAfterBatch = () => {
      summaryTimer = null;
      if (disposed || !isCurrent()) return;
      if (firstFlight.current) summaryTimer = setTimeout(refreshAfterBatch, 300);
      else void fetchExecutions();
    };
    // Supabase can return the previous channel until its unsubscribe is acknowledged.
    const channel = supabase.channel(`workflow-runs-${channelId}-${++subscriptionVersion.current}`).on("postgres_changes", {
      event: "*", schema: "public", table: "workflow_runs",
      filter: runKind === "live" && scopeId ? `execution_id=eq.${scopeId}` : `workflow_id=eq.${workflowId}`,
    }, payload => {
      if (disposed || !isCurrent()) return;
      const id = String((payload.eventType === "DELETE" ? payload.old : payload.new)?.id ?? "");
      if (payload.eventType === "DELETE") {
        const selected = selection.current ? details.current.get(selection.current) : undefined;
        for (const [runId, run] of details.current) {
          if (runId === id || run.parent_run_id === id) details.current.delete(runId);
        }
        setExecutions(previous => previous.filter(run => run.id !== id && run.parent_run_id !== id));
        if (selection.current === id || selected?.parent_run_id === id) void setSelectedExecution(null);
        return;
      }
      // Retain only summary fields from full realtime payloads.
      const bar = barMetadata(payload.new.scope_snapshot);
      const summary = toSummary({ ...payload.new as ExecutionRun, ...bar });
      if (summary.workflow_id !== workflowId || !inHistoryScope(summary, runKind, scopeId)) return;
      if (bar.parent_run_id) {
        if (runKind === "backtest" && !summaryTimer) summaryTimer = setTimeout(refreshAfterBatch, 300);
        return;
      }
      if (payload.eventType === "UPDATE" && payload.new.scope_snapshot?.barHistory === true
        && summary.completed_at && !summaryTimer) {
        summaryTimer = setTimeout(refreshAfterBatch, 300);
      }
      if (matchesExecutionFilters(summary, normalizedFilters)) {
        // Leave rows beyond the loaded window to pagination, especially new runs in oldest-first order.
        if (!hasMoreRef.current || !cursor.current || compare(summary, cursor.current) <= 0) {
          setExecutions(previous => mergeSummaries(previous, [summary], compare).slice(-MAX_CACHED_EXECUTIONS));
        }
      } else {
        setExecutions(previous => previous.filter(run => run.id !== id));
        if (selection.current === id) void setSelectedExecution(null);
      }
      if (selection.current !== id) details.current.delete(id);
      if (selection.current === id && !refreshTimer) refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (!disposed && isCurrent() && selection.current) void loadDetail(selection.current, true);
      }, 100);
    }).subscribe(status => {
      // Pick up events committed while the subscription was changing or reconnecting.
      if (!disposed && status === "SUBSCRIBED" && !summaryTimer) summaryTimer = setTimeout(refreshAfterBatch, 300);
    });
    return () => {
      disposed = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      if (summaryTimer) clearTimeout(summaryTimer);
      void supabase.removeChannel(channel);
    };
  }, [canRead, workflowId, scope.owner, isCurrent, runKind, scopeId, normalizedFilters, compare, loadDetail, setSelectedExecution, fetchExecutions, channelId, live?.generation]);

  useEffect(() => {
    if (!enabled || !autoRefresh || !workflowId) return;
    const interval = window.setInterval(() => { if (!document.hidden) void fetchExecutions(); }, 5000);
    return () => window.clearInterval(interval);
  }, [enabled, autoRefresh, workflowId, fetchExecutions]);

  const getDuration = useCallback((execution: ExecutionSummary): string => formatExecutionElapsed(execution), []);

  const getNodeExecutions = useCallback(
    (execution: ExecutionRun): NodeExecutionLog[] => {
      const payload = execution.result;
      if (!payload) {
        return [];
      }

      const executionOrder = Array.isArray(payload.executionOrder)
        ? payload.executionOrder.filter(
            (nodeId): nodeId is string =>
              typeof nodeId === "string" && nodeId.length > 0,
          )
        : [];

      const nodeResults = isRecord(payload.nodeResults)
        ? (payload.nodeResults as Record<string, ExecutionNodeResult>)
        : {};

      if (Object.keys(nodeResults).length === 0) {
        return [];
      }

      const orderedNodeIds = [...new Set([
        ...executionOrder,
        ...Object.keys(nodeResults),
      ])];

      const timing = isRecord(payload.timing)
        ? (payload.timing as Record<
            string,
            { avgMs: number; totalMs: number; count: number }
          >)
        : {};

      const nodeExecutions: NodeExecutionLog[] = [];

      for (const nodeId of orderedNodeIds) {
        if (!Object.prototype.hasOwnProperty.call(nodeResults, nodeId)) continue;
        const rawOutput = nodeResults[nodeId];
        const output = normalizePersistedNodeResult(rawOutput);

        nodeExecutions.push({
          nodeId,
          nodeName: nodeId,
          startedAt: execution.started_at,
          completedAt: execution.completed_at ?? execution.started_at,
          durationMs:
            isMeasuredDuration(timing[nodeId]?.totalMs)
              ? timing[nodeId].totalMs
              : undefined,
          status: output.status === "error" ? "failed" : output.status === "skipped" ? "skipped" : "success",
          input: null,
          output,
          itemCount: getItemCount(output.data),
          error: output.error,
        });
      }

      return nodeExecutions;
    },
    [],
  );

  return {
    executions: canRead ? executions.filter(run => run.workflow_id === workflowId && inHistoryScope(run, runKind, scopeId)) : [],
    loading,
    loadingMore,
    hasMore,
    continuingSearch,
    loadMore,
    selectedExecution: canRead && selectedExecution?.workflow_id === workflowId &&
      inHistoryScope(selectedExecution, runKind, scopeId) ? selectedExecution : null,
    selectedExecutionId: canRead ? selectedExecutionId : null,
    setSelectedExecution,
    autoRefresh,
    setAutoRefresh,
    detailLoading,
    refresh: () => fetchExecutions(true),
    clearHistory,
    getDuration,
    getNodeExecutions,
    error,
  };
}
