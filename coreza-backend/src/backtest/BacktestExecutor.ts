import type { BacktestHistoryCapture } from "./session/history/HistorySink";
import { createHash, randomUUID } from "crypto";
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { aggregateDailyEquity } from "../reporting/equityOhlc";
import {
  resolveSimulatorCosts,
  type BacktestConfigurationSnapshot,
} from "../reporting/backtestConfiguration";
import {
  dailyCloseReturn,
  resolveBacktestStatistics,
} from "../reporting/backtestStatistics";
import type { ReportingHeaderRow } from "../reporting/database";
import { finiteMetrics, reportingTradeId } from "../reporting/persistence";
import { resultSuccess } from "../contracts/nodeResult";
import { getBrokerConfig } from "../brokers";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import {
  INodeExecutor,
  NodeInput,
  NodeResult,
  WorkflowEdge,
  WorkflowNode,
} from "../nodes/types";
import { SimBroker, SimBrokerConfig, Bar, Position } from "./simBroker";
import { OrderEvent, normalizeOrderType } from "../types/order";
import { supabase } from "../config/supabase";
import {
  createSuccessOutput,
  createErrorOutput,
  resultFailure,
} from "../utils/nodeResultHelpers";
import { discoverWarmupNodes } from "../nodes/executors/InitializeIndicatorsExecutor";
import {
  IndicatorStateManager,
  requiredWarmupBars,
} from "../engine/indicatorStateManager";
import { parseBar, parsePrices, toPercent } from "../utils/barParser";
import {
  getBacktestPortfolioSnapshot,
  formatPositionWithPnlPercent,
} from "../utils/portfolioHelpers";

import { BacktestSessionManager } from "./session";
import {
  isReplayCandle,
  toMarketBarEnvelope,
} from "./simBroker/marketEnvelope";
import { clampWindowSize } from "../engine/rollingWindowHelpers";
import {
  HistoricalDataService,
  createHistoricalFetchMetrics,
  historicalBarTimestamp,
} from "../marketData/HistoricalDataService";
import type { HistoricalBar } from "../marketData/HistoricalDataService";
import { AlpacaHistoricalRange, AlpacaHistoricalRun, historicalBudgetError, usesLocalAlpacaHistory } from "../marketData/AlpacaHistoricalFetch";
import { parseBacktestWarmupDays } from "../utils/warmupPeriod";
import { parseTimeframe } from "../utils/timeframe";
import { alignMultiSymbolBars } from "./warmup/WarmupReplay";
import { resolveConsolidatorWarmup } from "./warmup/ConsolidatorWarmup";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function backtestDate(value: string, timezone: string): Date {
  return /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(
    value,
  )
    ? fromZonedTime(value, timezone)
    : new Date(value);
}

function shiftCalendarDays(date: Date, days: number, timezone: string): Date {
  const local = new Date(
    formatInTimeZone(date, timezone, "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"),
  );
  local.setUTCDate(local.getUTCDate() + days);
  return Number.isFinite(local.getTime())
    ? fromZonedTime(local.toISOString().slice(0, -1), timezone)
    : local;
}

interface BacktestInitContext {
  userId?: string;
  workflowId?: string;
  runId?: string;
  workflowSessionId?: string;
  nodes?: WorkflowNode[];
  edges?: WorkflowEdge[];
  resolveNodeParameters?: (node: WorkflowNode, input: NodeInput) => NodeInput;
  abortSignal?: AbortSignal;
  persistence?: "memory" | "database";
  leaseToken?: string;
  history?: BacktestHistoryCapture;
}

function extractStrategySubgraph(
  backtestNodeId: string,
  allNodes: WorkflowNode[],
  allEdges: WorkflowEdge[],
): {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  entryEdges: WorkflowEdge[];
  entryNodeIds: string[];
} {
  // Identify entry nodes: nodes directly downstream of BacktestInit
  const entryEdges = allEdges.filter((edge) => edge.source === backtestNodeId);
  const entryNodeIds = entryEdges.map((edge) => edge.target);

  const visited = new Set<string>();
  const queue = [...entryNodeIds];
  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];

  while (queue.length > 0) {
    const nodeId = queue.shift();
    if (!nodeId || visited.has(nodeId)) continue;

    visited.add(nodeId);
    const node = allNodes.find((n) => n.id === nodeId);
    if (node) nodes.push(node);

    // Only include edges BETWEEN strategy nodes (not from BacktestInit)
    const outgoing = allEdges.filter((edge) => edge.source === nodeId);
    edges.push(...outgoing);
    for (const edge of outgoing) {
      if (!visited.has(edge.target)) queue.push(edge.target);
    }
  }

  // Deduplicate entry node IDs
  const uniqueEntryNodeIds = [...new Set(entryNodeIds)].filter((id) =>
    visited.has(id),
  );

  return { nodes, edges, entryEdges, entryNodeIds: uniqueEntryNodeIds };
}

// Key prefix for caching SimBroker instances by backtest id
const SIM_BROKER_KEY_PREFIX = "simBroker:";

export class BacktestExecutor implements INodeExecutor {
  readonly category = "Backtest";
  readonly syncCapable = true;
  private static simBrokerCache = new Map<string, SimBroker>();
  private static finalizations = new WeakMap<SimBroker, Promise<void>>();
  private cachedRunId: string | null = null;

  /**
   * Expose the SimBroker cache so PortfolioExecutor can access it
   * for backtest-mode portfolio queries.
   */
  static getSimBrokerCache(): Map<string, SimBroker> {
    return BacktestExecutor.simBrokerCache;
  }

  static getSimBrokerForBacktest(backtestId: string): SimBroker | undefined {
    return BacktestExecutor.simBrokerCache.get(
      `${SIM_BROKER_KEY_PREFIX}${backtestId}`,
    );
  }

  private assertEditorOwner(backtestId: string, userId?: string): void {
    if (!backtestId.startsWith("editor-")) return;
    const broker = BacktestExecutor.getSimBrokerForBacktest(backtestId);
    if (!userId || broker?.editorOwnerId !== userId) {
      throw new Error("Editor backtest session not found or expired");
    }
    BacktestSessionManager.getInstance().getSession(backtestId);
  }

  public static cleanupBacktestResources(backtestId: string): void {
    const key = `${SIM_BROKER_KEY_PREFIX}${backtestId}`;
    BacktestExecutor.simBrokerCache.delete(key);
  }

  public static resetBacktestState(backtestId: string): void {
    const key = `${SIM_BROKER_KEY_PREFIX}${backtestId}`;
    const existing = BacktestExecutor.simBrokerCache.get(key);
    if (!existing) {
      return;
    }

    const config = existing.getConfig();
    const freshSimBroker = new SimBroker(backtestId, config);
    freshSimBroker.editorOwnerId = existing.editorOwnerId;
    BacktestExecutor.simBrokerCache.set(key, freshSimBroker);
  }

  execute(
    node: WorkflowNode,
    input: NodeInput,
    context?: any,
  ): NodeResult | Promise<NodeResult> {
    this.clearResultCachesForRun(context?.runId);

    // const startTime = Date.now();
    const nodeName = node.name;

    switch (nodeName) {
      case "BacktestInit":
        return this.executeBacktestInit(node, input, context);
      case "BacktestTrade":
        return this.executeBacktestTrade(node, input, context);
      case "BacktestResults":
        return this.executeBacktestResults(node, input, context);
      case "BacktestPortfolio":
        // Backward compat: delegate to the same internal method
        return this.executeBacktestPortfolio(node, input, context);
      case "Portfolio":
        // Unified Portfolio node in backtest mode also routes here
        return this.executeBacktestPortfolio(node, input, context);
      case "OnBar":
        return this.executeOnBar(node, input, context);
      default:
        return createErrorOutput(`Unknown backtest node type: ${nodeName}`);
    }
  }

  private clearResultCachesForRun(runId?: string): void {
    if (runId && runId !== this.cachedRunId) {
      this._onBarResults.clear();
      this._tradeResults.clear();
      this.cachedRunId = runId;
    }
  }

  /**
   * Get or create SimBroker instance from executor cache.
   * We keep one broker per backtest ID so state (cash/positions/orders)
   * is shared across Backtest nodes until cleanup.
   */
  private getSimBroker(
    backtestId: string,
    config?: Partial<SimBrokerConfig>,
  ): SimBroker {
    const key = `${SIM_BROKER_KEY_PREFIX}${backtestId}`;
    const existing = BacktestExecutor.simBrokerCache.get(key);
    if (existing) {
      return existing;
    }

    const simBroker = new SimBroker(backtestId, config);
    BacktestExecutor.simBrokerCache.set(key, simBroker);

    return simBroker;
  }

  /** Remove SimBroker instance from cache after backtest completion. */
  private cleanupSimBroker(backtestId: string): void {
    BacktestExecutor.cleanupBacktestResources(backtestId);
  }

  private formatDuration(durationMs: number): string {
    const totalCentiseconds = Math.max(0, Math.floor(durationMs / 10));
    const hours = Math.floor(totalCentiseconds / 360000);
    const minutes = Math.floor((totalCentiseconds % 360000) / 6000);
    const seconds = Math.floor((totalCentiseconds % 6000) / 100);
    const centiseconds = totalCentiseconds % 100;

    return `${hours.toString().padStart(2, "0")}:${minutes
      .toString()
      .padStart(2, "0")}:${seconds.toString().padStart(2, "0")}:${centiseconds
      .toString()
      .padStart(2, "0")}`;
  }

  public async finalizeAll(_store?: any): Promise<void> {
    const entries = Array.from(BacktestExecutor.simBrokerCache.entries());

    for (const [key, simBroker] of entries) {
      const backtestId = key.replace(SIM_BROKER_KEY_PREFIX, "");
      try {
        await this.portfolioFinalize(simBroker, backtestId);
      } catch (error) {
        console.error(
          `[BacktestExecutor] Auto-finalize failed for ${backtestId}:`,
          error,
        );
      }
    }
  }

  // ============== BACKTEST INIT ==============
  public async executeBacktestInit(
    node: WorkflowNode,
    input: NodeInput,
    context?: BacktestInitContext,
  ): Promise<NodeResult> {
    const startedAt = new Date().toISOString();
    const initializationStartedAt = performance.now();
    let createdBacktestId: string | undefined;
    let persistBacktest = false;
    let initialized = false;
    let alpacaHistory: AlpacaHistoricalRun | undefined;
    try {
      const params = context?.resolveNodeParameters
        ? context.resolveNodeParameters(node, input)
        : { ...node.values, ...input };

      let warmupDays: number;
      try {
        warmupDays = parseBacktestWarmupDays(params.warmup_period);
      } catch (error) {
        return resultFailure((error as Error).message, {
          details: { field: "warmup_period" },
        });
      }
      const assetType = params.asset_type;
      const statistics = resolveBacktestStatistics(assetType);
      const broker = String(params.broker || "").toLowerCase();
      const brokerConfig = getBrokerConfig(broker);
      const historicalCandles = brokerConfig?.historicalCandles;
      const interval = params.interval;
      const includeExtendedHours = params.include_extended_hours;
      const dataDefaults = historicalCandles?.reportingDefaults?.({
        assetType,
        interval,
        includeExtendedHours,
      });
      const startDate =
        params.start_date || new Date().toISOString().split("T")[0];
      const endDate = params.end_date || new Date().toISOString().split("T")[0];

      const userId = context?.userId;
      // Only a trusted persistent-run entry point can opt into reporting writes.
      persistBacktest = context?.persistence === "database";
      const workflowId =
        context?.workflowId ||
        (persistBacktest
          ? undefined
          : context?.workflowSessionId || randomUUID());
      if (!context || !userId || !workflowId) {
        return createErrorOutput(
          "User ID and Workflow ID required for backtest",
        );
      }

      if (
        persistBacktest &&
        (!context.leaseToken || !context.runId || !context.history)
      ) {
        return createErrorOutput(
          "Persistent backtests require an owner lease and an explicit history setting.",
        );
      }

      const config: Partial<SimBrokerConfig> = {
        ...resolveSimulatorCosts(params),
        baseCurrency: dataDefaults?.portfolioCurrency ?? null,
        statistics,
      };

      let backtestId = `editor-${randomUUID()}`;
      if (persistBacktest) {
        const supabaseClient = supabase;
        const { data: workflow, error: workflowLookupError } =
          await supabaseClient
            .from("workflows")
            .select("id")
            .eq("id", workflowId)
            .eq("user_id", userId)
            .maybeSingle();

        if (workflowLookupError) {
          return createErrorOutput(
            `Failed to validate workflow before backtest: ${workflowLookupError.message}`,
          );
        }

        if (!workflow) {
          return createErrorOutput(
            "Workflow not found. Please save the workflow before running a backtest.",
          );
        }

        const { data: backtest, error: insertError } = await supabaseClient
          .from("backtests")
          .insert({
            user_id: userId,
            workflow_id: workflowId,
            workflow_run_id: context?.runId,
            name: params.name || `Backtest ${new Date().toISOString()}`,
            description: params.description || null,
            status: "running",
            initial_capital: config.initialCapital,
            commission_rate: config.commissionValue,
            slippage_rate: config.slippageValue,
            start_date: startDate,
            end_date: endDate,
            data_frequency:
              typeof interval === "string" && interval ? interval : undefined,
            started_at: startedAt,
          } as any)
          .select("id")
          .single();

        if (insertError || !backtest) {
          return createErrorOutput(
            `Failed to create backtest: ${insertError?.message}`,
          );
        }

        backtestId = (backtest as { id: string }).id;
      }
      createdBacktestId = backtestId;
      const executionId =
        context?.runId ?? context?.workflowSessionId ?? backtestId;
      const simBroker = this.getSimBroker(backtestId, config);
      if (!persistBacktest) simBroker.editorOwnerId = userId;
      simBroker.initializePortfolio();

      const credentialId = params.credential_id;
      const localAlpacaHistory = usesLocalAlpacaHistory(broker);
      const symbols = this.parseSymbols(params.symbols, params.symbol, localAlpacaHistory);
      const feed = params.feed;
      const adjustment = params.adjustment;

      if (!broker || symbols.length === 0 || !interval) {
        return createErrorOutput(
          "broker, symbol/symbols, and interval are required",
        );
      }

      if (!brokerConfig?.operations?.get_candle) {
        return createErrorOutput(
          `Unsupported historical data provider: ${broker}`,
        );
      }
      if (!credentialId) {
        return createErrorOutput(
          "credential_id is required for selected broker",
        );
      }

      const timezone = historicalCandles?.timezone?.(assetType) ?? "UTC";
      const closeTimeOffsetMs = historicalCandles?.closeTimeOffsetMs ?? 0;
      const isDateOnlyEnd = DATE_ONLY.test(endDate);
      const strategyStart = backtestDate(startDate, timezone);
      const requestedEnd = backtestDate(endDate, timezone);
      const startTime = strategyStart.getTime();
      const requestedEndTime = requestedEnd.getTime();
      if (
        !Number.isFinite(startTime) ||
        !Number.isFinite(requestedEndTime) ||
        requestedEndTime < startTime
      ) {
        return createErrorOutput(
          "Backtest requires valid Start Date and End Date in chronological order",
        );
      }
      const strategyEnd = isDateOnlyEnd
        ? shiftCalendarDays(requestedEnd, 1, timezone)
        : requestedEnd;
      const endTime = strategyEnd.getTime();

      const warmupStart =
        warmupDays > 0
          ? shiftCalendarDays(strategyStart, -warmupDays, timezone)
          : strategyStart;
      if (!Number.isFinite(warmupStart.getTime())) {
        return resultFailure(
          "Warm-up (days) moves the start outside the supported date range",
          {
            details: { field: "warmup_period" },
          },
        );
      }

      const historicalDataService = new HistoricalDataService();
      const intervalMs = parseTimeframe(
        String(interval).replace("/", ""),
      ).milliseconds;
      const shiftBarTime = (time: number, direction: 1 | -1): number =>
        intervalMs >= 86_400_000 && timezone !== "UTC"
          ? shiftCalendarDays(
              new Date(time),
              (direction * intervalMs) / 86_400_000,
              timezone,
            ).getTime()
          : time + direction * intervalMs;
      const candleEnd = (bar: HistoricalBar): number => {
        const time = historicalBarTimestamp(bar);
        if (bar.closeTime != null) return bar.closeTime + closeTimeOffsetMs;
        return shiftBarTime(time, 1);
      };
      // Date-only End Date keeps the provider's inclusive candle date. An
      // explicit timestamp is an availability cutoff as well as a fetch bound.
      // const latestAvailable = Math.min(
      //   DATE_ONLY.test(endDate) ? Infinity : endTime,
      //   Date.now(),
      // );
      const latestAvailable = Math.min(endTime, Date.now());
      const historicalFetch = createHistoricalFetchMetrics();
      if (localAlpacaHistory) alpacaHistory = new AlpacaHistoricalRun(userId, backtestId, context.abortSignal);
      const fetchContext = {
        userId: context.userId,
        workflowId: context.workflowId,
        runId: context.runId,
        workflowSessionId: context.workflowSessionId,
        abortSignal: context.abortSignal,
        historicalFetch,
      };
      const candleFetchStartedAt = performance.now();
      const requestFor = (symbol: string) => ({
        provider: broker,
        symbol,
        interval,
        assetType,
        feed,
        adjustment,
        includeExtendedHours,
        pageSize: params.limit,
        credentialId,
      });
      const fetchHistory = async () => {
        if (!alpacaHistory) {
          return Promise.all(symbols.map(async (symbol) => {
            const request = requestFor(symbol);
            const [warmup, strategy] = await Promise.all([
              warmupDays > 0
                ? historicalDataService.fetchRange({ ...request, start: warmupStart, end: strategyStart }, fetchContext)
                : [],
              historicalDataService.fetchRange({ ...request, start: strategyStart, end: strategyEnd }, fetchContext),
            ]);
            return { symbol, warmup, strategy };
          }));
        }

        const run = alpacaHistory;
        const kinds = warmupDays > 0 ? (["warmup", "strategy"] as const) : (["strategy"] as const);
        if (symbols.length * kinds.length > 64) throw historicalBudgetError("run", "queued ranges", 64);
        const history = symbols.map(symbol => ({ symbol, warmup: [] as HistoricalBar[], strategy: [] as HistoricalBar[] }));
        const tasks = history.flatMap(result => kinds.map(kind => ({ result, kind })));
        let next = 0;
        let failure: { error: unknown } | undefined;
        const fetchRanges = async () => {
          while (!run.signal.aborted && next < tasks.length) {
            const { result, kind } = tasks[next++];
            const range = new AlpacaHistoricalRange(run, kind);
            try {
              result[kind] = await historicalDataService.fetchRange({
                ...requestFor(result.symbol),
                start: kind === "warmup" ? warmupStart : strategyStart,
                end: kind === "warmup" ? strategyStart : strategyEnd,
              }, { ...fetchContext, abortSignal: run.signal }, range);
            } catch (error) {
              if (!failure) {
                failure = { error };
                run.controller.abort();
              }
            }
          }
        };
        await Promise.all([fetchRanges(), fetchRanges()]);
        if (failure) throw failure.error;
        run.check();
        return history;
      };
      const fetchedHistory = await fetchHistory().catch((error: unknown) => {
        console.warn(
          `[BacktestExecutor] Candle fetch ended before initialization for ${backtestId}`,
          {
            runId: context.runId,
            provider: broker,
            symbols: symbols.length,
            outcome: context.abortSignal?.aborted ? "cancelled" : "failed",
            candleFetchMs: Math.round(performance.now() - candleFetchStartedAt),
            historicalFetch: { ...historicalFetch },
          },
        );
        throw error;
      });
      const dataPreparationStartedAt = performance.now();

      const history = fetchedHistory.map(({ symbol, warmup, strategy }) => {
        // Resolve overlapping responses by source timestamp before filtering
        // by availability. A candle ending exactly at Start Date is strategy data.
        const unique = new Map<number, HistoricalBar>();
        let warmupIndex = 0;
        let strategyIndex = 0;
        // Both inputs are already normalized in source timestamp order.
        while (warmupIndex < warmup.length || strategyIndex < strategy.length) {
          const warmupBar = warmup[warmupIndex];
          const strategyBar = strategy[strategyIndex];
          const warmupTime = warmupBar
            ? historicalBarTimestamp(warmupBar)
            : Infinity;
          const strategyTime = strategyBar
            ? historicalBarTimestamp(strategyBar)
            : Infinity;
          const earlierWarmup = warmupTime < strategyTime;
          const bar = earlierWarmup
            ? warmup[warmupIndex++]
            : strategy[strategyIndex++];
          const time = earlierWarmup ? warmupTime : strategyTime;
          if (!earlierWarmup && warmupTime === strategyTime) warmupIndex++;
          const availableAt = candleEnd(bar);
          if (
            !Number.isFinite(availableAt) ||
            availableAt < time ||
            availableAt > latestAvailable ||
            (isDateOnlyEnd ? time >= endTime : time > endTime)
          )
            continue;
          if (time < warmupStart.getTime() && availableAt !== startTime)
            continue;
          if (warmupDays === 0 && availableAt < startTime) continue;
          unique.set(
            availableAt,
            bar.closeTime === time
              ? { ...bar, time: shiftBarTime(availableAt, -1) }
              : bar,
          );
        }
        const bars = [...unique]
          .sort(([a], [b]) => a - b)
          .map(([, bar]) => bar);
        return {
          symbol,
          bars,
          warmup: bars.filter((bar) => candleEnd(bar) < startTime),
          strategy: bars.filter((bar) => candleEnd(bar) >= startTime),
        };
      });

      const primarySymbol = symbols[0];
      if (!context.runId && history.every(({ bars }) => bars.length === 0)) {
        return createErrorOutput(
          `No historical bars returned for ${symbols.join(", ")}`,
        );
      }
      for (const entry of history) {
        if (entry.strategy.length === 0) {
          console.warn(
            `[BacktestExecutor] No strategy bars returned for ${entry.symbol}`,
          );
        }
      }

      const allNodes = context.nodes ?? [];
      const allEdges = context.edges ?? [];
      const warmupNodes = discoverWarmupNodes(node.id, allNodes, allEdges);
      const discoveredIndicators = warmupNodes.filter(
        (candidate) => candidate.type !== "rollingwindow",
      );
      const minimumBars = warmupNodes.reduce(
        (minimum, candidate) =>
          Math.max(
            minimum,
            candidate.type === "rollingwindow"
              ? candidate.params.operation === "get"
                ? 0
                : clampWindowSize(candidate.params.size)
              : requiredWarmupBars(candidate.type, candidate.params),
          ),
        1,
      );
      const { requiredSourceBars } = resolveConsolidatorWarmup(
        node.id,
        allNodes,
        allEdges,
        warmupNodes,
      );
      const requested = Math.max(minimumBars, requiredSourceBars);
      const warnings =
        warmupDays > 0
          ? history.flatMap(({ symbol, warmup }) =>
              warmup.length < requested
                ? [
                    {
                      code: "INSUFFICIENT_WARMUP_HISTORY",
                      symbol,
                      requested,
                      available: warmup.length,
                      affectedNodes: warmupNodes.map(
                        (candidate) => candidate.nodeId,
                      ),
                    },
                  ]
                : [],
            )
          : [];

      const stateManager = new IndicatorStateManager();
      const {
        nodes: strategyNodes,
        edges: strategyEdges,
        entryEdges,
        entryNodeIds,
      } = extractStrategySubgraph(node.id, allNodes, allEdges);
      const barEvents = alignMultiSymbolBars(
        symbols,
        new Map(history.map(({ symbol, bars }) => [symbol, bars])),
        interval,
        candleEnd,
        startTime,
        alpacaHistory?.reserve.bind(alpacaHistory),
      );
      alpacaHistory?.check();
      const warmupEvents = barEvents.filter((event) => event.isWarmingUp);
      const strategyEvents = barEvents.length - warmupEvents.length;
      const preparationTiming = {
        candleFetchMs: Math.round(
          dataPreparationStartedAt - candleFetchStartedAt,
        ),
        dataPreparationMs: Math.round(
          performance.now() - dataPreparationStartedAt,
        ),
      };
      let datasetSha256: string | null | undefined;
      let datasetDigestMs: number | undefined;
      if (process.env.BACKTEST_BENCHMARK_DATASET_DIGEST === "true") {
        const digestStarted = performance.now();
        try {
          const digest = createHash("sha256");
          digest.update(
            JSON.stringify([
              timezone,
              interval,
              startTime,
              endTime,
              warmupStart.getTime(),
            ]) + "\n",
          );
          for (const event of barEvents)
            digest.update(JSON.stringify(event) + "\n");
          datasetSha256 = digest.digest("hex");
        } catch {
          datasetSha256 = null;
        }
        datasetDigestMs = performance.now() - digestStarted;
      }
      console.log(`[BacktestExecutor] BacktestInit timing for ${backtestId}`, {
        runId: context.runId,
        provider: broker,
        symbols: symbols.length,
        ...preparationTiming,
        historicalFetch,
        datasetSha256,
        datasetDigestMs,
      });

      // Build the BacktestInit result that downstream nodes need via templates
      const backtestInitData = {
        backtest_id: backtestId,
        execution_id: executionId,
        symbol: primarySymbol,
        symbols,
        interval,
        initial_capital: config.initialCapital,
        start_date: startDate,
        end_date: endDate,
        fill_model: config.fillModel,
        slippage_model: config.slippageModel,
        slippage_value: config.slippageValue,
        commission_model: config.commissionModel,
        commission_value: config.commissionValue,
        statistics,
      };

      const backtestInitResult: Record<string, any> = {
        [node.id]: resultSuccess(backtestInitData),
        BacktestInit: resultSuccess(backtestInitData),
      };

      const isManual = !context?.runId;
      if (
        !isManual &&
        (strategyNodes.length === 0 ||
          entryNodeIds.length === 0 ||
          entryNodeIds.some(
            (id) => !strategyNodes.some((candidate) => candidate.id === id),
          ))
      ) {
        throw new Error(
          "Backtest strategy requires valid connected entry nodes",
        );
      }
      context.abortSignal?.throwIfAborted();
      if (persistBacktest) {
        const effective = simBroker.getConfig();
        const executionConfig: BacktestConfigurationSnapshot = {
          version: 1,
          initial_capital: effective.initialCapital,
          start_date: startDate,
          end_date: endDate,
          data_timezone: timezone,
          asset_type:
            dataDefaults?.assetType ??
            (typeof assetType === "string" && assetType.trim()
              ? assetType.trim()
              : null),
          provider: broker,
          feed:
            dataDefaults && typeof feed === "string"
              ? feed.trim() || null
              : null,
          symbols,
          interval,
          warmup_days: warmupDays,
          adjustment: dataDefaults
            ? (typeof adjustment === "string"
                ? adjustment
                    .split(",")
                    .map((value) => value.trim())
                    .join(",")
                : "") || dataDefaults.adjustment
            : null,
          include_extended_hours: dataDefaults?.includeExtendedHours ?? null,
          fill_model: effective.fillModel,
          commission_model: effective.commissionModel,
          commission_value: effective.commissionValue,
          slippage_model: effective.slippageModel,
          slippage_value: effective.slippageValue,
          allow_short: effective.allowShort,
          base_currency: effective.baseCurrency ?? null,
          quote_currency: dataDefaults?.quoteCurrency ?? null,
          statistics: effective.statistics ?? statistics,
        };
        const { data: header, error: headerError } = await supabase
          .from("live_strategies")
          .select("id,metrics_context")
          .eq("backtest_id", backtestId)
          .eq("mode", "backtest")
          .eq("user_id", userId)
          .single()
          .overrideTypes<
            Pick<ReportingHeaderRow, "id" | "metrics_context">,
            { merge: false }
          >();
        if (headerError || !header)
          throw new Error("Failed to read the backtest reporting header");
        const { error: configError } = await (supabase as any)
          .from("live_strategies")
          .update({
            base_currency: executionConfig.base_currency,
            metrics_context: {
              ...header.metrics_context,
              execution_config: executionConfig,
            },
          })
          .eq("id", header.id);
        if (configError)
          throw new Error(
            `Failed to save backtest configuration: ${configError.message}`,
          );
      }
      context.abortSignal?.throwIfAborted();
      const session = BacktestSessionManager.getInstance().createSession(
        backtestId,
        workflowId,
        node.id,
        userId,
        strategyNodes,
        strategyEdges,
        entryNodeIds,
        backtestInitResult,
        barEvents,
        executionId,
        stateManager,
        { interval, symbols, indicators: discoveredIndicators },
        persistBacktest,
        context.runId,
        startTime,
        context.history,
        { node, edges: entryEdges },
        context.leaseToken,
      );
      await session.initialize();
      if (context.abortSignal?.aborted)
        throw new Error("Workflow cancelled by user");

      const initResult = createSuccessOutput({
        backtest_id: backtestId,
        execution_id: executionId,
        mode: isManual ? "manual" : "batch",
        persistence: persistBacktest ? "database" : "memory",
        total_bars: strategyEvents,
        initial_capital: config.initialCapital,
        start_date: startDate,
        end_date: endDate,
        symbol: primarySymbol,
        symbols,
        interval,
        config: {
          fill_model: config.fillModel,
          slippage_model: config.slippageModel,
          slippage_value: config.slippageValue,
          commission_model: config.commissionModel,
          commission_value: config.commissionValue,
          statistics,
        },
        data: {
          bars_fetched: history.reduce(
            (sum, entry) => sum + entry.strategy.length,
            0,
          ),
          warmup_source: "pre_start",
          warmup_bars_used: history[0].warmup.length,
          warmup_bars_by_symbol: Object.fromEntries(
            history.map(({ symbol, warmup }) => [symbol, warmup.length]),
          ),
          first_warmup_timestamp: warmupEvents[0]
            ? Date.parse(warmupEvents[0].timestamp)
            : null,
          last_warmup_timestamp: warmupEvents.length
            ? Date.parse(warmupEvents[warmupEvents.length - 1].timestamp)
            : null,
          first_strategy_timestamp:
            barEvents[warmupEvents.length]?.timestamp ?? null,
          bars_emitted: barEvents.length,
          indicators_initialized: discoveredIndicators.length,
          indicators_ready: 0,
          rolling_windows_initialized: 0,
          warnings,
        },
        status: "ready",
      });
      session.setInitializationTiming({
        ...preparationTiming,
        totalMs: Math.round(performance.now() - initializationStartedAt),
      });
      initialized = true;
      return initResult;
    } catch (error) {
      console.error("[BacktestExecutor] BacktestInit failed:", error);
      return createErrorOutput(error);
    } finally {
      try {
        if (context?.userId && createdBacktestId && !initialized) {
          await BacktestSessionManager.getInstance().stopBacktest(
            createdBacktestId,
          );
          BacktestExecutor.cleanupBacktestResources(createdBacktestId);
          if (persistBacktest) {
            await BacktestExecutor.recordBacktestFailure(
              createdBacktestId,
              context.userId,
              context.abortSignal,
            );
          }
        }
      } finally {
        alpacaHistory?.close();
      }
    }
  }

  private parseSymbols(symbolsRaw: unknown, fallbackSymbol: unknown, canonicalCase = false): string[] {
    const preferred = String(symbolsRaw || "").trim();
    const base = preferred || String(fallbackSymbol || "").trim();
    const symbols = new Map<string, string>();
    for (const value of base.split(",")) {
      const symbol = value.trim();
      const key = canonicalCase ? symbol.toUpperCase() : symbol;
      if (symbol && !symbols.has(key)) symbols.set(key, symbol);
    }
    return [...symbols.values()];
  }

  public static async recordBacktestFailure(
    backtestId: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const cancelled = signal?.aborted === true;
    const { error } = await (supabase.from("backtests") as any)
      .update({
        status: cancelled ? "cancelled" : "failed",
        completed_at: new Date().toISOString(),
        error_message: cancelled
          ? "Workflow cancelled by user"
          : "Backtest execution or persistence failed",
      })
      .eq("id", backtestId)
      .eq("user_id", userId)
      .in("status", ["pending", "running"])
      .select("id")
      .maybeSingle();
    if (error)
      throw new Error(`Failed to record backtest failure: ${error.message}`);
  }

  // ============== ON BAR ==============
  // Pre-allocated reusable result template per node for backtest hot path
  private _onBarResults = new Map<string, NodeResult>();

  private executeOnBar(
    node: WorkflowNode,
    input: NodeInput,
    context: any,
  ): NodeResult {
    void node;

    const data = input?.data;
    if (!this._onBarResults.has(node.id)) {
      this._onBarResults.set(
        node.id,
        resultSuccess({
          BarSeries: [{ symbol: "", interval: "", bars: [null as any] }],
          barIndex: 0,
          isWarmingUp: false,
        }),
      );
    }

    // Mutate per-node pre-allocated template instead of creating new objects
    const onBarResult = this._onBarResults.get(node.id)!;
    const barSeries = onBarResult.data.BarSeries[0];
    barSeries.symbol = data?.symbol;
    barSeries.interval = data?.interval;
    barSeries.bars[0] = data?.bar;
    onBarResult.data.barIndex = data?.barIndex;
    onBarResult.data.isWarmingUp = context?.isWarmingUp === true;

    return onBarResult;
  }

  // ============== BACKTEST TRADE ==============
  // Pre-allocated reusable result template per node for backtest trade hot path
  private _tradeResults = new Map<string, NodeResult>();

  private executeBacktestTrade(
    node: WorkflowNode,
    input: NodeInput,
    context: any,
  ): NodeResult {
    if (context?.isWarmingUp) return resultFailure("ORDER_DURING_WARMUP");
    try {
      const params = context?.resolveNodeParameters
        ? context.resolveNodeParameters(node, input)
        : { ...node.values, ...input };

      const backtestId = params.backtest_id;
      if (!backtestId) {
        return resultFailure("backtest_id is required");
      }

      const symbol = params.symbol;
      const side = params.side;
      const quantity = parseFloat(params.quantity);
      const orderType = params.order_type || "market";
      const operation = params.operation || "place_order";

      if (!symbol) {
        return resultFailure("symbol is required");
      }

      // Get SimBroker instance from executor cache - SYNCHRONOUS
      this.assertEditorOwner(backtestId, context?.userId);
      const simBroker = this.getSimBroker(backtestId);

      // Position-aware liquidation: SimBroker computes the signed target itself.
      if (operation === "liquidate") {
        const result = simBroker.liquidate(symbol);
        if (!result.success) {
          return resultFailure(result.error || "Liquidation failed");
        }
        return createSuccessOutput({
          operation: "liquidate",
          symbol,
          skipped: result.skipped === true,
          reason: "reason" in result ? result.reason : undefined,
          canceled_order_ids: result.canceledOrderIds,
          order_id: "orderId" in result ? result.orderId : undefined,
          order_status:
            "fill" in result && result.fill
              ? result.fill.status
              : "status" in result
                ? result.status
                : undefined,
          fill_price: "fill" in result ? result.fill?.fillPrice : undefined,
          fill_quantity:
            "fill" in result && result.fill
              ? (result.fill.absoluteFillQuantity ??
                Math.abs(result.fill.fillQuantity))
              : undefined,
          commission:
            "fill" in result ? (result.fill?.orderFee?.value ?? 0) : 0,
          slippage: "fill" in result ? (result.fill?.slippage ?? 0) : 0,
          market_data_symbol:
            "fill" in result ? result.fill?.marketDataSymbol : undefined,
          market_data_age_ms:
            "fill" in result ? result.fill?.marketDataAgeMs : undefined,
          used_fill_forward_data:
            "fill" in result ? result.fill?.usedFillForwardData : undefined,
          reference_price:
            "fill" in result ? result.fill?.referencePrice : undefined,
          rejection_reason:
            "fill" in result ? result.fill?.rejectionReason : undefined,
          cash: simBroker.getCash(),
          positions: simBroker.getPositions(),
          pending_orders: simBroker.getOpenOrders(),
          total_equity: simBroker.getTotalEquity(),
        });
      }

      if (!side || !quantity) {
        return resultFailure("symbol, side, and quantity are required");
      }

      // Parse current bar from input (passed from loop iteration)
      // let currentBar;

      // try {
      //   currentBar =
      //     typeof params.current_bar === "string"
      //       ? JSON.parse(params.current_bar)
      //       : params.current_bar;
      // } catch {
      //   throw new Error("Invalid current_bar JSON");
      // }

      // NOTE: market data is symbol-scoped inside SimBroker; callers must NOT
      // inject a bar for pricing (that was the cross-symbol pricing defect).

      // Place the new order - SYNCHRONOUS
      const orderResult = simBroker.placeOrder({
        symbol,
        side: side as "buy" | "sell",
        orderType: normalizeOrderType(orderType),
        quantity,
        limitPrice: params.limit_price
          ? parseFloat(params.limit_price)
          : undefined,
        stopPrice: params.stop_price
          ? parseFloat(params.stop_price)
          : undefined,
      });

      if (!orderResult.success) {
        return resultFailure(orderResult.error || "Order failed");
      }

      // For immediate fill model only, attempt same-bar fill of just this order.
      // For next_bar_open, order remains pending until next bar's onBar call.
      let fill: OrderEvent | null = null;
      if (orderResult.orderId) {
        fill = simBroker.tryFillImmediateOrder(orderResult.orderId);
      }

      // Get updated state (for pending orders that weren't filled) - SYNCHRONOUS
      const cash = simBroker.getCash();
      const positions = simBroker.getPositions();
      const pendingOrders = simBroker.getOpenOrders();
      const totalEquity = simBroker.getTotalEquity();

      if (!this._tradeResults.has(node.id)) {
        this._tradeResults.set(
          node.id,
          resultSuccess({
            order_id: "",
            order_status: "",
            fill_price: undefined,
            fill_quantity: undefined,
            commission: 0,
            slippage: 0,
            symbol: "",
            side: "",
            quantity: 0,
            order_type: "",
            cash: 0,
            positions: [] as Position[],
            total_equity: 0,
            pending_orders: 0,
            pending_orders_count: 0,
          }),
        );
      }

      const tradeResult = this._tradeResults.get(node.id)!;
      tradeResult.data.order_id = orderResult.orderId;
      tradeResult.data.order_status = fill?.status ?? orderResult.status;
      tradeResult.data.fill_price = fill?.fillPrice;
      tradeResult.data.fill_quantity = fill
        ? (fill.absoluteFillQuantity ?? Math.abs(fill.fillQuantity))
        : undefined;
      tradeResult.data.commission = fill?.orderFee?.value ?? 0;
      tradeResult.data.slippage = fill?.slippage ?? 0;
      tradeResult.data.market_data_symbol = fill?.marketDataSymbol;
      tradeResult.data.market_data_age_ms = fill?.marketDataAgeMs;
      tradeResult.data.used_fill_forward_data = fill?.usedFillForwardData;
      tradeResult.data.reference_price = fill?.referencePrice;
      tradeResult.data.rejection_reason = fill?.rejectionReason;
      tradeResult.data.symbol = symbol;
      tradeResult.data.side = side;
      tradeResult.data.quantity = quantity;
      tradeResult.data.order_type = orderType;
      tradeResult.data.cash = cash;
      tradeResult.data.positions = positions.map((position) => ({
        ...position,
      }));
      tradeResult.data.total_equity = totalEquity;
      tradeResult.data.pending_orders = pendingOrders.length;
      tradeResult.data.pending_orders_count = pendingOrders.length;

      return tradeResult;
    } catch (error) {
      console.error("[BacktestExecutor] BacktestTrade failed:", error);
      return resultFailure(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // ============== BACKTEST RESULTS ==============
  private async executeBacktestResults(
    node: WorkflowNode,
    input: NodeInput,
    context: any,
  ): Promise<NodeResult> {
    try {
      const params = context?.resolveNodeParameters
        ? context.resolveNodeParameters(node, input)
        : { ...node.values, ...input };

      const backtestId = params.backtest_id;
      if (!backtestId) {
        return createErrorOutput("backtest_id is required");
      }

      // Get SimBroker from executor cache - SYNCHRONOUS
      this.assertEditorOwner(backtestId, context?.userId);
      const simBroker = this.getSimBroker(backtestId);

      const session =
        BacktestSessionManager.getInstance().getSession(backtestId);
      const metrics = simBroker.getMetrics(
        !session || session.status === "finished",
      );
      const trades = simBroker.getTrades();
      const equityCurve = simBroker.getEquityCurve();
      const finalEquity = simBroker.getTotalEquity();

      // A node in an active graph can read results during any candle. The
      // session owns persistence after the final strategy candle and snapshot.
      if (!session) {
        await this.portfolioFinalize(simBroker, backtestId);
      }

      return resultSuccess({
        backtest_id: backtestId,
        base_currency: simBroker.getConfig().baseCurrency ?? null,
        metrics: {
          ...finiteMetrics({
            total_return: metrics.totalReturn,
            total_return_pct: metrics.totalReturnPct,
            annualized_return: metrics.annualizedReturn,
            max_drawdown: metrics.maxDrawdown,
            max_drawdown_pct: metrics.maxDrawdownPct,
            sharpe_ratio: metrics.sharpeRatio,
            sortino_ratio: metrics.sortinoRatio,
            probabilistic_sharpe_ratio: metrics.probabilisticSharpeRatio,
            calmar_ratio: metrics.calmarRatio,
            total_trades: metrics.totalTrades,
            winning_trades: metrics.winningTrades,
            losing_trades: metrics.losingTrades,
            win_rate: metrics.winRate,
            profit_factor: metrics.profitFactor,
            expectancy: metrics.avgTradePnl,
            avg_win: metrics.avgWin,
            avg_loss: metrics.avgLoss,
            largest_win: metrics.largestWin,
            largest_loss: metrics.largestLoss,
            avg_trade_pnl: metrics.avgTradePnl,
            total_commission: metrics.totalCommission,
            total_slippage: metrics.totalSlippage,
          }),
          start_date: metrics.startDate,
          end_date: metrics.endDate,
          total_bars: metrics.totalBars,
        },
        statistics: metrics.statistics,
        trades_count: trades.length,
        equity_points: equityCurve.length,
        final_equity: Number.isFinite(finalEquity) ? finalEquity : null,
      });
    } catch (error) {
      console.error("[BacktestExecutor] BacktestResults failed:", error);
      return createErrorOutput(error);
    }
  }

  private portfolioFinalize(
    simBroker: SimBroker,
    backtestId: string,
    signal?: AbortSignal,
    leaseToken?: string,
  ): Promise<void> {
    if (simBroker.editorOwnerId || simBroker.isWarmingUp)
      return Promise.resolve();
    let finalization = BacktestExecutor.finalizations.get(simBroker);
    if (!finalization) {
      finalization = this.persistPortfolio(
        simBroker,
        backtestId,
        signal,
        leaseToken,
      ).catch((error) => {
        BacktestExecutor.finalizations.delete(simBroker);
        throw error;
      });
      BacktestExecutor.finalizations.set(simBroker, finalization);
    }
    return finalization;
  }

  private async persistPortfolio(
    simBroker: SimBroker,
    backtestId: string,
    signal?: AbortSignal,
    leaseToken?: string,
  ): Promise<void> {
    if (signal?.aborted) throw new Error("Workflow cancelled by user");
    const finalizationStarted = performance.now();
    simBroker.releaseAllReservations();
    // Calculate metrics - ALL SYNCHRONOUS (no Redis!)
    const metrics = simBroker.getMetrics(true);
    const trades = simBroker.getTrades();
    const equityCurve = simBroker.getEquityCurve();
    const finalEquity = simBroker.getTotalEquity();
    const lookupStarted = performance.now();

    // Persist to Supabase (only at the END of backtest)
    const supabaseClient = supabase;
    const { data: existing, error: lookupError } = await supabaseClient
      .from("backtests")
      .select("status,started_at,live_strategies(metrics_context)")
      .eq("id", backtestId)
      .maybeSingle()
      .overrideTypes<
        {
          status: string;
          started_at: string | null;
          live_strategies: Pick<ReportingHeaderRow, "metrics_context"> | null;
        },
        { merge: false }
      >();
    if (lookupError || !existing)
      throw new Error("Failed to inspect backtest completion state");
    if (existing.status === "completed") return;
    if (existing.status === "cancelled" || existing.status === "failed") {
      throw new Error("Backtest is no longer executable");
    }

    const schemaStarted = performance.now();
    // Fail before reporting writes when the additive OHLC migration is missing.
    const { error: schemaError } = await (supabaseClient as any)
      .from("portfolio")
      .select(
        "equity_open,equity_high,equity_low,equity_close,equity_sample_count",
      )
      .limit(0);
    if (schemaError)
      throw new Error(
        `Equity OHLC storage is not ready; deploy the equity OHLC migration first: ${schemaError.message}`,
      );

    const headerStarted = performance.now();
    if (signal?.aborted) throw new Error("Workflow cancelled by user");
    // Update the lifecycle header and its freshness timestamp together.
    const { data: result, error: resultsError } = await (supabaseClient as any)
      .from("live_strategies")
      .update({
        ...finiteMetrics({
          total_return: metrics.totalReturnPct,
          annualized_return: metrics.annualizedReturn,
          max_drawdown: metrics.maxDrawdownPct,
          sharpe_ratio: metrics.sharpeRatio,
          sortino_ratio: metrics.sortinoRatio,
          calmar_ratio: metrics.calmarRatio,
          total_trades: metrics.totalTrades,
          win_rate: metrics.winRate,
          profitable_trades: metrics.winningTrades,
          losing_trades: metrics.losingTrades,
          average_trade_return: metrics.avgTradePnl,
          largest_win: metrics.largestWin,
          largest_loss: metrics.largestLoss,
          final_portfolio_value: finalEquity,
          profit_factor: Number.isFinite(metrics.profitFactor)
            ? metrics.profitFactor
            : null,
          avg_win: metrics.avgWin,
          avg_loss: metrics.avgLoss,
          total_commission: metrics.totalCommission,
          total_slippage: metrics.totalSlippage,
          net_profit: metrics.totalReturn,
          expectancy: metrics.avgTradePnl,
          avg_holding_period:
            trades.length > 0
              ? trades.reduce((sum, t) => sum + (t.holdingPeriodBars || 0), 0) /
                trades.length
              : 0,
        }),
        metrics_context: {
          ...existing.live_strategies?.metrics_context,
          backtest_statistics: metrics.statistics,
        },
        metrics_updated_at: new Date().toISOString(),
      })
      .eq("backtest_id", backtestId)
      .eq("mode", "backtest")
      .select("id")
      .single();
    if (resultsError) {
      throw new Error(
        `Failed to persist backtest results: ${resultsError.message}`,
      );
    }

    const liveStrategyId = result.id;
    const tradesStarted = performance.now();
    // Insert trades
    if (trades.length > 0) {
      const tradeRows = trades.map((t) => ({
        id: reportingTradeId(backtestId, t.id),
        live_strategy_id: liveStrategyId,
        symbol: t.symbol,
        action: t.side,
        quantity: t.quantity,
        entryPrice: t.entryPrice,
        entryTime: t.entryTime,
        exitPrice: t.exitPrice,
        exitTime: t.exitTime,
        commission: t.commission,
        net_pnl: t.netPnl,
        gross_pnl: t.grossPnl,
        entry_order_id: t.entryOrderId,
        exit_order_id: t.exitOrderId,
        holding_period_bars: t.holdingPeriodBars,
        slippage: t.slippage,
        portfolio_value_before: null,
        portfolio_value_after: null,
      }));

      for (let offset = 0; offset < tradeRows.length; offset += 500) {
        if (signal?.aborted) throw new Error("Workflow cancelled by user");
        const { error: tradesError } = await (supabaseClient as any)
          .from("trades")
          .upsert(tradeRows.slice(offset, offset + 500), { onConflict: "id" });

        if (tradesError) {
          throw new Error(
            `Failed to persist backtest trades: ${tradesError.message}`,
          );
        }
      }
    }

    const equityStarted = performance.now();
    // Persist equity curve to portfolio (daily resampled)
    const dailyCurve = aggregateDailyEquity(equityCurve);
    if (dailyCurve.length > 0) {
      const { initialCapital, baseCurrency } = simBroker.getConfig();
      const snapshots = dailyCurve.map((point, idx) => {
        const prevValue =
          idx > 0 ? dailyCurve[idx - 1].totalEquity : initialCapital;
        const dailyReturn =
          (dailyCloseReturn(prevValue, point.totalEquity) ?? 0) * 100;

        return {
          live_strategy_id: liveStrategyId,
          date: point.timestamp.substring(0, 10),
          snapshot_at: point.timestamp,
          base_currency: baseCurrency ?? null,
          cash_balance: point.cash,
          stock_value: point.positionsValue,
          total_value: point.totalEquity,
          equity_open: point.equity_open,
          equity_high: point.equity_high,
          equity_low: point.equity_low,
          equity_close: point.equity_close,
          equity_sample_count: point.equity_sample_count,
          daily_return: Number.isFinite(dailyReturn) ? dailyReturn : null,
        };
      });

      for (let i = 0; i < snapshots.length; i += 500) {
        if (signal?.aborted) throw new Error("Workflow cancelled by user");
        const { error: snapshotError } = await (supabaseClient as any)
          .from("portfolio")
          .upsert(snapshots.slice(i, i + 500), {
            onConflict: "live_strategy_id,date",
          });
        if (snapshotError) {
          throw new Error(
            `Failed to persist backtest snapshots: ${snapshotError.message}`,
          );
        }
      }
    }

    if (signal?.aborted) throw new Error("Workflow cancelled by user");
    const completionStarted = performance.now();
    const completedAt = new Date();
    const { data: completed, error: completionError } = leaseToken
      ? await this.completeLeasedReport(backtestId, leaseToken, completedAt)
      : await (supabaseClient as any)
          .from("backtests")
          .update({
            status: "completed",
            completed_at: completedAt.toISOString(),
          })
          .eq("id", backtestId)
          .in("status", ["pending", "running"])
          .select("id")
          .maybeSingle();
    if (completionError)
      throw new Error(
        `Failed to complete backtest: ${completionError.message}`,
      );
    if (!completed)
      throw new Error("Backtest was cancelled or already finalized");
    const completedMs = performance.now();

    const elapsedMs =
      completedAt.getTime() - Date.parse(existing.started_at ?? "");
    const totalTime =
      Number.isFinite(elapsedMs) && elapsedMs >= 0
        ? this.formatDuration(elapsedMs)
        : "—";

    // Cleanup: remove SimBroker from executor cache (free memory)
    this.cleanupSimBroker(backtestId);

    console.log(`[BacktestExecutor] Backtest completed: ${backtestId}`, {
      totalTime,
      reportFinalizationMs: completedMs - finalizationStarted,
      metricsMs: lookupStarted - finalizationStarted,
      reportLookupMs: schemaStarted - lookupStarted,
      schemaProbeMs: headerStarted - schemaStarted,
      headerWriteMs: tradesStarted - headerStarted,
      tradePersistenceMs: equityStarted - tradesStarted,
      equityPersistenceMs: completionStarted - equityStarted,
      reportCommitMs: completedMs - completionStarted,
      bars: metrics.totalBars,
      trades: trades.length,
      equityRows: dailyCurve.length,
    });
  }

  private async completeLeasedReport(
    backtestId: string,
    leaseToken: string,
    completedAt: Date,
  ) {
    const args = {
      p_report_id: backtestId,
      p_owner_token: leaseToken,
      p_completed_at: completedAt.toISOString(),
    };
    const response = await supabase
      .rpc("complete_direct_backtest_report", args)
      .abortSignal(AbortSignal.timeout(5_000));
    if (!response.error) return response;
    return supabase
      .rpc("complete_direct_backtest_report", args)
      .abortSignal(AbortSignal.timeout(5_000));
  }

  async finalizeBacktestById(
    backtestId: string,
    signal?: AbortSignal,
    leaseToken?: string,
  ): Promise<void> {
    const simBroker = BacktestExecutor.getSimBrokerForBacktest(backtestId);
    if (!simBroker) throw new Error("Backtest broker no longer exists");
    if (simBroker.editorOwnerId) simBroker.releaseAllReservations();
    await this.portfolioFinalize(simBroker, backtestId, signal, leaseToken);
  }
  // ============== BACKTEST PORTFOLIO ==============
  private executeBacktestPortfolio(
    node: WorkflowNode,
    input: NodeInput,
    context: any,
  ): NodeResult {
    try {
      const params = context?.resolveNodeParameters
        ? context.resolveNodeParameters(node, input)
        : { ...node.values, ...input };

      const backtestId = params.backtest_id;
      if (!backtestId) {
        return resultFailure("backtest_id is required");
      }

      this.assertEditorOwner(backtestId, context?.userId);
      const simBroker = this.getSimBroker(backtestId);
      const operation = params.operation || "get_portfolio";
      const currentBar = parseBar(params.current_bar);
      const symbol = params.symbol;
      const prices = parsePrices(params.prices);

      // If pricing data is provided, mark-to-market BEFORE reading portfolio data
      if (
        ["get_portfolio", "get_position", "update_mtm", "get_equity"].includes(
          operation,
        )
      ) {
        if (prices && Object.keys(prices).length > 0) {
          simBroker.updateAllPositionsMTM(prices);
        } else if (
          currentBar &&
          symbol &&
          !isReplayCandle(params.current_bar)
        ) {
          const mtmEnvelope = toMarketBarEnvelope(symbol, params.current_bar);
          if (mtmEnvelope) simBroker.onBar(mtmEnvelope);
        }
      }

      switch (operation) {
        case "get_portfolio":
          return resultSuccess(getBacktestPortfolioSnapshot(simBroker));

        case "get_position":
          return this.portfolioGetPosition(simBroker, symbol);

        case "update_mtm":
          return this.portfolioUpdateMTM(simBroker, symbol, currentBar, prices);

        case "get_cash":
          return this.portfolioGetCash(simBroker);

        case "get_equity":
          return this.portfolioGetEquity(simBroker);

        case "get_pending_orders":
          return this.portfoliogetOpenOrders(simBroker);

        case "get_trades":
          return this.portfolioGetTrades(simBroker);

        default:
          return resultFailure(`Unknown portfolio operation: ${operation}`);
      }
    } catch (error) {
      console.error("[BacktestExecutor] BacktestPortfolio failed:", error);
      return resultFailure(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private portfolioGetPosition(
    simBroker: SimBroker,
    symbol?: string,
  ): NodeResult {
    if (!symbol) {
      const state = simBroker.getPortfolioState();
      const positions = Object.values(state.positions).map((position) => ({
        ...formatPositionWithPnlPercent(position),
        realized_pnl: state.realizedPnlBySymbol[position.symbol] ?? 0,
      }));

      return resultSuccess({
        has_position: positions.length > 0,
        positions,
        positions_count: positions.length,
      });
    }

    const position = simBroker.getPosition(symbol);
    const formattedPosition = position
      ? formatPositionWithPnlPercent(position)
      : null;
    const positionCostBasis = position
      ? Math.abs(position.avgFillPrice * position.quantity)
      : 0;
    const unrealizedPnlValue = position?.unrealizedPnl || 0;
    const realizedPnlValue =
      simBroker.getPortfolioState().realizedPnlBySymbol[symbol] ?? 0;

    return resultSuccess({
      has_position: !!position,
      position: formattedPosition,
      symbol,
      quantity: position?.quantity || 0,
      side: position?.side || null,
      avg_entry_price: position?.avgFillPrice || 0,
      current_price: position?.currentPrice || 0,
      unrealized_pnl_pct: toPercent(unrealizedPnlValue, positionCostBasis),
      unrealized_pnl: unrealizedPnlValue,
      realized_pnl_pct: toPercent(realizedPnlValue, positionCostBasis),
      realized_pnl: realizedPnlValue,
      market_value: position?.marketValue || 0,
    });
  }

  private portfolioUpdateMTM(
    simBroker: SimBroker,
    symbol?: string,
    bar?: Bar | null,
    prices?: Record<string, number> | null,
  ): NodeResult {
    if (!(prices && Object.keys(prices).length > 0) && !(symbol && bar)) {
      return resultFailure(
        "Provide either 'prices' map or both 'symbol' and 'current_bar' for update_mtm",
      );
    }

    // MTM was already applied in the main dispatch path
    return resultSuccess(getBacktestPortfolioSnapshot(simBroker));
  }

  private portfolioGetCash(simBroker: SimBroker): NodeResult {
    const state = simBroker.getPortfolioState();

    return resultSuccess({
      cash: state.cash,
      buying_power: simBroker.getAvailableBuyingPower(),
      initial_capital: simBroker.getConfig().initialCapital,
    });
  }

  private portfolioGetEquity(simBroker: SimBroker): NodeResult {
    const state = simBroker.getPortfolioState();
    const positionsValue = Object.values(state.positions).reduce(
      (sum, pos) => sum + pos.marketValue,
      0,
    );
    const totalEquity = state.cash + positionsValue;
    const peak = state.peakEquity;
    const drawdownPct = peak > 0 ? ((peak - totalEquity) / peak) * 100 : 0;
    const initialCapital = simBroker.getConfig().initialCapital;

    return resultSuccess({
      total_equity: totalEquity,
      cash: state.cash,
      positions_value: positionsValue,
      initial_capital: initialCapital,
      return_pct: ((totalEquity - initialCapital) / initialCapital) * 100,
      peak_equity: peak,
      drawdown_pct: drawdownPct,
    });
  }

  private portfoliogetOpenOrders(simBroker: SimBroker): NodeResult {
    const orders = simBroker.getOpenOrders();

    return resultSuccess({
      pending_orders: orders,
      count: orders.length,
    });
  }

  private portfolioGetTrades(simBroker: SimBroker): NodeResult {
    const state = simBroker.getPortfolioState();
    const trades = simBroker.getTrades();

    return resultSuccess({
      trades,
      count: trades.length,
      total_realized_pnl: state.cumulativeRealizedPnl,
      winning_trades: trades.filter((trade) => trade.netPnl > 0).length,
      losing_trades: trades.filter((trade) => trade.netPnl < 0).length,
    });
  }
}
