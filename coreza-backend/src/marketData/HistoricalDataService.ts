/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { NodeResultError } from "../contracts/nodeResult";
import { getBrokerConfig } from "../brokers";
import { BrokerExecutor } from "../nodes/executors/BrokerExecutor";
import type { HistoricalBar, HistoricalCandlePage } from "../brokers/types";
import type { NodeInput, WorkflowNode } from "../nodes/types";
import { parseTimeframe } from "../utils/timeframe";
import { extractHistoricalCandles, historicalBarTimestamp, normalizeHistoricalBars } from "./normalizeCandles";
import { AlpacaHistoricalRange, alpacaHistoryError } from "./AlpacaHistoricalFetch";

export type { HistoricalBar } from "../brokers/types";
export { historicalBarTimestamp, normalizeHistoricalBars } from "./normalizeCandles";

export interface HistoricalDataContext {
  userId?: string;
  workflowId?: string;
  runId?: string;
  workflowSessionId?: string;
  abortSignal?: AbortSignal;
  historicalFetch?: HistoricalFetchMetrics;
}

export function createHistoricalFetchMetrics() {
  return {
    ranges: 0, rangeFailures: 0, brokerCalls: 0, completedPages: 0, returnedBars: 0, normalizationMs: 0,
    credentialMs: 0, authenticationMs: 0, httpRequests: 0, httpFailures: 0, httpMs: 0, rateLimits: 0,
    reportedResponseBytes: 0, responsesWithReportedSize: 0, paginationWaitMs: 0, transformationMs: 0,
    brokerPostprocessMs: 0,
  };
}

export type HistoricalFetchMetrics = ReturnType<typeof createHistoricalFetchMetrics>;

interface HistoricalRequestBase {
  provider: string;
  symbol: string;
  interval: string;
  assetType?: string;
  feed?: string;
  adjustment?: string;
  includeExtendedHours?: boolean | string;
  credentialId?: string;
  pageSize?: unknown;
}

export interface HistoricalRangeRequest extends HistoricalRequestBase {
  start: string | Date;
  end: string | Date;
}

export interface PreviousBarsRequest extends HistoricalRequestBase {
  count: number;
  endExclusive: string | Date;
}

type BrokerCandleExecutor = Pick<BrokerExecutor, "execute">;

const MAX_ATTEMPTS = 4;
const DAY_MS = 86_400_000;

function initialLookbackMs(request: PreviousBarsRequest): number {
  let intervalMs = DAY_MS;
  try {
    intervalMs = parseTimeframe(request.interval).milliseconds;
  } catch {
    // Preserve the historical service's conservative fallback for provider-specific intervals.
  }
  const assetType = String(request.assetType ?? "").toLowerCase();
  if (assetType === "crypto") return Math.ceil(request.count * intervalMs * 1.15) + DAY_MS;
  if (intervalMs >= DAY_MS) return (Math.ceil(request.count * 1.6) + 10) * DAY_MS;

  // US-session estimate includes weekends and non-trading hours. Subsequent
  // attempts expand this window, so this estimate never determines correctness.
  const barsPerSession = Math.max(1, Math.floor(6.5 * 3_600_000 / intervalMs));
  return (Math.ceil(request.count / barsPerSession * 1.6) + 10) * DAY_MS;
}

export class HistoricalDataService {
  constructor(private readonly brokerExecutor: BrokerCandleExecutor = new BrokerExecutor()) {}

  async fetchRange(
    request: HistoricalRangeRequest,
    context: HistoricalDataContext,
    alpacaHistory?: AlpacaHistoricalRange,
  ): Promise<HistoricalBar[]> {
    const broker = getBrokerConfig(request.provider);
    const providerPageSize = broker?.operations?.get_candle?.pagination?.pageSize;
    const fetchPage = (page: HistoricalCandlePage) =>
      this.fetchPage(request, page, providerPageSize, context, alpacaHistory);
    const fetchProviderRange = broker?.historicalCandles?.fetchRange;
    const metrics = context.historicalFetch;
    let stopReason = "complete";
    if (metrics) metrics.ranges++;
    try {
      const bars = fetchProviderRange ? await fetchProviderRange(request, fetchPage) : await fetchPage(request);
      alpacaHistory?.check();
      context.abortSignal?.throwIfAborted();
      const started = metrics ? performance.now() : 0;
      const normalized = normalizeHistoricalBars(bars);
      alpacaHistory?.check();
      alpacaHistory?.complete(normalized.length);
      if (metrics) {
        metrics.normalizationMs += performance.now() - started;
        metrics.returnedBars += normalized.length;
      }
      return normalized;
    } catch (error) {
      if (metrics) metrics.rangeFailures++;
      if (alpacaHistory) {
        if (error instanceof NodeResultError) {
          stopReason = error.result.details?.reason ?? error.result.details?.code ?? "range_failed";
          throw new NodeResultError({
            ...error.result, details: { ...error.result.details, reason: stopReason,
              response: { ...alpacaHistory.describe(stopReason), ...error.result.details?.response } },
          });
        }
        stopReason = context.abortSignal?.aborted ? "cancelled" : "range_failed";
      }
      throw error;
    } finally {
      alpacaHistory?.report(stopReason);
    }
  }

  private async fetchPage(
    request: HistoricalRangeRequest,
    page: HistoricalCandlePage,
    providerPageSize: number | undefined,
    context: HistoricalDataContext,
    alpacaHistory?: AlpacaHistoricalRange,
  ): Promise<HistoricalBar[]> {
    alpacaHistory?.check();
    context.abortSignal?.throwIfAborted();
    const start = page.start instanceof Date ? page.start.toISOString() : page.start;
    const end = page.end instanceof Date ? page.end.toISOString() : page.end;
    const suppliedPageSize = typeof request.pageSize === "string" && !request.pageSize.trim() ? undefined : request.pageSize;
    // Preserve the supplied type for broker validation when the page size is configurable.
    const pageSize = page.limit ?? (providerPageSize === undefined ? "50000" : suppliedPageSize ?? providerPageSize);
    const input: NodeInput = {
      ...page.parameters,
      operation: "get_candle",
      symbol: request.symbol,
      interval: page.interval,
      start,
      end,
      asset_type: request.assetType,
      feed: request.feed,
      adjustment: request.adjustment,
      ...(request.includeExtendedHours === undefined ? {} : { include_extended_hours: request.includeExtendedHours }),
      credential_id: request.credentialId,
      limit: pageSize,
    };
    const node: WorkflowNode = {
      id: `broker:${request.provider}:get_candle:${request.symbol}`,
      name: request.provider,
      node_type: "main",
      category: "Broker",
      subCategory: request.provider,
      values: input,
    };
    const metrics = context.historicalFetch;
    if (metrics) metrics.brokerCalls++;
    const result = await this.brokerExecutor.execute(node, input, {
      userId: context.userId,
      workflowId: context.workflowId || "backtest-init",
      runId: context.runId || context.workflowSessionId || `backtest-${Date.now()}`,
      abortSignal: context.abortSignal,
      historicalFetch: metrics,
    }, alpacaHistory);
    alpacaHistory?.check();
    context.abortSignal?.throwIfAborted();
    if (result.status !== "success") {
      throw new NodeResultError({ ...result,
        error: `Historical data request failed (provider=${request.provider}, symbol=${request.symbol}, interval=${request.interval}, range=${input.start}..${input.end}): ${result.error}`,
      });
    }
    if (result.data?.pagination_complete === false || result.data?.has_more === true) {
      if (alpacaHistory) throw alpacaHistoryError("HISTORICAL_PAGINATION_INCOMPLETE", "incomplete_chain",
        "Alpaca historical data ended with an unfinished continuation chain.");
      throw new NodeResultError({ ...result, status: "error", data: null,
        error: `Historical data pagination is incomplete (provider=${request.provider}, symbol=${request.symbol}). Increase Page Size or reduce the requested range before running the backtest.`,
      });
    }
    if (alpacaHistory) {
      try {
        if (result.data?.pagination_complete !== true || !Array.isArray(result.data.BarSeries)) {
          throw new Error("Incomplete Alpaca series");
        }
        return extractHistoricalCandles(result.data, {
          symbol: request.symbol, timeframe: request.interval, assetType: request.assetType,
        }).bars;
      } catch {
        throw alpacaHistoryError("HISTORICAL_PAGINATION_INVALID", "invalid_series",
          "Alpaca historical data did not contain a complete matching series.");
      }
    }
    const bars = result.data?.BarSeries?.[0]?.bars;
    return Array.isArray(bars) ? bars : [];
  }

  async fetchPreviousBars(
    request: PreviousBarsRequest,
    context: HistoricalDataContext,
  ): Promise<HistoricalBar[]> {
    const count = Math.max(0, Math.floor(request.count));
    if (count === 0) return [];
    const boundary = new Date(request.endExclusive).getTime();
    if (!Number.isFinite(boundary)) throw new Error(`Invalid endExclusive: ${request.endExclusive}`);

    let lookbackMs = initialLookbackMs(request);
    let eligible: HistoricalBar[] = [];
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const bars = await this.fetchRange(
          { ...request, start: new Date(boundary - lookbackMs), end: new Date(boundary) },
          context,
        );
        eligible = bars.filter((bar) => historicalBarTimestamp(bar) < boundary);
        if (eligible.length >= count) return eligible.slice(-count);
      } catch (error) {
        const message = `Previous-bars request failed (provider=${request.provider}, symbol=${request.symbol}, interval=${request.interval}, range=${new Date(boundary - lookbackMs).toISOString()}..${new Date(boundary).toISOString()}, attempt=${attempt}/${MAX_ATTEMPTS}): ${error instanceof Error ? error.message : String(error)}`;
        throw error instanceof NodeResultError ? new NodeResultError({ ...error.result, error: message }) : new Error(message);
      }
      lookbackMs *= 2;
    }
    console.warn(`[HistoricalDataService] Only ${eligible.length}/${count} pre-start bars available for ${request.symbol}`);
    return eligible.slice(-count);
  }
}
