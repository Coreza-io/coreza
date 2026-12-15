/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

// src/services/IndicatorService.ts

import { EMA, SMA, MACD, BollingerBands } from "trading-signals";
import { ADX, Stochastic, IchimokuCloud } from "technicalindicators";
import Big from "big.js";
import { createError } from "../../middleware/errorHandler";
import { NodeResult } from "../../contracts/nodeResult";
import {
  createSuccessOutput,
  createErrorOutput,
} from "../../utils/nodeResultHelpers";

export interface IndicatorInput {
  prices?: any;
  candle_data?: any;
  symbol?: string;
  period?: string | number;
  window?: String;
  fastPeriod?: String;
  slowPeriod?: String;
  signalPeriod?: String;
  stdDev?: String;
  k_period?: String;
  d_period?: String;
  conversion_period?: String;
  base_period?: String;
  leading_span_b_period?: String;
  displacement?: String;
  session_type?: string;
  custom_start_time?: string;
  method?: string;
  lookback_period?: string;
  sensitivity?: string;
  num_levels?: string;
  short_period?: String;
  long_period?: String;
  type?: string;
  [key: string]: any;
}

export type IndicatorResult = NodeResult<unknown>;

export function withIndicatorSeries(
  result: IndicatorResult,
  { symbol, timeframe }: Record<string, unknown>,
): IndicatorResult {
  if (result.status !== "success" || !isUnknownRecord(result.data)) return result;
  return {
    ...result,
    data: {
      ...result.data,
      ...(typeof symbol === "string" && symbol.trim() ? { symbol } : {}),
      ...(typeof timeframe === "string" && timeframe.trim() ? { timeframe } : {}),
    },
  };
}

export type IndicatorValue = number | Record<string, unknown>;

export interface IndicatorOutput {
  IsReady: boolean;
  SampleCount: number;
  Current: IndicatorValue;
  Previous: IndicatorValue;
  currentValue: IndicatorValue;
  previousValue: IndicatorValue;
  TrueRange?: number;
}

const OUTPUT_CHANNELS: Record<string, readonly string[]> = {
  macd: ["macd", "signal", "histogram"],
  bollinger: ["upper", "middle", "lower"],
  "bollinger bands": ["upper", "middle", "lower"],
  adx: ["adx", "pdi", "mdi"],
  stochastic: ["k", "d"],
  ichimoku: ["conversion", "base", "spanA", "spanB"],
};

function outputValue(indicatorType: string, value: unknown): IndicatorValue {
  const type = indicatorType.trim().toLowerCase();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (isUnknownRecord(value)) {
    if (type === "ichimoku") {
      return {
        conversion: Number(value.conversion ?? value.tenkan) || 0,
        base: Number(value.base ?? value.kijun) || 0,
        spanA: Number(value.spanA ?? value.senkouA) || 0,
        spanB: Number(value.spanB ?? value.senkouB) || 0,
      };
    }
    if (type === "obv") return Number(value.obv) || 0;
    if (type === "vwap") return Number(value.vwap) || 0;
    if (type === "volume-oscillator" || type === "volumeoscillator") {
      return Number(value.oscillator ?? value.value) || 0;
    }
    return value;
  }
  if (
    type === "support-resistance" ||
    type === "support & resistance" ||
    type === "supportresistance"
  ) {
    return { resistance: [], support: [] };
  }
  const channels = OUTPUT_CHANNELS[type];
  return channels ? Object.fromEntries(channels.map((key) => [key, 0])) : 0;
}

export function toIndicatorOutput(
  indicatorType: string,
  state: {
    currentValue?: unknown;
    previousValue?: unknown;
    isReady?: boolean;
    observedBars?: number;
    internalState?: Record<string, unknown>;
  },
): IndicatorOutput {
  const Current = outputValue(indicatorType, state.currentValue);
  const Previous = outputValue(indicatorType, state.previousValue);
  const output: IndicatorOutput = {
    IsReady: state.isReady === true,
    SampleCount: Math.max(0, Math.trunc(Number(state.observedBars) || 0)),
    Current,
    Previous,
    currentValue: Current,
    previousValue: Previous,
  };
  if (indicatorType.trim().toLowerCase() === "atr") {
    const value = state.internalState?.trueRange;
    output.TrueRange = typeof value === "number" && Number.isFinite(value) ? value : 0;
  }
  return output;
}

export interface IncrementalWarmupResult {
  internalState: Record<string, any>;
  value: number | Record<string, any> | null;
  lastBarTime: string;
  acceptedCount?: number;
  previousValue?: number | Record<string, any> | null;
}

export interface IncrementalUpdateResult {
  value: number | Record<string, any> | null;
  internalState: Record<string, any>;
  accepted?: boolean;
}

export interface IncrementalUpdater {
  warmUp: (bars: any[]) => IncrementalWarmupResult;
  update: (state: Record<string, any>, bar: any) => IncrementalUpdateResult;
}

// Helper to parse JSON string arrays
function parseArray<T>(raw: any, fieldName: string): T[] {
  if (raw == null) throw createError(`${fieldName} is required`, 400);
  let arr: any;
  if (typeof raw === "string") {
    try {
      arr = JSON.parse(raw);
    } catch {
      throw createError(`Invalid JSON in ${fieldName}`, 400);
    }
  } else {
    arr = raw;
  }
  if (!Array.isArray(arr))
    throw createError(`${fieldName} must be an array`, 400);
  return arr;
}

// Helper to extract close prices (supports raw numbers or candle objects)
function extractPrices(rawPrices: any, rawCandles: any): number[] {
  const dataField = rawPrices != null ? "prices" : "candle_data";
  const raw = rawPrices != null ? rawPrices : rawCandles;
  const arr = parseArray<any>(raw, dataField);
  const values: number[] = arr
    .map((item) => {
      if (typeof item === "object") {
        const val = item.c ?? item.close;
        return Number(val);
      }
      return Number(item);
    })
    .filter((v) => Number.isFinite(v));
  if (values.length === 0)
    throw createError("No valid numeric prices found", 400);
  return values;
}

// Helper to normalize Big.js instances (and any other value) to plain number
function toNumber(raw: any): number {
  if (raw instanceof Big) {
    return parseFloat(raw.toString());
  }
  return Number(raw);
}

function asClose(bar: any): number {
  return Number(bar?.close);
}

function asHigh(bar: any): number {
  return Number(bar?.high);
}

function asLow(bar: any): number {
  return Number(bar?.low);
}

function asVolume(bar: any): number {
  return Number(bar?.volume ?? 0);
}

function asBarTime(bar: any): string {
  return String(bar?.time ?? bar?.t ?? bar?.timestamp ?? "");
}

export function normalizeIndicatorTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim() === "") return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export const RSI_ALGORITHM = "wilder/v2";

interface RsiState extends Record<string, unknown> {
  period: number;
  avgGain: number;
  avgLoss: number;
  prevClose: number | null;
  count: number;
  algorithm: typeof RSI_ALGORITHM;
}

function createRsiState(period: number): RsiState {
  if (!Number.isSafeInteger(period) || period < 1) {
    throw createError("period/window must be a positive integer", 400);
  }
  return { period, avgGain: 0, avgLoss: 0, prevClose: null, count: 0, algorithm: RSI_ALGORITHM };
}

function updateRsi(state: RsiState, close: number): number | null {
  const { period, prevClose } = state;
  if (prevClose === null) {
    state.prevClose = close;
    return null;
  }

  const count = state.count + 1;
  const change = close - prevClose;
  const gain = Math.max(change, 0);
  const loss = Math.max(-change, 0);
  // Before the seed frontier these fields hold sums. Normalize once, then
  // advance the Wilder averages for every subsequent close.
  const weight = count <= period ? 1 : period - 1;
  const divisor = count < period ? 1 : period;
  const avgGain = (state.avgGain * weight + gain) / divisor;
  const avgLoss = (state.avgLoss * weight + loss) / divisor;
  if (!Number.isFinite(avgGain) || !Number.isFinite(avgLoss)) {
    throw createError("RSI change exceeds the numeric range", 400);
  }
  state.prevClose = close;
  state.count = count;
  state.avgGain = avgGain;
  state.avgLoss = avgLoss;
  if (count < period) return null;
  return avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
}

function rsiClose(bar: { close?: unknown; c?: unknown } | null | undefined): number {
  const value = bar?.close ?? bar?.c;
  return typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
}

type AtrSmoothing = "wilders" | "simple";

interface AtrState extends Record<string, unknown> {
  period: number;
  smoothing: AtrSmoothing;
  prevClose: number | null;
  count: number;
  trSum: number;
  trWindow: number[];
  atr: number;
  previousAtr: number;
  trueRange: number;
  lastValue: number;
}

interface AtrBar {
  high: number;
  low: number;
  close: number;
}

function parseAtrPeriod(value: unknown): number {
  const period = Number(value);
  if (!Number.isInteger(period) || period <= 0) {
    throw createError("period is required and must be a positive integer", 400);
  }
  return period;
}

function parseAtrSmoothing(value: unknown): AtrSmoothing {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (!normalized || normalized === "wilder" || normalized === "wilders") {
    return "wilders";
  }
  if (normalized === "simple" || normalized === "sma") return "simple";
  throw createError(
    "smoothing must be one of: wilders (wilder) or simple (sma)",
    400,
  );
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseAtrBar(bar: unknown): AtrBar | null {
  if (!isUnknownRecord(bar)) return null;

  const raw = [bar.h ?? bar.high, bar.l ?? bar.low, bar.c ?? bar.close];
  if (
    raw.some(
      (value) =>
        value === null || value === "" || typeof value === "boolean",
    )
  )
    return null;
  const [high, low, close] = raw.map(Number);
  return [high, low, close].every(Number.isFinite) &&
    high >= low &&
    close >= low &&
    close <= high
    ? { high, low, close }
    : null;
}

function isAtrState(state: Record<string, unknown>): state is AtrState {
  return (
    typeof state.period === "number" &&
    Number.isInteger(state.period) &&
    state.period > 0 &&
    (state.smoothing === "wilders" || state.smoothing === "simple") &&
    typeof state.count === "number" &&
    Number.isInteger(state.count) &&
    state.count >= 0 &&
    typeof state.trSum === "number" &&
    Number.isFinite(state.trSum) &&
    Array.isArray(state.trWindow) &&
    state.trWindow.every(
      (value) => typeof value === "number" && Number.isFinite(value),
    ) &&
    (state.prevClose === null ||
      (typeof state.prevClose === "number" &&
        Number.isFinite(state.prevClose))) &&
    typeof state.atr === "number" && Number.isFinite(state.atr) &&
    typeof state.previousAtr === "number" &&
    Number.isFinite(state.previousAtr) &&
    typeof state.trueRange === "number" &&
    Number.isFinite(state.trueRange) &&
    typeof state.lastValue === "number" && Number.isFinite(state.lastValue)
  );
}

function migrateAtrState(state: Record<string, unknown>): void {
  if (state.smoothing === undefined) {
    state.smoothing = "wilders";
    state.trWindow = [];
  }
  state.atr ??= 0;
  state.previousAtr ??= 0;
  state.trueRange ??= 0;
  state.lastValue ??= 0;
}

function trueRange(high: number, low: number, prevClose: number | null): number {
  if (prevClose === null || !Number.isFinite(prevClose)) return high - low;
  return Math.max(
    high - low,
    Math.abs(high - prevClose),
    Math.abs(low - prevClose),
  );
}

function updateAtrState(state: AtrState, bar: unknown): IncrementalUpdateResult {
  const candle = parseAtrBar(bar);
  if (!candle) {
    return { value: state.lastValue, internalState: state, accepted: false };
  }
  const { high, low, close } = candle;

  const tr = trueRange(high, low, state.prevClose);
  const previousAtr = state.count === 0 ? 0 : state.atr;

  if (state.smoothing === "simple") {
    state.trWindow.push(tr);
    state.trSum += tr;
    state.count += 1;
    if (state.trWindow.length > state.period) {
      const removed = state.trWindow.shift();
      if (removed !== undefined) state.trSum -= removed;
    }
    state.atr = state.trSum / state.trWindow.length;
  } else {
    // Unlike ADX, ATR treats the first bar's high-low range as observation one.
    if (state.count < state.period) {
      state.trSum += tr;
      state.count += 1;
      state.atr = state.trSum / state.count;
    } else {
      const previousAtr = state.atr ?? state.trSum / state.period;
      state.atr = (previousAtr * (state.period - 1) + tr) / state.period;
      state.count += 1;
    }
  }

  state.previousAtr = previousAtr;
  state.trueRange = tr;
  state.prevClose = close;
  state.lastValue = state.atr;
  return { value: state.lastValue, internalState: state, accepted: true };
}

function createAtrState(period: number, smoothing: AtrSmoothing): AtrState {
  return {
    period,
    smoothing,
    prevClose: null,
    count: 0,
    trSum: 0,
    trWindow: [],
    atr: 0,
    previousAtr: 0,
    trueRange: 0,
    lastValue: 0,
  };
}

function computeATRSeries(
  bars: unknown[],
  period: number,
  smoothing: AtrSmoothing,
): number[] {
  const state = createAtrState(period, smoothing);
  return bars.map((bar) => Number(updateAtrState(state, bar).value));
}

function clampWindow(window: number[], size: number): number[] {
  if (window.length > size) window.shift();
  return window;
}



function roundTo(value: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundSupportResistanceLevels(levels: { resistance: number[]; support: number[]; pivot?: number }) {
  return {
    ...levels,
    resistance: levels.resistance.map((value) => roundTo(value)),
    support: levels.support.map((value) => roundTo(value)),
    ...(Number.isFinite(levels.pivot) ? { pivot: roundTo(levels.pivot as number) } : {}),
  };
}

function calculatePivotLevels(high: number, low: number, close: number, numLevels: number) {
  const PP = (high + low + close) / 3;
  const levels = { pivot: PP, resistance: [] as number[], support: [] as number[] };
  if (numLevels >= 1) { levels.resistance.push(2 * PP - low); levels.support.push(2 * PP - high); }
  if (numLevels >= 2) { levels.resistance.push(PP + (high - low)); levels.support.push(PP - (high - low)); }
  if (numLevels >= 3) { levels.resistance.push(high + 2 * (PP - low)); levels.support.push(low - 2 * (high - PP)); }
  return levels;
}

function clusterLevels(prices: number[], sensitivity: number, numLevels: number): number[] {
  if (!prices.length) return [];
  const sorted = [...prices].sort((a, b) => a - b);
  const clusters: number[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const last = clusters[clusters.length - 1];
    const lastPrice = last[last.length - 1];
    if (Math.abs(sorted[i] - lastPrice) / lastPrice <= sensitivity) last.push(sorted[i]);
    else clusters.push([sorted[i]]);
  }
  return clusters.sort((a, b) => b.length - a.length).slice(0, numLevels).map((c) => c.reduce((sum, p) => sum + p, 0) / c.length).sort((a, b) => b - a);
}


function pickExtremeLevels(
  prices: number[],
  numLevels: number,
  sensitivity: number,
  direction: "desc" | "asc",
): number[] {
  if (!prices.length) return [];

  const sorted = [...prices].sort(
    direction === "desc" ? (a, b) => b - a : (a, b) => a - b,
  );
  const picked: number[] = [];

  for (const price of sorted) {
    if (picked.length >= numLevels) break;
    const tooClose = picked.some((existing) => Math.abs(price - existing) / existing <= sensitivity);
    if (!tooClose) picked.push(price);
  }

  return picked;
}

function clampLevelsToClose(
  levels: { resistance: number[]; support: number[]; pivot?: number },
  close: number,
): { resistance: number[]; support: number[]; pivot?: number } {
  if (!Number.isFinite(close)) return levels;

  return {
    ...levels,
    resistance: levels.resistance.filter((value) => value >= close),
    support: levels.support.filter((value) => value <= close),
  };
}

const INDICATOR_CONTEXT = { category: "indicators" };

export class IndicatorService {
  static createIncrementalUpdater(
    indicatorType: string,
    params: Record<string, any>,
  ): IncrementalUpdater {
    const type = indicatorType.toLowerCase();
    switch (type) {
      case "atr": {
        const period = parseAtrPeriod(params.period);
        const smoothing = parseAtrSmoothing(
          params.smoothing ??
            params.smoothing_method ??
            params.moving_average_type,
        );
        return {
          warmUp: (bars) => {
            if (bars.some((bar) => parseAtrBar(bar) === null)) {
              throw createError("Invalid numeric value in candles", 400);
            }
            const state = createAtrState(period, smoothing);
            let value = 0;
            for (const bar of bars) {
              value = Number(updateAtrState(state, bar).value);
            }
            return {
              internalState: state,
              value,
              previousValue: state.previousAtr,
              acceptedCount: state.count,
              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            migrateAtrState(state);
            if (!isAtrState(state)) {
              throw createError("Invalid ATR indicator state", 500);
            }
            return updateAtrState(state, bar);
          },
        };
      }
      case "ema": {
        const period = Number(params.window ?? params.period);
        if (!Number.isFinite(period) || period <= 0) {
          throw createError("period/window must be a positive number", 400);
        }
        const multiplier = 2 / (period + 1);

        return {
          warmUp: (bars) => {
            let prevEma: number | null = null;
            let previousValue: number | null = null;
            let lastBarTime = "";
            let acceptedCount = 0;
            for (const bar of bars) {
              const close = asClose(bar);
              if (!Number.isFinite(close)) continue;
              previousValue = prevEma;
              prevEma = prevEma === null ? close : close * multiplier + prevEma * (1 - multiplier);
              lastBarTime = asBarTime(bar);
              acceptedCount++;
            }
            return {
              internalState: { prevEma, multiplier, period },
              value: prevEma, previousValue, acceptedCount, lastBarTime,
            };
          },
          update: (state, bar) => {
            const close = asClose(bar);
            if (!Number.isFinite(close)) return { value: null, internalState: state, accepted: false };
            const ema = Number.isFinite(state.prevEma)
              ? close * state.multiplier + state.prevEma * (1 - state.multiplier)
              : close;
            state.prevEma = ema;
            return {
              value: ema,
              internalState: state,
            };
          },
        };
      }
      case "sma": {
        const period = Number(params.period ?? params.window);
        if (!Number.isFinite(period) || period <= 0) {
          throw createError("period/window must be a positive number", 400);
        }
        return {
          warmUp: (bars) => {
            const closes = bars.map(asClose).filter(Number.isFinite);
            const window = closes.slice(-period);
            const runningSum = window.reduce((a, b) => a + b, 0);
            const value = window.length === period ? runningSum / period : null;
            return {
              internalState: { window, period, runningSum },
              value,

              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            const close = asClose(bar);
            state.window = state.window || [];
            state.window.push(close);

            if (!Number.isFinite(state.runningSum)) {
              state.runningSum = state.window.reduce(
                (sum: number, value: number) => sum + value,
                0,
              );
            } else {
              state.runningSum += close;
            }

            if (state.window.length > state.period) {
              state.runningSum -= state.window.shift() as number;
            }

            const value =
              state.window.length === state.period
                ? state.runningSum / state.period
                : null;
            return {
              value,
              internalState: state,
            };
          },
        };
      }
      case "rsi": {
        const period = Number(params.period ?? params.window);
        return {
          warmUp: (bars) => {
            const state = createRsiState(period);
            let value: number | null = null;
            let previousValue: number | null = null;
            let lastBarTime = "";
            let lastTimestamp: number | null = null;
            let acceptedCount = 0;
            for (const bar of bars) {
              const close = rsiClose(bar);
              if (!Number.isFinite(close)) continue;
              const barTime = asBarTime(bar);
              const timestamp = normalizeIndicatorTimestamp(barTime);
              if (timestamp !== null && lastTimestamp !== null && timestamp <= lastTimestamp) continue;
              previousValue = value;
              value = updateRsi(state, close);
              lastBarTime = barTime;
              lastTimestamp = timestamp;
              acceptedCount++;
            }
            return { internalState: state, value, previousValue, lastBarTime, acceptedCount };
          },
          update: (state, bar) => {
            if (state.algorithm !== RSI_ALGORITHM) {
              throw createError("RSI state requires a fresh historical warmup", 409);
            }
            const close = rsiClose(bar);
            if (!Number.isFinite(close)) return { value: null, internalState: state, accepted: false };
            return { value: updateRsi(state as RsiState, close), internalState: state };
          },
        };
      }
      case "macd": {
        const shortPeriod = Number(params.fastPeriod);
        const longPeriod = Number(params.slowPeriod);
        const signalPeriod = Number(params.signalPeriod);
        if (
          [shortPeriod, longPeriod, signalPeriod].some(
            (value) => !Number.isFinite(value) || value <= 0,
          )
        ) {
          throw createError(
            "fastPeriod/slowPeriod/signalPeriod must be positive",
            400,
          );
        }
        const shortMult = 2 / (shortPeriod + 1);
        const longMult = 2 / (longPeriod + 1);
        const signalMult = 2 / (signalPeriod + 1);
        return {
          warmUp: (bars) => {
            let shortEma: number | null = null;
            let longEma: number | null = null;
            let signalEma: number | null = null;
            let value: Record<string, number> | null = null;
            for (const bar of bars) {
              const close = asClose(bar);
              shortEma =
                shortEma == null
                  ? close
                  : close * shortMult + shortEma * (1 - shortMult);
              longEma =
                longEma == null
                  ? close
                  : close * longMult + longEma * (1 - longMult);
              const macd = shortEma - longEma;
              signalEma =
                signalEma == null
                  ? macd
                  : macd * signalMult + signalEma * (1 - signalMult);
              value = { macd, signal: signalEma, histogram: macd - signalEma };
            }
            return {
              internalState: {
                shortEma,
                longEma,
                signalEma,
                shortMult,
                longMult,
                signalMult,
              },
              value,

              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            const close = asClose(bar);
            if (
              !Number.isFinite(state.shortEma) ||
              !Number.isFinite(state.longEma) ||
              !Number.isFinite(state.signalEma)
            ) {
              state.shortEma = close;
              state.longEma = close;
              state.signalEma = 0;
              return {
                value: { macd: 0, signal: 0, histogram: 0 },
                internalState: state,
              };
            }
            const shortEma =
              close * state.shortMult + state.shortEma * (1 - state.shortMult);
            const longEma =
              close * state.longMult + state.longEma * (1 - state.longMult);
            const macd = shortEma - longEma;
            const signalEma =
              macd * state.signalMult +
              state.signalEma * (1 - state.signalMult);

            state.shortEma = shortEma;
            state.longEma = longEma;
            state.signalEma = signalEma;
            return {
              value: { macd, signal: signalEma, histogram: macd - signalEma },
              internalState: state,
            };
          },
        };
      }
      case "bollinger bands": {
        const period = Number(params.period);
        const stdDev = Number(params.stdDev ?? params.std_dev_multiplier);
        if (!Number.isFinite(period) || period <= 0) {
          throw createError(
            "period is required and must be a positive number",
            400,
          );
        }
        if (!Number.isFinite(stdDev) || stdDev <= 0) {
          throw createError(
            "stdDev/std_dev_multiplier is required and must be a positive number",
            400,
          );
        }
        return {
          warmUp: (bars) => {
            const closes = bars.map(asClose).filter(Number.isFinite);
            const window = closes.slice(-period);
            const runningSum = window.reduce((sum, close) => sum + close, 0);
            const runningSumSquares = window.reduce(
              (sum, close) => sum + close * close,
              0,
            );

            let value: Record<string, number> | null = null;
            if (window.length === period) {
              const middle = runningSum / period;
              const variance = Math.max(
                runningSumSquares / period - middle * middle,
                0,
              );
              const stdev = Math.sqrt(variance);
              value = {
                upper: middle + stdev * stdDev,
                middle,
                lower: middle - stdev * stdDev,
              };
            }

            return {
              internalState: {
                window,
                period,
                stdDev,
                runningSum,
                runningSumSquares,
              },
              value,
              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            const close = asClose(bar);
            state.window = state.window || [];
            state.window.push(close);

            if (!Number.isFinite(state.runningSum)) {
              state.runningSum = state.window.reduce(
                (sum: number, value: number) => sum + value,
                0,
              );
            } else {
              state.runningSum += close;
            }

            if (!Number.isFinite(state.runningSumSquares)) {
              state.runningSumSquares = state.window.reduce(
                (sum: number, value: number) => sum + value * value,
                0,
              );
            } else {
              state.runningSumSquares += close * close;
            }

            if (state.window.length > state.period) {
              const removed = state.window.shift() as number;
              state.runningSum -= removed;
              state.runningSumSquares -= removed * removed;
            }

            let value: Record<string, number> | null = null;
            if (state.window.length === state.period) {
              const middle = state.runningSum / state.period;
              const variance = Math.max(
                state.runningSumSquares / state.period - middle * middle,
                0,
              );
              const stdev = Math.sqrt(variance);
              value = {
                upper: middle + stdev * state.stdDev,
                middle,
                lower: middle - stdev * state.stdDev,
              };
            }

            return {
              value,
              internalState: state,
            };
          },
        };
      }
      case "obv": {
        return {
          warmUp: (bars) => {
            let obv = 0;
            let previousValue = 0;
            let prevClose: number | null = null;
            for (const bar of bars) {
              previousValue = obv;
              const close = asClose(bar);
              const volume = asVolume(bar);
              if (prevClose == null) obv = volume;
              else
                obv +=
                  close > prevClose ? volume : close < prevClose ? -volume : 0;
              prevClose = close;
            }
            return {
              internalState: { obv, prevClose },
              value: obv,
              previousValue,
              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            const close = asClose(bar);
            const volume = asVolume(bar);
            const obv = state.prevClose === null ? volume :
              state.obv + (close > state.prevClose ? volume : close < state.prevClose ? -volume : 0);

            state.obv = obv;
            state.prevClose = close;
            return {
              value: obv,
              internalState: state,
            };
          },
        };
      }
      case "vwap": {
        const sessionType = params.session_type || "daily";
        return {
          warmUp: (bars) => {
            let cumTPV = 0;
            let cumVol = 0;
            let prevDate: Date | null = null;
            let value: number | null = null;
            for (const bar of bars) {
              const date = new Date(bar.time ?? bar.t ?? bar.timestamp);
              if (prevDate) {
                const reset =
                  sessionType === "daily"
                    ? date.getUTCDate() !== prevDate.getUTCDate() ||
                      date.getUTCMonth() !== prevDate.getUTCMonth() ||
                      date.getUTCFullYear() !== prevDate.getUTCFullYear()
                    : false;
                if (reset) {
                  cumTPV = 0;
                  cumVol = 0;
                }
              }
              const tp = (asHigh(bar) + asLow(bar) + asClose(bar)) / 3;
              const vol = asVolume(bar);
              cumTPV += tp * vol;
              cumVol += vol;
              value = cumVol > 0 ? cumTPV / cumVol : tp;
              prevDate = date;
            }
            return {
              internalState: {
                cumTPV,
                cumVol,
                prevTime: prevDate?.toISOString() || null,
                sessionType,
              },
              value,

              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            let { cumTPV, cumVol } = state;
            const date = new Date(bar.time ?? bar.t ?? bar.timestamp);
            const prevDate = state.prevTime ? new Date(state.prevTime) : null;
            const reset =
              prevDate && state.sessionType === "daily"
                ? date.getUTCDate() !== prevDate.getUTCDate() ||
                  date.getUTCMonth() !== prevDate.getUTCMonth() ||
                  date.getUTCFullYear() !== prevDate.getUTCFullYear()
                : false;
            if (reset) {
              cumTPV = 0;
              cumVol = 0;
            }
            const tp = (asHigh(bar) + asLow(bar) + asClose(bar)) / 3;
            const vol = asVolume(bar);
            cumTPV += tp * vol;
            cumVol += vol;
            const value = cumVol > 0 ? cumTPV / cumVol : tp;

            state.cumTPV = cumTPV;
            state.cumVol = cumVol;
            state.prevTime = date.toISOString();
            return {
              value,
              internalState: state,
            };
          },
        };
      }
      case "volume-oscillator":
      case "volumeoscillator": {
        const shortPeriod = Number(params.short_period);
        const longPeriod = Number(params.long_period);
        const outputType = params.type;

        if (
          !Number.isFinite(shortPeriod) ||
          !Number.isFinite(longPeriod) ||
          shortPeriod <= 0 ||
          longPeriod <= 0
        ) {
          throw createError("Invalid periods", 400);
        }

        if (shortPeriod >= longPeriod) {
          throw createError("short_period must be less than long_period", 400);
        }

        return {
          warmUp: (bars) => {
            const shortMult = 2 / (shortPeriod + 1);
            const longMult = 2 / (longPeriod + 1);
            let shortEma = 0;
            let longEma = 0;
            let count = 0;

            for (const bar of bars) {
              const volume = asVolume(bar);
              if (!Number.isFinite(volume) || volume < 0) continue;

              if (count === 0) {
                shortEma = volume;
                longEma = volume;
              } else {
                shortEma = volume * shortMult + shortEma * (1 - shortMult);
                longEma = volume * longMult + longEma * (1 - longMult);
              }
              count += 1;
            }

            const value =
              count >= longPeriod
                ? outputType === "percentage"
                  ? longEma === 0
                    ? 0
                    : ((shortEma - longEma) / longEma) * 100
                  : shortEma - longEma
                : null;

            return {
              internalState: {
                shortEma,
                longEma,
                shortMult,
                longMult,
                shortPeriod,
                longPeriod,
                outputType,
                count,
              },
              value,

              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            const volume = asVolume(bar);
            if (!Number.isFinite(volume) || volume < 0) {
              return {
                value: null,
                internalState: state,
              };
            }

            if (
              !Number.isFinite(state.shortMult) ||
              !Number.isFinite(state.longMult)
            ) {
              const shortMult = 2 / (state.shortPeriod + 1);
              const longMult = 2 / (state.longPeriod + 1);
              state.shortMult = shortMult;
              state.longMult = longMult;
              state.shortEma = Number.isFinite(state.shortEma)
                ? state.shortEma
                : volume;
              state.longEma = Number.isFinite(state.longEma)
                ? state.longEma
                : volume;
              state.count = Number.isFinite(state.count) ? state.count : 0;
            }

            const shortEma =
              volume * state.shortMult + state.shortEma * (1 - state.shortMult);
            const longEma =
              volume * state.longMult + state.longEma * (1 - state.longMult);
            const count = Number(state.count || 0) + 1;
            const value =
              count >= state.longPeriod
                ? state.outputType === "percentage"
                  ? longEma === 0
                    ? 0
                    : ((shortEma - longEma) / longEma) * 100
                  : shortEma - longEma
                : null;

            state.shortEma = shortEma;
            state.longEma = longEma;
            state.count = count;
            return {
              value,
              internalState: state,
            };
          },
        };
      }

      case "ichimoku": {
        const conversionPeriod = Number(params.conversion_period);
        const basePeriod = Number(params.base_period);
        const spanPeriod = Number(params.leading_span_b_period);
        const displacement = Number(params.displacement);
        if (
          [conversionPeriod, basePeriod, spanPeriod, displacement].some(
            (v) => !Number.isFinite(v) || v <= 0,
          )
        ) {
          throw createError(
            "All Ichimoku periods are required and must be positive numbers",
            400,
          );
        }

        const push = (arr: number[], v: number, max: number) => {
          arr.push(v);
          if (arr.length > max) arr.shift();
        };

        const midpoint = (highs: number[], lows: number[], period: number) => {
          if (highs.length < period || lows.length < period) return null;
          const h = Math.max(...highs.slice(-period));
          const l = Math.min(...lows.slice(-period));
          return (h + l) / 2;
        };

        const compute = (state: Record<string, any>) => {
          const tenkan = midpoint(state.highWindow, state.lowWindow, state.conversionPeriod);
          const kijun = midpoint(state.highWindow, state.lowWindow, state.basePeriod);
          const spanBCurrent = midpoint(state.highWindow, state.lowWindow, state.spanPeriod);

          const spanA = tenkan != null && kijun != null ? (tenkan + kijun) / 2 : null;
          state.spanAQueue.push(spanA);
          state.spanBQueue.push(spanBCurrent);

          let senkouA: number | null = null;
          let senkouB: number | null = null;
          if (state.spanAQueue.length > state.displacement) senkouA = state.spanAQueue.shift() ?? null;
          if (state.spanBQueue.length > state.displacement) senkouB = state.spanBQueue.shift() ?? null;

          state.closeQueue.push(state.lastClose);
          let chikou: number | null = null;
          if (state.closeQueue.length > state.displacement) chikou = state.closeQueue.shift() ?? null;

          return { tenkan, kijun, senkouA, senkouB, chikou };
        };

        return {
          warmUp: (bars) => {
            const maxPeriod = Math.max(conversionPeriod, basePeriod, spanPeriod);
            const state: Record<string, any> = {
              conversionPeriod,
              basePeriod,
              spanPeriod,
              displacement,
              maxPeriod,
              highWindow: [],
              lowWindow: [],
              spanAQueue: [],
              spanBQueue: [],
              closeQueue: [],
              lastClose: null,
              lastValue: null,
            };
            let value: Record<string, any> | null = null;
            for (const bar of bars) {
              state.lastClose = asClose(bar);
              push(state.highWindow, asHigh(bar), state.maxPeriod);
              push(state.lowWindow, asLow(bar), state.maxPeriod);
              value = compute(state);
            }
            return {
              internalState: state,
              value,
              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => {
            state.highWindow = state.highWindow || [];
            state.lowWindow = state.lowWindow || [];
            state.spanAQueue = state.spanAQueue || [];
            state.spanBQueue = state.spanBQueue || [];
            state.closeQueue = state.closeQueue || [];
            state.maxPeriod = state.maxPeriod || Math.max(state.conversionPeriod, state.basePeriod, state.spanPeriod);
            state.lastClose = asClose(bar);
            push(state.highWindow, asHigh(bar), state.maxPeriod);
            push(state.lowWindow, asLow(bar), state.maxPeriod);
            return { value: compute(state), internalState: state };
          },
        };
      }
      case "support-resistance":
      case "support & resistance":
      case "supportresistance": {
        const mode = String(params.method ?? params.mode ?? "").toLowerCase();
        const numLevels = Math.min(Number(params.num_levels ?? 3), 5);
        const lookback = Number(params.lookback_period ?? 20);
        const sensitivity = Number(params.sensitivity ?? 1) / 100;

                const calc = (state: Record<string, any>) => {
          if (state.mode === "pivot") {
            if (!Number.isFinite(state.lastHigh) || !Number.isFinite(state.lastLow) || !Number.isFinite(state.lastClose)) return null;
            return roundSupportResistanceLevels(calculatePivotLevels(state.lastHigh, state.lastLow, state.lastClose, state.numLevels));
          }

          if (state.highWindow.length < state.lookback || state.lowWindow.length < state.lookback) return null;
          const highs = state.highWindow;
          const lows = state.lowWindow;

          if (state.mode === "historical") {
            return roundSupportResistanceLevels(clampLevelsToClose({
              resistance: pickExtremeLevels(highs, state.numLevels, state.sensitivity, "desc"),
              support: pickExtremeLevels(lows, state.numLevels, state.sensitivity, "asc"),
            }, state.lastClose));
          }

          const swingHighs: number[] = [];
          const swingLows: number[] = [];
          for (let i = 2; i < highs.length - 2; i++) {
            if (highs[i] > highs[i - 1] && highs[i] > highs[i - 2] && highs[i] > highs[i + 1] && highs[i] > highs[i + 2]) swingHighs.push(highs[i]);
            if (lows[i] < lows[i - 1] && lows[i] < lows[i - 2] && lows[i] < lows[i + 1] && lows[i] < lows[i + 2]) swingLows.push(lows[i]);
          }
          const levels = roundSupportResistanceLevels(clampLevelsToClose({
            resistance: clusterLevels(swingHighs, state.sensitivity, state.numLevels),
            support: clusterLevels(swingLows, state.sensitivity, state.numLevels).reverse(),
          }, state.lastClose));
          return {
            ...levels,
          };
        };

        return {
          warmUp: (bars) => {
            const state: Record<string, any> = {
              mode,
              numLevels,
              lookback,
              sensitivity,
              highWindow: [],
              lowWindow: [],
              lastHigh: null,
              lastLow: null,
              lastClose: null,
              lastValue: null,
            };
            let value: Record<string, any> | null = null;
            for (const bar of bars) {
              const high = asHigh(bar);
              const low = asLow(bar);
              const close = asClose(bar);
              if (!Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) continue;

              state.prevHigh = state.lastHigh;
              state.prevLow = state.lastLow;
              state.prevClose = state.lastClose;
              state.lastHigh = high;
              state.lastLow = low;
              state.lastClose = close;
              state.highWindow.push(state.lastHigh);
              state.lowWindow.push(state.lastLow);
              if (state.highWindow.length > state.lookback) state.highWindow.shift();
              if (state.lowWindow.length > state.lookback) state.lowWindow.shift();
              if (state.mode === "pivot" && Number.isFinite(state.prevHigh) && Number.isFinite(state.prevLow) && Number.isFinite(state.prevClose)) {
                value = roundSupportResistanceLevels(calculatePivotLevels(state.prevHigh, state.prevLow, state.prevClose, state.numLevels));
              } else {
                value = calc(state);
              }
              state.lastValue = value;
            }
            return { internalState: state, value, lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "" };
          },
          update: (state, bar) => {
            state.highWindow = state.highWindow || [];
            state.lowWindow = state.lowWindow || [];
            const high = asHigh(bar);
            const low = asLow(bar);
            const close = asClose(bar);
            if (!Number.isFinite(high) || !Number.isFinite(low) || !Number.isFinite(close)) {
              return { value: state.lastValue ?? null, internalState: state };
            }
            state.prevHigh = state.lastHigh;
            state.prevLow = state.lastLow;
            state.prevClose = state.lastClose;
            state.lastHigh = high;
            state.lastLow = low;
            state.lastClose = close;
            state.highWindow.push(state.lastHigh);
            state.lowWindow.push(state.lastLow);
            if (state.highWindow.length > state.lookback) state.highWindow.shift();
            if (state.lowWindow.length > state.lookback) state.lowWindow.shift();
            const value = state.mode === "pivot" && Number.isFinite(state.prevHigh) && Number.isFinite(state.prevLow) && Number.isFinite(state.prevClose)
              ? roundSupportResistanceLevels(calculatePivotLevels(state.prevHigh, state.prevLow, state.prevClose, state.numLevels))
              : calc(state);
            state.lastValue = value;
            return { value, internalState: state };
          },
        };
      }
      case "adx":
      case "stochastic": {
        if (type === "adx") {
          const period = Number(params.period);
          if (!Number.isFinite(period) || period <= 0) {
            throw createError("period must be a positive number", 400);
          }

          const updateAdx = (state: Record<string, any>, bar: any) => {
            const high = asHigh(bar);
            const low = asLow(bar);
            const close = asClose(bar);

            if (
              !Number.isFinite(high) ||
              !Number.isFinite(low) ||
              !Number.isFinite(close)
            ) {
              return {
                value: state.lastValue ?? null,
                internalState: state,
              };
            }

            if (
              !Number.isFinite(state.prevHigh) ||
              !Number.isFinite(state.prevLow) ||
              !Number.isFinite(state.prevClose)
            ) {
              state.prevHigh = high;
              state.prevLow = low;
              state.prevClose = close;
              return {
                value: null,
                internalState: state,
              };
            }

            const upMove = high - state.prevHigh;
            const downMove = state.prevLow - low;
            const plusDM = upMove > downMove && upMove > 0 ? upMove : 0;
            const minusDM = downMove > upMove && downMove > 0 ? downMove : 0;
            const trueRange = Math.max(
              high - low,
              Math.abs(high - state.prevClose),
              Math.abs(low - state.prevClose),
            );

            state.prevHigh = high;
            state.prevLow = low;
            state.prevClose = close;

            if (!state.smoothedReady) {
              const seedCount = Number(state.seedCount || 0) + 1;
              const trSeed = Number(state.trSeed || 0) + trueRange;
              const plusDmSeed = Number(state.plusDmSeed || 0) + plusDM;
              const minusDmSeed = Number(state.minusDmSeed || 0) + minusDM;

              if (seedCount < state.period) {
                state.seedCount = seedCount;
                state.trSeed = trSeed;
                state.plusDmSeed = plusDmSeed;
                state.minusDmSeed = minusDmSeed;
                return {
                  value: null,
                  internalState: state,
                };
              }

              const plusDI = trSeed === 0 ? 0 : (plusDmSeed / trSeed) * 100;
              const minusDI = trSeed === 0 ? 0 : (minusDmSeed / trSeed) * 100;
              const dx =
                plusDI + minusDI === 0
                  ? 0
                  : (Math.abs(plusDI - minusDI) / (plusDI + minusDI)) * 100;

              state.seedCount = seedCount;
              state.trSeed = trSeed;
              state.plusDmSeed = plusDmSeed;
              state.minusDmSeed = minusDmSeed;
              state.tr14 = trSeed;
              state.plusDm14 = plusDmSeed;
              state.minusDm14 = minusDmSeed;
              state.dxSeedSum = dx;
              state.dxSeedCount = 1;
              state.smoothedReady = true;
              return {
                value: null,
                internalState: state,
              };
            }

            const tr14 = state.tr14 - state.tr14 / state.period + trueRange;
            const plusDm14 =
              state.plusDm14 - state.plusDm14 / state.period + plusDM;
            const minusDm14 =
              state.minusDm14 - state.minusDm14 / state.period + minusDM;
            const plusDI = tr14 === 0 ? 0 : (plusDm14 / tr14) * 100;
            const minusDI = tr14 === 0 ? 0 : (minusDm14 / tr14) * 100;
            const dx =
              plusDI + minusDI === 0
                ? 0
                : (Math.abs(plusDI - minusDI) / (plusDI + minusDI)) * 100;

            const dxSeedCount = Number(state.dxSeedCount || 0);
            const dxSeedSum = Number(state.dxSeedSum || 0);

            if (!Number.isFinite(state.adx)) {
              const nextCount = dxSeedCount + 1;
              const nextSum = dxSeedSum + dx;

              if (nextCount < state.period) {
                state.tr14 = tr14;
                state.plusDm14 = plusDm14;
                state.minusDm14 = minusDm14;
                state.dxSeedCount = nextCount;
                state.dxSeedSum = nextSum;
                return {
                  value: null,
                  internalState: state,
                };
              }

              const adx = nextSum / state.period;
              const out = { adx, pdi: plusDI, mdi: minusDI };

              state.tr14 = tr14;
              state.plusDm14 = plusDm14;
              state.minusDm14 = minusDm14;
              state.dxSeedCount = nextCount;
              state.dxSeedSum = nextSum;
              state.adx = adx;
              state.lastValue = out;
              return {
                value: out,
                internalState: state,
              };
            }

            const adx = (state.adx * (state.period - 1) + dx) / state.period;
            const out = { adx, pdi: plusDI, mdi: minusDI };
            state.tr14 = tr14;
            state.plusDm14 = plusDm14;
            state.minusDm14 = minusDm14;
            state.adx = adx;
            state.lastValue = out;
            return {
              value: out,
              internalState: state,
            };
          };

          return {
            warmUp: (bars) => {
              const seedState: Record<string, any> = {
                period,

                prevHigh: null,
                prevLow: null,
                prevClose: null,
                seedCount: 0,
                trSeed: 0,
                plusDmSeed: 0,
                minusDmSeed: 0,
                tr14: 0,
                plusDm14: 0,
                minusDm14: 0,
                dxSeedSum: 0,
                dxSeedCount: 0,
                smoothedReady: false,
                adx: null,
                lastValue: null,
              };

              let state = seedState;
              let value: number | Record<string, any> | null = null;
              for (const bar of bars) {
                const result = updateAdx(state, bar);
                value = result.value;
                state = result.internalState;
              }

              return {
                internalState: state,
                value,

                lastBarTime: bars.length
                  ? asBarTime(bars[bars.length - 1])
                  : "",
              };
            },
            update: (state, bar) => updateAdx(state, bar),
          };
        }

        const period = Number(params.k_period);
        const signalPeriod = Number(params.d_period);
        if (!Number.isFinite(period) || period <= 0) {
          throw createError("k_period must be a positive number", 400);
        }
        if (!Number.isFinite(signalPeriod) || signalPeriod <= 0) {
          throw createError("d_period must be a positive number", 400);
        }

        const updateStochastic = (state: Record<string, any>, bar: any) => {
          const high = asHigh(bar);
          const low = asLow(bar);
          const close = asClose(bar);
          state.highWindow = state.highWindow || [];
          state.lowWindow = state.lowWindow || [];
          state.highWindow.push(high);
          state.lowWindow.push(low);
          clampWindow(state.highWindow, state.period);
          clampWindow(state.lowWindow, state.period);

          if (
            state.highWindow.length < state.period ||
            state.highWindow.some((v: number) => !Number.isFinite(v)) ||
            state.lowWindow.some((v: number) => !Number.isFinite(v)) ||
            !Number.isFinite(close)
          ) {
            return {
              value: null,

              internalState: state,
            };
          }

          const highestHigh = Math.max(...state.highWindow);
          const lowestLow = Math.min(...state.lowWindow);
          const k =
            highestHigh === lowestLow
              ? 0
              : ((close - lowestLow) / (highestHigh - lowestLow)) * 100;

          state.kValues = state.kValues || [];
          state.kValues.push(k);
          if (!Number.isFinite(state.kRunningSum)) {
            state.kRunningSum = state.kValues.reduce(
              (sum: number, value: number) => sum + value,
              0,
            );
          } else {
            state.kRunningSum += k;
          }
          if (state.kValues.length > state.signalPeriod) {
            state.kRunningSum -= state.kValues.shift() as number;
          }

          const d = state.kRunningSum / state.kValues.length;

          const out = { k, d };
          state.lastValue = out;
          return {
            value: out,
            internalState: state,
          };
        };

        return {
          warmUp: (bars) => {
            let state: Record<string, any> = {
              period,
              signalPeriod,
              highWindow: [],
              lowWindow: [],
              kValues: [],
              kRunningSum: 0,

              lastValue: null,
            };
            let value: number | Record<string, any> | null = null;

            for (const bar of bars) {
              const result = updateStochastic(state, bar);
              value = result.value;
              state = result.internalState;
            }

            return {
              internalState: state,
              value,

              lastBarTime: bars.length ? asBarTime(bars[bars.length - 1]) : "",
            };
          },
          update: (state, bar) => updateStochastic(state, bar),
        };
      }
      default:
        throw createError(
          `Unsupported incremental indicator: ${indicatorType}`,
          400,
        );
    }
  }

  static async calculateRSI(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const {
        prices: rawPrices,
        candle_data: rawCandles,
        period: rawPeriod,
        window: rawWindow,
      } = input;
      const prices = extractPrices(rawPrices, rawCandles);
      const state = createRsiState(Number(rawPeriod ?? rawWindow));
      const results: number[] = [];
      for (const price of prices) {
        const value = updateRsi(state, price);
        if (value !== null) results.push(value);
      }

      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "RSI",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "RSI",
      });
    }
  }

  static async calculateEMA(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const {
        prices: rawPrices,
        candle_data: rawCandles,
        window: rawPeriod,
      } = input;
      const prices = extractPrices(rawPrices, rawCandles);
      const period = Number(rawPeriod);
      if (!Number.isFinite(period) || period <= 0) {
        throw createError("period must be a positive number", 400);
      }

      const ema = new EMA(period);
      const results: number[] = [];
      for (const price of prices) {
        ema.update(price, false);
        if (ema.isStable) {
          const raw = ema.getResult();
          results.push(toNumber(raw));
        }
      }

      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "EMA",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "EMA",
      });
    }
  }

  static async calculateSMA(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const {
        prices: rawPrices,
        candle_data: rawCandles,
        period: rawPeriod,
      } = input;
      const prices = extractPrices(rawPrices, rawCandles);
      const period = Number(rawPeriod);
      if (!Number.isFinite(period) || period <= 0) {
        throw createError(
          "period is required and must be a positive number",
          400,
        );
      }

      const sma = new SMA(period);
      const results: number[] = [];
      for (const price of prices) {
        sma.update(price, false);
        if (sma.isStable) {
          const raw = sma.getResult();
          results.push(toNumber(raw));
        }
      }

      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "SMA",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "SMA",
      });
    }
  }

  static async calculateMACD(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const {
        prices: rawPrices,
        candle_data: rawCandles,
        fastPeriod: rawFast,
        slowPeriod: rawSlow,
        signalPeriod: rawSignal,
      } = input;
      const prices = extractPrices(rawPrices, rawCandles);
      const fast = Number(rawFast),
        slow = Number(rawSlow),
        signal = Number(rawSignal);
      if ([fast, slow, signal].some((v) => !Number.isFinite(v) || v <= 0)) {
        throw createError("Periods must be positive numbers", 400);
      }

      const macd = new MACD({
        indicator: EMA,
        shortInterval: fast,
        longInterval: slow,
        signalInterval: signal,
      });
      const results: { macd: number; signal: number; histogram: number }[] = [];
      for (const price of prices) {
        macd.update(price, false);
        if (macd.isStable) {
          const r = macd.getResult();
          if (!r) {
            continue;
          }
          results.push({
            macd: toNumber(r.macd),
            signal: toNumber(r.signal),
            histogram: toNumber(r.histogram),
          });
        }
      }

      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "MACD",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "MACD",
      });
    }
  }

  private static calculateVolumeOscillatorValues(
    volumes: number[],
    shortPeriod: number,
    longPeriod: number,
    outputType: string,
  ): number[] {
    if (!volumes.length) return [];

    const shortMultiplier = 2 / (shortPeriod + 1);
    const longMultiplier = 2 / (longPeriod + 1);

    let shortEMA = volumes[0];
    let longEMA = volumes[0];
    const result: number[] = [];

    for (let i = 1; i < volumes.length; i++) {
      shortEMA =
        volumes[i] * shortMultiplier + shortEMA * (1 - shortMultiplier);
      longEMA = volumes[i] * longMultiplier + longEMA * (1 - longMultiplier);

      if (i + 1 >= longPeriod) {
        result.push(
          outputType === "percentage"
            ? ((shortEMA - longEMA) / longEMA) * 100
            : shortEMA - longEMA,
        );
      }
    }

    return result;
  }

  private static calculateBollingerValues(
    prices: number[],
    period: number,
    stdDev: number,
  ): { upper: number; middle: number; lower: number; bb_width: number }[] {
    const bb = new BollingerBands(period, stdDev);
    const results: {
      upper: number;
      middle: number;
      lower: number;
      bb_width: number;
    }[] = [];

    for (const price of prices) {
      bb.update(price, false);
      if (!bb.isStable) continue;
      const r = bb.getResult();
      if (!r) continue;
      const upper = toNumber(r.upper);
      const middle = toNumber(r.middle);
      const lower = toNumber(r.lower);
      results.push({
        upper,
        middle,
        lower,
        bb_width: ((upper - lower) / middle) * 100,
      });
    }

    return results;
  }

  static async calculateBollinger(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const {
        prices: rawPrices,
        candle_data: rawCandles,
        period: rawPeriod,
        stdDev: rawStd,
        std_dev_multiplier: rawStdMult,
      } = input;
      const prices = extractPrices(rawPrices, rawCandles);
      const period = Number(rawPeriod);
      const stdDev = Number(rawStd ?? rawStdMult);
      if (!Number.isFinite(period) || period <= 0) {
        throw createError(
          "period is required and must be a positive number",
          400,
        );
      }
      if (!Number.isFinite(stdDev) || stdDev <= 0) {
        throw createError(
          "stdDev/std_dev_multiplier is required and must be a positive number",
          400,
        );
      }

      const results = this.calculateBollingerValues(prices, period, stdDev);

      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "Bollinger Bands",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Bollinger Bands",
      });
    }
  }

  static async calculateADX(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const { candle_data: rawCandles, period: rawPeriod } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");
      const period = Number(rawPeriod);
      if (!Number.isFinite(period) || period <= 0) {
        throw createError(
          "period is required and must be a positive number",
          400,
        );
      }

      const high = candles.map((c) => Number(c.h ?? c.high));
      const low = candles.map((c) => Number(c.l ?? c.low));
      const close = candles.map((c) => Number(c.c ?? c.close));
      if ([...high, ...low, ...close].some((v) => !Number.isFinite(v))) {
        throw createError("Invalid numeric value in candles", 400);
      }

      const results = ADX.calculate({ high, low, close, period });
      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "ADX",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "ADX",
      });
    }
  }

  static async calculateATR(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const candles = parseArray<unknown>(input.candle_data, "candle_data");
      const period = parseAtrPeriod(input.period);
      const smoothing = parseAtrSmoothing(
        input.smoothing ??
          input.smoothing_method ??
          input.moving_average_type,
      );
      const hasInvalidCandle = candles.some(
        (candle) => parseAtrBar(candle) === null,
      );
      if (hasInvalidCandle) {
        throw createError("Invalid numeric value in candles", 400);
      }

      const series = computeATRSeries(candles, period, smoothing);
      const warmed = this.createIncrementalUpdater("atr", {
        period,
        smoothing,
      }).warmUp(candles);
      if ((warmed.acceptedCount ?? 0) >= period &&
          (typeof warmed.value !== 'number' || !Number.isFinite(warmed.value))) {
        throw createError('ATR calculation returned an invalid value', 400);
      }
      return {
        ...createSuccessOutput(
          toIndicatorOutput("atr", {
            currentValue: warmed.value,
            previousValue: warmed.previousValue,
            isReady: (warmed.acceptedCount ?? 0) >= period,
            observedBars: warmed.acceptedCount,
            internalState: warmed.internalState,
          }),
          { ...INDICATOR_CONTEXT, nodeName: "ATR" },
        ),
        meta: { ...INDICATOR_CONTEXT, nodeName: "ATR", smoothing, series },
      };
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "ATR",
      });
    }
  }

  static async calculateStochastic(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const { candle_data: rawCandles, k_period: rawK, d_period: rawD } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");
      const periodK = Number(rawK);
      const periodD = Number(rawD);
      if (!Number.isFinite(periodK) || periodK <= 0) {
        throw createError(
          "k_period is required and must be a positive number",
          400,
        );
      }
      if (!Number.isFinite(periodD) || periodD <= 0) {
        throw createError(
          "d_period is required and must be a positive number",
          400,
        );
      }

      const high = candles.map((c) => Number(c.h ?? c.high));
      const low = candles.map((c) => Number(c.l ?? c.low));
      const close = candles.map((c) => Number(c.c ?? c.close));

      const results = Stochastic.calculate({
        high,
        low,
        close,
        period: periodK,
        signalPeriod: periodD,
      });
      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "Stochastic",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Stochastic",
      });
    }
  }

  static async calculateIchimoku(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const {
        candle_data: rawCandles,
        conversion_period: rawConv,
        base_period: rawBase,
        leading_span_b_period: rawSpan,
        displacement: rawDisp,
      } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");
      const conv = Number(rawConv);
      const base = Number(rawBase);
      const span = Number(rawSpan);
      const disp = Number(rawDisp);
      if ([conv, base, span, disp].some((v) => !Number.isFinite(v) || v <= 0)) {
        throw createError(
          "All Ichimoku periods are required and must be positive numbers",
          400,
        );
      }

      const high = candles.map((c) => Number(c.h ?? c.high));
      const low = candles.map((c) => Number(c.l ?? c.low));

      const results = IchimokuCloud.calculate({
        high,
        low,
        conversionPeriod: conv,
        basePeriod: base,
        spanPeriod: span,
        displacement: disp,
      });
      return createSuccessOutput(results, {
        ...INDICATOR_CONTEXT,
        nodeName: "Ichimoku",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Ichimoku",
      });
    }
  }

  static async calculateOBV(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const { candle_data: rawCandles } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");
      const obvValues: { timestamp: string; obv: number }[] = [];
      let obv = 0;

      candles.forEach((c, i) => {
        const close = Number(c.c ?? c.close),
          volume = Number(c.v ?? c.volume);
        if (!Number.isFinite(close) || !Number.isFinite(volume)) {
          throw createError(
            "Each candle must have numeric close and volume",
            400,
          );
        }

        if (i === 0) obv = volume;
        else {
          const prevClose = Number(candles[i - 1].c ?? candles[i - 1].close);
          obv += close > prevClose ? volume : close < prevClose ? -volume : 0;
        }
        obvValues.push({ timestamp: c.time ?? c.t ?? c.timestamp, obv });
      });

      return createSuccessOutput(obvValues, {
        ...INDICATOR_CONTEXT,
        nodeName: "OBV",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "OBV",
      });
    }
  }

  static async calculateVWAP(input: IndicatorInput): Promise<IndicatorResult> {
    try {
      const {
        candle_data: rawCandles,
        session_type = "daily",
        custom_start_time,
      } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");
      const vwapValues: {
        timestamp: string;
        vwap: number;
        sessionStart: number;
      }[] = [];
      let cumTPV = 0,
        cumVol = 0,
        sessionStartIdx = 0;

      candles.forEach((c, i) => {
        const high = Number(c.h ?? c.high),
          low = Number(c.l ?? c.low),
          close = Number(c.c ?? c.close),
          volume = Number(c.v ?? c.volume);
        if (![high, low, close, volume].every(Number.isFinite)) {
          throw createError(
            "Each candle must have numeric high, low, close, and volume",
            400,
          );
        }

        const tp = (high + low + close) / 3;
        let reset = false;
        const curr = new Date(c.time ?? c.t ?? c.timestamp);
        if (i > 0) {
          const prev = new Date(candles[i - 1].time ?? candles[i - 1].t ?? candles[i - 1].timestamp);
          if (session_type === "daily") {
            reset = curr.getDate() !== prev.getDate();
          } else if (session_type === "weekly") {
            reset =
              Math.floor(curr.getTime() / (7 * 24 * 60 * 60 * 1000)) !==
              Math.floor(prev.getTime() / (7 * 24 * 60 * 60 * 1000));
          } else if (session_type === "custom" && custom_start_time) {
            reset = curr < new Date(custom_start_time);
          }
        }
        if (reset || i === 0) {
          cumTPV = 0;
          cumVol = 0;
          sessionStartIdx = i;
        }

        cumTPV += tp * volume;
        cumVol += volume;
        const vwap = cumVol > 0 ? cumTPV / cumVol : tp;
        vwapValues.push({
          timestamp: c.time ?? c.t ?? c.timestamp,
          vwap,
          sessionStart: sessionStartIdx,
        });
      });

      return createSuccessOutput(vwapValues, {
        ...INDICATOR_CONTEXT,
        nodeName: "VWAP",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "VWAP",
      });
    }
  }

  static async calculateVolumeOscillator(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const {
        candle_data: rawCandles,
        short_period,
        long_period,
        type,
      } = input;

      const candles = parseArray<any>(rawCandles, "candle_data");
      const shortPeriod = Number(short_period);
      const longPeriod = Number(long_period);
      const outputType = type ?? "percentage";

      if (
        !Number.isFinite(shortPeriod) ||
        !Number.isFinite(longPeriod) ||
        shortPeriod <= 0 ||
        longPeriod <= 0
      ) {
        throw createError("Invalid periods", 400);
      }

      if (shortPeriod >= longPeriod) {
        throw createError("short_period must be less than long_period", 400);
      }
      if (outputType !== "percentage" && outputType !== "absolute") {
        throw createError("type must be percentage or absolute", 400);
      }

      const volumes = candles.map((c) => Number(c.v ?? c.volume));
      if (volumes.some((v) => !Number.isFinite(v) || v < 0)) {
        throw createError("Invalid volume data", 400);
      }

      const out = this.calculateVolumeOscillatorValues(
        volumes,
        shortPeriod,
        longPeriod,
        outputType,
      );

      return createSuccessOutput(out, {
        ...INDICATOR_CONTEXT,
        nodeName: "Volume Oscillator",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Volume Oscillator",
      });
    }
  }

  static async calculateSupportResistancePivot(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const { candle_data: rawCandles, num_levels } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");

      if (!num_levels) throw createError("num_levels is required", 400);
      if (candles.length === 0)
        throw createError("No candle data provided", 400);

      const lastCandle = candles[candles.length - 1];
      const high = Number(lastCandle.h ?? lastCandle.high);
      const low = Number(lastCandle.l ?? lastCandle.low);
      const close = Number(lastCandle.c ?? lastCandle.close);

      if (
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close)
      ) {
        throw createError("Invalid OHLC data in last candle", 400);
      }

      const numLevels = Math.min(Number(num_levels), 3);
      const levels = roundSupportResistanceLevels(calculatePivotLevels(high, low, close, numLevels))

      return createSuccessOutput([levels], {
        ...INDICATOR_CONTEXT,
        nodeName: "Support/Resistance Pivot",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Support/Resistance Pivot",
      });
    }
  }

  static async calculateSupportResistanceSwing(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const {
        candle_data: rawCandles,
        lookback_period,
        sensitivity,
        num_levels,
      } = input;

      const candles = parseArray<any>(rawCandles, "candle_data");

      if (!lookback_period)
        throw createError("lookback_period is required", 400);
      if (!sensitivity) throw createError("sensitivity is required", 400);
      if (!num_levels) throw createError("num_levels is required", 400);

      const lookback = Number(lookback_period);
      const sens = Number(sensitivity) / 100;
      const numLevels = Math.min(Number(num_levels), 3);

      if (candles.length < lookback) {
        throw createError(`Need at least ${lookback} candles`, 400);
      }

      const recentCandles = candles.slice(-lookback);
      const highs = recentCandles.map((c: any) => Number(c.h ?? c.high));
      const lows = recentCandles.map((c: any) => Number(c.l ?? c.low));

      const swingHighs: number[] = [];
      for (let i = 2; i < highs.length - 2; i++) {
        if (
          highs[i] > highs[i - 1] &&
          highs[i] > highs[i - 2] &&
          highs[i] > highs[i + 1] &&
          highs[i] > highs[i + 2]
        ) {
          swingHighs.push(highs[i]);
        }
      }

      const swingLows: number[] = [];
      for (let i = 2; i < lows.length - 2; i++) {
        if (
          lows[i] < lows[i - 1] &&
          lows[i] < lows[i - 2] &&
          lows[i] < lows[i + 1] &&
          lows[i] < lows[i + 2]
        ) {
          swingLows.push(lows[i]);
        }
      }

      const clusterLevels = (prices: number[]): number[] => {
        if (prices.length === 0) return [];

        prices.sort((a, b) => a - b);
        const clusters: number[][] = [[prices[0]]];

        for (let i = 1; i < prices.length; i++) {
          const lastCluster = clusters[clusters.length - 1];
          const lastPrice = lastCluster[lastCluster.length - 1];

          if (Math.abs(prices[i] - lastPrice) / lastPrice <= sens) {
            lastCluster.push(prices[i]);
          } else {
            clusters.push([prices[i]]);
          }
        }

        return clusters
          .sort((a, b) => b.length - a.length)
          .slice(0, numLevels)
          .map(
            (cluster) =>
              cluster.reduce((sum, p) => sum + p, 0) / cluster.length,
          )
          .sort((a, b) => b - a);
      };

      const lastClose = Number(recentCandles[recentCandles.length - 1]?.c ?? recentCandles[recentCandles.length - 1]?.close);
      const roundedLevels = roundSupportResistanceLevels(clampLevelsToClose({
        resistance: clusterLevels(swingHighs),
        support: clusterLevels(swingLows).reverse(),
      }, lastClose));

      const levels = {
        ...roundedLevels,
      };

      return createSuccessOutput([levels], {
        ...INDICATOR_CONTEXT,
        nodeName: "Support/Resistance Swing",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Support/Resistance Swing",
      });
    }
  }

  static async calculateSupportResistanceHistorical(
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    try {
      const { candle_data: rawCandles, lookback_period, num_levels, sensitivity } = input;
      const candles = parseArray<any>(rawCandles, "candle_data");

      if (!lookback_period)
        throw createError("lookback_period is required", 400);
      if (!num_levels) throw createError("num_levels is required", 400);

      const lookback = Number(lookback_period);
      const numLevels = Math.min(Number(num_levels), 5);

      if (candles.length < lookback) {
        throw createError(`Need at least ${lookback} candles`, 400);
      }

      const recentCandles = candles.slice(-lookback);
      const highs = recentCandles.map((c: any) => Number(c.h ?? c.high));
      const lows = recentCandles.map((c: any) => Number(c.l ?? c.low));

      const lastClose = Number(recentCandles[recentCandles.length - 1]?.c ?? recentCandles[recentCandles.length - 1]?.close);
      const sens = Number(sensitivity ?? 1) / 100;
      const levels = roundSupportResistanceLevels(clampLevelsToClose({
        resistance: pickExtremeLevels(highs, numLevels, sens, "desc"),
        support: pickExtremeLevels(lows, numLevels, sens, "asc"),
      }, lastClose));

      return createSuccessOutput([levels], {
        ...INDICATOR_CONTEXT,
        nodeName: "Support/Resistance Historical",
      });
    } catch (error) {
      return createErrorOutput(error, {
        ...INDICATOR_CONTEXT,
        nodeName: "Support/Resistance Historical",
      });
    }
  }

  static async calculate(
    indicatorType: string,
    input: IndicatorInput,
  ): Promise<IndicatorResult> {
    switch (indicatorType.toLowerCase()) {
      case "rsi":
        return this.calculateRSI(input);
      case "ema":
        return this.calculateEMA(input);
      case "sma":
        return this.calculateSMA(input);
      case "macd":
        return this.calculateMACD(input);
      case "bollinger bands":
        return this.calculateBollinger(input);
      case "adx":
        return this.calculateADX(input);
      case "atr":
        return this.calculateATR(input);
      case "stochastic":
        return this.calculateStochastic(input);
      case "ichimoku":
        return this.calculateIchimoku(input);
      case "obv":
        return this.calculateOBV(input);
      case "vwap":
        return this.calculateVWAP(input);
      case "volume-oscillator":
      case "volumeoscillator":
        return this.calculateVolumeOscillator(input);
      case "support-resistance":
      case "support & resistance":
      case "supportresistance":
        const method = input.method?.toLowerCase();
        if (!method) {
          return createErrorOutput(
            createError(
              "method is required (pivot, swing, or historical)",
              400,
            ),
            INDICATOR_CONTEXT,
          );
        }
        switch (method) {
          case "pivot":
            return this.calculateSupportResistancePivot(input);
          case "swing":
            return this.calculateSupportResistanceSwing(input);
          case "historical":
            return this.calculateSupportResistanceHistorical(input);
          default:
            return createErrorOutput(
              createError(`Unsupported S&R method: ${method}`, 400),
              INDICATOR_CONTEXT,
            );
        }
      default:
        return createErrorOutput(
          createError(`Unsupported indicator: ${indicatorType}`, 400),
          INDICATOR_CONTEXT,
        );
    }
  }
}
