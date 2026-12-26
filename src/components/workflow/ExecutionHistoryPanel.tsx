import { fromZonedTime } from "date-fns-tz";
import type { ExecutionHistoryScope } from "@/hooks/useExecutionHistoryScope";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { useId, useRef, useState } from "react";
import { format } from "date-fns";
import { formatInTimeZone } from "date-fns-tz";
import {
  RefreshCw,
  Loader2,
  CalendarRange,
  Filter,
  AlertCircle,
  Trash2,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { ExecutionHistorySort, ExecutionRun, ExecutionStatus, ExecutionSummary } from "@/hooks/useExecutionHistory";
import { toast } from "@/hooks/use-toast";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { useVirtualizer } from "@tanstack/react-virtual";

interface BarHistoryFilters {
  symbol: string;
  from: string;
  to: string;
  fromTime: string;
  toTime: string;
  hideWarmupBars: boolean;
}

export interface ExecutionHistoryFilterValues {
  status: ExecutionStatus;
  sort: ExecutionHistorySort;
  dateFrom: Date | null;
  dateTo: Date | null;
  bars: BarHistoryFilters;
}

export const EMPTY_EXECUTION_HISTORY_FILTERS: ExecutionHistoryFilterValues = {
  status: "all",
  sort: "newest",
  dateFrom: null,
  dateTo: null,
  bars: { symbol: "", from: "", to: "", fromTime: "", toTime: "", hideWarmupBars: false },
};

export function toExecutionFilters(filters: ExecutionHistoryFilterValues, timezone: string) {
  const toUtc = (day: string, time: string) => {
    if (!day) return undefined;
    const date = fromZonedTime(`${day}T${time}`, timezone);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  };
  const { status, sort, dateFrom, dateTo, bars } = filters;
  return {
    status, sort, dateFrom, dateTo, barSymbol: bars.symbol.trim().toUpperCase(),
    barFrom: toUtc(bars.from, bars.fromTime || "00:00:00"),
    barTo: toUtc(bars.to, bars.toTime || "23:59:59.999"),
    hideWarmupBars: bars.hideWarmupBars,
  };
}

const hasFilters = ({ status, sort, dateFrom, dateTo, bars }: ExecutionHistoryFilterValues) =>
  status !== "all" || sort !== "newest" || Boolean(dateFrom || dateTo || bars.symbol.trim() || bars.from || bars.to || bars.hideWarmupBars);

interface ExecutionHistoryPanelProps {
  workflowId: string | null;
  runScope?: ExecutionHistoryScope | null;
  selectedExecution: ExecutionRun | null;
  selectedExecutionId?: string | null;
  onSelectExecution: (execution: ExecutionSummary) => void;
  autoRefresh: boolean;
  onAutoRefreshChange: (value: boolean) => void;
  onRefresh: () => void;
  onClearHistory: (backtestRunId?: string) => Promise<number>;
  executions: ExecutionSummary[];
  loading: boolean;
  getDuration: (execution: ExecutionSummary) => string;
  hasMore: boolean;
  continuingSearch: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  filters: ExecutionHistoryFilterValues;
  onApplyFilters: (filters: ExecutionHistoryFilterValues) => void;
  timezone: string;
  error?: string | null;
  onRetry?: () => void;
}

export function ExecutionHistoryPanel({
  workflowId,
  runScope,
  selectedExecution,
  selectedExecutionId,
  onSelectExecution,
  autoRefresh,
  onAutoRefreshChange,
  onRefresh,
  onClearHistory,
  executions,
  loading,
  getDuration,
  hasMore,
  continuingSearch,
  loadingMore,
  onLoadMore,
  filters,
  onApplyFilters,
  timezone,
  error,
  onRetry,
}: ExecutionHistoryPanelProps) {
  const filtersFormId = useId();
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  const [draft, setDraft] = useState(filters);
  const [isFromOpen, setIsFromOpen] = useState(false);
  const [isToOpen, setIsToOpen] = useState(false);
  const [clearTarget, setClearTarget] = useState<{ workflowId: string; backtestRunId?: string; scopeKey: string } | null>(null);
  const [clearingHistory, setClearingHistory] = useState<"backtest" | "workflow" | null>(null);
  const listParentRef = useRef<HTMLDivElement | null>(null);

  const filtersActive = hasFilters(filters);
  const scopeKey = JSON.stringify([runScope?.kind, runScope?.id, runScope?.reportId]);
  const scopeActive = runScope && ["pending", "queued", "running", "cancelling"].includes(runScope.status);
  const journal = runScope?.journal;
  const journalLabel = journal && {
    capturing: "Capturing history",
    uploading: "Uploading history",
    available: "History available",
    incomplete: "History is incomplete",
    failed: "History capture failed",
    retrying: "History upload will retry",
    quota_blocked: "History upload is waiting for archive quota",
    missing: "Local history is unavailable",
    clearing: "Clearing history",
    cleared: "History cleared",
    expired: "History expired",
  }[journal.state];
  const { dateFrom, dateTo, bars } = draft;

  const clearHistory = async (backtestRunId?: string) => {
    if (!clearTarget || clearTarget.workflowId !== workflowId || clearTarget.scopeKey !== scopeKey || clearingHistory || scopeActive) return;
    setClearingHistory(backtestRunId ? "backtest" : "workflow");
    try {
      const deleted = await onClearHistory(backtestRunId);
      setClearTarget(null);
      toast({ description: journal && backtestRunId ? "History cleared." : deleted ? `Cleared ${deleted} execution history ${deleted === 1 ? "entry" : "entries"}.` : "No completed execution history to clear." });
    } catch (error) {
      toast({ title: "Could not clear execution history", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    } finally {
      setClearingHistory(null);
    }
  };

  const applyFilters = (values: ExecutionHistoryFilterValues) => {
    if (values.sort !== filters.sort && listParentRef.current) listParentRef.current.scrollTop = 0;
    onApplyFilters(values);
    setIsFiltersOpen(false);
  };

  const shouldVirtualize = executions.length > 50;
  const rowVirtualizer = useVirtualizer({
    count: executions.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => 72,
    overscan: 6,
  });

  const formatDateLabel = (date: Date | null) => {
    if (!date) return "Select date";
    return format(date, "MMM d, yyyy");
  };

  const getStatusAccent = (status: string) => {
    switch (status) {
      case "success":
        return "border-l-success";
      case "failed":
        return "border-l-destructive";
      case "running":
        return "border-l-warning";
      case "cancelled":
        return "border-l-muted-foreground";
      case "queued":
      case "pending":
        return "border-l-muted";
      default:
        return "border-l-muted";
    }
  };

  const getStatusLabel = (status: string) => {
    switch (status) {
      case "success":
        return "Succeeded";
      case "completed":
        return "Completed";
      case "failed":
        return "Failed";
      case "running":
        return "Running";
      case "pending":
        return "Pending";
      case "queued":
        return "Queued";
      case "cancelled":
        return "Cancelled";
      default:
        return status;
    }
  };

  const renderExecutionRow = (execution: ExecutionSummary) => {
    const isSelected = (selectedExecutionId ?? selectedExecution?.id) === execution.id;
    const title = execution.bar_time
      ? `${execution.bar_symbol} · ${formatInTimeZone(execution.bar_time, timezone, "MMM d, yyyy HH:mm:ss zzz")}`
      : format(new Date(execution.started_at), "MMM d, HH:mm:ss");
    return (
      <button
        key={execution.id}
        onClick={() => onSelectExecution(execution)}
        className={cn(
          "w-full text-left p-3 mb-1 transition-colors border-l-4",
          getStatusAccent(execution.status),
          isSelected ? "bg-primary/15 ring-1 ring-inset ring-primary/60" : "hover:bg-muted/50",
        )}
        aria-current={isSelected ? "true" : undefined}
        aria-label={execution.bar_time ? `Backtest bar ${title}` : `Execution from ${title}`}
      >
        <div className="text-sm font-medium">
          {title}
        </div>
        <div
          className="text-xs text-muted-foreground mt-1"
          title="Elapsed workflow time, excluding subsequent backtest history persistence. Older runs use millisecond wall-clock timestamps; selected runs show recorded node time separately."
        >
          {getStatusLabel(execution.status)} · Elapsed: {getDuration(execution)}
        </div>
      </button>
    );
  };

  return (
    <div className="w-72 border-r border-border bg-card flex flex-col h-full">
      {/* Header */}
      <div className="p-4 border-b border-border space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold">Executions</div>
            <div className="text-xs text-muted-foreground">
              {runScope ? `${runScope.kind === "live" ? "Live" : "Backtest"} · ${getStatusLabel(runScope.status)}` : "No active executions"}
            </div>
            {runScope?.liveJournal && (
              <p className="mt-1 text-xs text-muted-foreground" role="status">
                {runScope.liveJournal.published} published · {runScope.liveJournal.pending === null
                  ? "Pending count unavailable" : `${runScope.liveJournal.pending} pending`}
              </p>
            )}
            {journal?.readSource === "local" && journal.readableEvents !== undefined && (
              <p className="mt-1 text-xs text-muted-foreground" role="status">
                {journal.readableEvents.toLocaleString()} events available from the local journal
              </p>
            )}
            {journal && (
              <p className={cn("mt-1 text-xs", ["incomplete", "failed", "retrying", "quota_blocked", "missing"].includes(journal.state) || journal.captureState === "incomplete" ? "text-destructive" : "text-muted-foreground")} role="status">
                {journalLabel}
                {["uploading", "retrying", "quota_blocked"].includes(journal.state) && journal.captureState === "incomplete" && " · Partial capture"}
                {journal.expectedEvents !== null && ` · ${journal.archivedEvents.toLocaleString()} of ${journal.expectedEvents.toLocaleString()} events${journal.readSource === "local" ? " archived remotely" : ""}`}
              </p>
            )}
            {journal?.expiresAt && (
              <p className="text-xs text-muted-foreground">
                Expires {formatInTimeZone(journal.expiresAt, timezone, "MMM d, yyyy HH:mm zzz")}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon"
              className="h-8 w-8"
              onClick={onRefresh}
              disabled={!workflowId || loading}
            >
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} />
            </Button>
            <AlertDialog
              open={clearTarget !== null && clearTarget.workflowId === workflowId && clearTarget.scopeKey === scopeKey}
              onOpenChange={(open) => {
                if (clearingHistory) return;
                if (!open || !workflowId) {
                  setClearTarget(null);
                  return;
                }
                const selectedRun = executions.find(({ id }) => id === selectedExecutionId) ??
                  (selectedExecution?.id === selectedExecutionId ? selectedExecution : null);
                const backtestRunId = selectedRun?.parent_run_id ??
                  (selectedRun?.execution_mode === "backtest" || selectedRun?.bar_history === true ? selectedRun.id : undefined);
                setClearTarget({ workflowId, backtestRunId, scopeKey });
              }}
            >
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="Clear execution history" title="Clear execution history" disabled={!workflowId || loading || !!error || !!clearingHistory || Boolean(scopeActive || runScope?.historyCleared || (runScope && !runScope.id))}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Clear execution history?</AlertDialogTitle>
                  <AlertDialogDescription>
                    {runScope
                      ? "Permanently delete the captured logs for this run and keep its saved workflow."
                      : clearTarget?.backtestRunId
                      ? "Permanently delete completed execution logs for the selected backtest or for the entire workflow."
                      : "Permanently delete all completed execution logs for this workflow, including historical bars."}
                    {" Active runs will be kept."}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter className="sm:flex-wrap sm:gap-2 sm:space-x-0">
                  <AlertDialogCancel disabled={!!clearingHistory}>Cancel</AlertDialogCancel>
                  {!runScope && clearTarget?.backtestRunId && (
                    <Button variant="destructive" disabled={!!clearingHistory} onClick={() => void clearHistory(clearTarget.backtestRunId)}>
                      {clearingHistory === "backtest" && <Loader2 className="h-4 w-4 animate-spin" />}
                      Clear selected backtest
                    </Button>
                  )}
                  <Button variant="destructive" disabled={!!clearingHistory} onClick={() => void clearHistory()}>
                    {clearingHistory === "workflow" && <Loader2 className="h-4 w-4 animate-spin" />}
                    {runScope ? "Clear run history" : "Clear workflow history"}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <Popover open={isFiltersOpen} onOpenChange={(open) => {
              if (open) {
                setDraft(filters);
                setIsFromOpen(false);
                setIsToOpen(false);
              }
              setIsFiltersOpen(open);
            }}>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="relative h-8 w-8"
                  disabled={!workflowId}
                >
                  <Filter className="h-4 w-4" />
                  {filtersActive && (
                    <span className="absolute top-1.5 right-1.5 h-2 w-2 bg-primary rounded-full" />
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent
                className="flex max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[var(--radix-popover-content-available-width)] flex-col"
                align="end"
                sideOffset={8}
                collisionPadding={8}
              >
                <form
                  id={filtersFormId}
                  className="min-h-0 space-y-4 overflow-y-auto p-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    applyFilters(draft);
                  }}
                >
                  <div className="space-y-1">
                    <div className="text-sm font-medium">Status</div>
                    <Select
                      value={draft.status}
                      onValueChange={(status) => setDraft({ ...draft, status: status as ExecutionStatus })}
                      disabled={!workflowId}
                    >
                      <SelectTrigger className="h-9 text-xs">
                        <SelectValue placeholder="Any status" />
                      </SelectTrigger>
                      <SelectContent className="text-sm">
                        <SelectItem value="all">Any status</SelectItem>
                        <SelectItem value="success">Succeeded</SelectItem>
                        <SelectItem value="failed">Failed</SelectItem>
                        <SelectItem value="running">Running</SelectItem>
                        <SelectItem value="pending">Pending</SelectItem>
                        <SelectItem value="cancelled">Cancelled</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <label className="text-sm font-medium" htmlFor={`${filtersFormId}-sort`}>Sort order</label>
                    <Select
                      value={draft.sort}
                      onValueChange={(sort) => setDraft({ ...draft, sort: sort as ExecutionHistorySort })}
                    >
                      <SelectTrigger id={`${filtersFormId}-sort`} className="h-9 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="text-sm">
                        <SelectItem value="newest">Newest first</SelectItem>
                        <SelectItem value="oldest">Oldest first</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-2">
                    <div className="text-sm font-medium">Execution start</div>
                    <div className="flex flex-col gap-2">
                      <Popover open={isFromOpen} onOpenChange={setIsFromOpen}>
                        <PopoverTrigger asChild>
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-w-0 justify-start"
                            disabled={!workflowId}
                          >
                            <CalendarRange className="h-4 w-4 mr-2 text-muted-foreground" />
                            <span className="truncate">
                              Earliest: {formatDateLabel(dateFrom)}
                            </span>
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="p-0" align="start">
                          <Calendar
                            mode="single"
                            selected={dateFrom ?? undefined}
                            onSelect={(date) => {
                              setDraft({ ...draft, dateFrom: date ?? null });
                              setIsFromOpen(false);
                            }}
                            initialFocus
                          />
                        </PopoverContent>
                      </Popover>

                      <Popover open={isToOpen} onOpenChange={setIsToOpen}>
                        <PopoverTrigger asChild>
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-w-0 justify-start"
                            disabled={!workflowId}
                          >
                            <CalendarRange className="h-4 w-4 mr-2 text-muted-foreground" />
                            <span className="truncate">
                              Latest: {formatDateLabel(dateTo)}
                            </span>
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="p-0" align="start">
                          <Calendar
                            mode="single"
                            selected={dateTo ?? undefined}
                            onSelect={(date) => {
                              setDraft({ ...draft, dateTo: date ?? null });
                              setIsToOpen(false);
                            }}
                            initialFocus
                          />
                        </PopoverContent>
                      </Popover>
                    </div>
                  </div>

                  <fieldset className="min-w-0 space-y-2">
                    <legend className="text-sm font-medium">Historical bars ({timezone})</legend>
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id={`${filtersFormId}-hide-warmup-bars`}
                        checked={bars.hideWarmupBars}
                        onCheckedChange={(checked) => setDraft({ ...draft, bars: { ...bars, hideWarmupBars: checked === true } })}
                      />
                      <label className="cursor-pointer text-xs" htmlFor={`${filtersFormId}-hide-warmup-bars`}>
                        Hide warm-up bars
                      </label>
                    </div>
                    <label className="block text-xs">
                      Symbol
                      <Input
                        value={bars.symbol}
                        onChange={(event) => setDraft({ ...draft, bars: { ...bars, symbol: event.target.value } })}
                        placeholder="e.g. AAPL"
                      />
                    </label>
                    {(["from", "to"] as const).map((bound) => {
                      const label = bound === "from" ? "From" : "To";
                      const timeKey = bound === "from" ? "fromTime" : "toTime";
                      return (
                        <div key={bound} className="flex flex-wrap gap-2">
                          <label className="min-w-0 grow basis-32 text-xs">
                            {label} date
                            <Input
                              type="date"
                              className="px-2"
                              value={bars[bound]}
                              onChange={(event) => {
                                const date = event.target.value;
                                setDraft({ ...draft, bars: { ...bars, [bound]: date, [timeKey]: date ? bars[timeKey] : "" } });
                              }}
                            />
                          </label>
                          <label className="min-w-0 grow basis-32 text-xs">
                            {label} time (optional)
                            <Input
                              type="time"
                              className="px-2"
                              step={1}
                              value={bars[timeKey]}
                              disabled={!bars[bound]}
                              onChange={(event) => setDraft({ ...draft, bars: { ...bars, [timeKey]: event.target.value } })}
                            />
                          </label>
                        </div>
                      );
                    })}
                  </fieldset>
                </form>
                <div className="flex shrink-0 justify-end gap-2 pt-4">
                  {(filtersActive || hasFilters(draft)) && (
                    <Button variant="outline" size="sm" onClick={() => applyFilters(EMPTY_EXECUTION_HISTORY_FILTERS)}>
                      Reset filters
                    </Button>
                  )}
                  <Button size="sm" type="submit" form={filtersFormId}>
                    Apply filters
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Checkbox
            id="auto-refresh"
            checked={autoRefresh}
            onCheckedChange={(checked) => onAutoRefreshChange(!!checked)}
          />
          <label
            htmlFor="auto-refresh"
            className="text-sm text-muted-foreground cursor-pointer"
          >
            Auto refresh
          </label>
        </div>
      </div>

      {/* Execution List */}
      <div
        ref={listParentRef}
        className="flex-1 overflow-y-auto"
        tabIndex={0}
        aria-label="Execution history list"
        aria-busy={loading}
      >
        <div className="p-2 space-y-2">
          {loading && executions.length === 0 ? (
            <div className="space-y-2" aria-live="polite">
              {Array.from({ length: 3 }).map((_, index) => (
                <div key={index} className="space-y-1">
                  <Skeleton className="h-4 w-32" />
                  <Skeleton className="h-3 w-24" />
                </div>
              ))}
            </div>
          ) : error ? (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle>Failed to load executions</AlertTitle>
              <AlertDescription className="flex items-center gap-2">
                <span className="text-xs">{error}</span>
                {onRetry && (
                  <Button size="sm" variant="outline" onClick={onRetry}>
                    Retry
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          ) : executions.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground text-sm">
              {continuingSearch ? "More archives remain to search" : journal ? "No archived executions to show" : "No executions yet"}
            </div>
          ) : (
            <>
              {shouldVirtualize ? (
                <div
                  className="relative"
                  style={{ height: rowVirtualizer.getTotalSize() }}
                >
                  {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                    const execution = executions[virtualRow.index];
                    return (
                      <div
                        key={execution.id}
                        className="absolute top-0 left-0 w-full"
                        style={{
                          transform: `translateY(${virtualRow.start}px)`,
                        }}
                      >
                        {renderExecutionRow(execution)}
                      </div>
                    );
                  })}
                </div>
              ) : (
                executions.map((execution) => renderExecutionRow(execution))
              )}
            </>
          )}
          {hasMore && !error && (
            <Button
              variant="outline"
              size="sm"
              className="w-full mt-2"
              onClick={onLoadMore}
              disabled={loading || loadingMore}
              aria-label={continuingSearch ? "Continue searching archived executions" : "Load more executions"}
            >
              {loadingMore ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Loading...
                </>
              ) : continuingSearch ? "Continue search" : "Load more"}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
