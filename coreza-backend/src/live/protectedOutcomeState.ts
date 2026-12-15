import { isDeepStrictEqual } from "node:util";
import { localIndicatorType, readLocalIndicatorParams, type LocalIndicator } from "../engine/localIndicatorConfig";
import type { ConsolidatedBar, ConsolidatorState } from "../engine/consolidation/TimeBarConsolidator";
import { STATE_VERSION, requiredWarmupBars, type IndicatorState } from "../engine/indicatorStateManager";
import { RSI_ALGORITHM } from "../nodes/logic/indicators";
import { hasExactFields, isBoundedIdentityString } from "./eventIdentity";

export const PROTECTED_WINDOW_LIMIT = 32;
export const PROTECTED_WINDOW_V4_LIMIT = 500;
export const PROTECTED_EMA_PERIOD_LIMIT = 500;
export const PROTECTED_WORKFLOW_NODE_LIMIT = 9;

export type ProtectedCandle = Readonly<{
  time: number; open: number; high: number; low: number; close: number; volume: number; vwap?: number;
}>;

export type ExpandedIndicator = Exclude<LocalIndicator, "ema">;
export type ProtectedWindowBar = ProtectedCandle | ConsolidatedBar;
export type ProtectedOwnerKind = "ema" | "indicator" | "window" | "consolidator";
export type ProtectedStateSection =
  | { nodeId: string; kind: "ema"; state: IndicatorState }
  | { nodeId: string; kind: "indicator"; state: IndicatorState }
  | { nodeId: string; kind: "window"; size: number; bars: readonly ProtectedWindowBar[] }
  | { nodeId: string; kind: "empty"; ownerKind: ProtectedOwnerKind }
  | { nodeId: string; kind: "consolidator"; state: ConsolidatorState };

const OHLCV = ["open", "high", "low", "close", "volume"] as const;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value));
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
}

function isoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const ms = Date.parse(value);
  return timestamp(ms) && new Date(ms).toISOString() === value;
}

export function isProtectedCandle(value: unknown): value is ProtectedCandle {
  const fields = ["time", ...OHLCV] as const;
  if (!hasExactFields(value, fields) &&
      (!hasExactFields(value, [...fields, "vwap"]) || !finite(value.vwap))) return false;
  return timestamp(value.time) && OHLCV.every(key => finite(value[key]));
}

function candleFields(bar: ProtectedCandle) {
  return { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume,
    ...(bar.vwap !== undefined && { vwap: bar.vwap }) };
}

function isDerivedWindowBar(value: unknown): value is ConsolidatedBar {
  if (!hasExactFields(value, ["timestamp", ...OHLCV, "endTimestamp"]) ||
      !isoTimestamp(value.timestamp) || !isoTimestamp(value.endTimestamp) ||
      Date.parse(value.endTimestamp) <= Date.parse(value.timestamp) ||
      !finite(value.open) || !finite(value.high) || !finite(value.low) || !finite(value.close) || !finite(value.volume)) return false;
  return value.high >= Math.max(value.open, value.close, value.low) &&
    value.low <= Math.min(value.open, value.close) && value.volume >= 0;
}

function isEmaState(value: unknown): value is IndicatorState {
  const fields = ["version", "indicator", "params", "currentValue", "previousValue", "lastBarTime",
    "warmupCompleted", "isReady", "observedBars", "requiredWarmupBars", "internalState"] as const;
  if (!hasExactFields(value, fields) &&
      (!hasExactFields(value, [...fields, "lastWarmupTs"]) || !timestamp(value.lastWarmupTs) ||
        String(value.lastWarmupTs) !== value.lastBarTime || value.observedBars !== 1)) return false;
  const period = hasExactFields(value.params, ["period"]) ? value.params.period :
    hasExactFields(value.params, ["window"]) ? value.params.window : undefined;
  if (value.version !== STATE_VERSION || value.indicator !== "ema" || value.warmupCompleted !== value.isReady ||
      !finite(period) || !Number.isInteger(period) || period < 1 || period > PROTECTED_EMA_PERIOD_LIMIT ||
      !finite(value.currentValue) || !finite(value.previousValue) || typeof value.lastBarTime !== "string" ||
      !timestamp(Number(value.lastBarTime)) || String(Number(value.lastBarTime)) !== value.lastBarTime ||
      !finite(value.observedBars) || !Number.isSafeInteger(value.observedBars) || value.observedBars < 1 ||
      value.requiredWarmupBars !== period || value.isReady !== (value.observedBars >= period) ||
      !hasExactFields(value.internalState, ["prevEma", "multiplier", "period"])) return false;
  return value.internalState.period === period &&
    value.internalState.multiplier === 2 / (period + 1) &&
    value.internalState.prevEma === value.currentValue;
}

/** Exact updater-owned fields. Arrays and nested outputs are bounded before copying. */
function numericRecord(value: unknown, fields: readonly string[]): boolean {
  return hasExactFields(value, fields) && fields.every(key => finite(value[key]));
}

function numberArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(finite);
}

function levels(value: unknown, max: number, pivot: boolean): boolean {
  if (!hasExactFields(value, ["resistance", "support", ...(pivot ? ["pivot"] : [])]) ||
      (pivot && !finite(value.pivot))) return false;
  return Array.isArray(value.resistance) && value.resistance.length <= max && value.resistance.every(finite) &&
    Array.isArray(value.support) && value.support.length <= max && value.support.every(finite);
}

function expandedOutput(indicator: ExpandedIndicator, value: unknown, params: Record<string, number | string>): boolean {
  if (indicator === "ichimoku") {
    const fields = ["tenkan", "kijun", "senkouA", "senkouB", "chikou"] as const;
    return value === 0 || (hasExactFields(value, fields) && fields.every(key => value[key] === null || finite(value[key])));
  }
  // The existing manager represents a missing value as numeric zero during warmup.
  if (indicator === "macd" || indicator === "bollinger bands" || indicator === "adx" || indicator === "stochastic" ||
      indicator === "support-resistance") {
    if (value === 0) return true;
    if (indicator === "support-resistance") return levels(value, Number(params.num_levels), params.method === "pivot");
    const keys = indicator === "macd" ? ["macd", "signal", "histogram"] :
      indicator === "bollinger bands" ? ["upper", "middle", "lower"] :
      indicator === "adx" ? ["adx", "pdi", "mdi"] : ["k", "d"];
    return numericRecord(value, keys);
  }
  return finite(value);
}

/** Reuse the exact shared calculations, validate the specific mutable updater state. */
function expandedInternal(indicator: ExpandedIndicator, params: Record<string, number | string>, value: Record<string, unknown>): Record<string, unknown> | null {
  const internal = value.internalState;
  const n = Number(value.observedBars);
  const period = Number(params.period ?? params.window);
  let keys: readonly string[];
  switch (indicator) {
    case "sma": {
      keys = ["window", "period", "runningSum"];
      if (!hasExactFields(internal, keys) || internal.period !== period ||
          !numberArray(internal.window, Math.min(period, n)) || !finite(internal.runningSum) ||
          value.currentValue !== (value.isReady ? internal.runningSum / period : 0)) return null;
      break;
    }
    case "rsi": {
      keys = ["period", "avgGain", "avgLoss", "prevClose", "count"];
      const currentAlgorithm = hasExactFields(internal, [...keys, "algorithm"]) && internal.algorithm === RSI_ALGORITHM;
      if (currentAlgorithm) keys = [...keys, "algorithm"];
      if (!hasExactFields(internal, keys) || internal.period !== period || internal.count !== n - 1 ||
          !finite(internal.prevClose) || !finite(internal.avgGain) || internal.avgGain < 0 ||
          !finite(internal.avgLoss) || internal.avgLoss < 0 ||
          (currentAlgorithm && ((n === 1 && (internal.avgGain !== 0 || internal.avgLoss !== 0)) ||
            (n <= period + 1 && value.previousValue !== 0)))) return null;
      const rs = internal.avgLoss === 0 ? Infinity : internal.avgGain / internal.avgLoss;
      if (value.currentValue !== (value.isReady ? 100 - 100 / (1 + rs) : 0)) return null;
      break;
    }
    case "atr": {
      const smoothing = params.smoothing ?? "wilders";
      keys = ["period", "smoothing", "prevClose", "count", "trSum", "trWindow", "atr", "previousAtr", "trueRange", "lastValue"];
      if (!hasExactFields(internal, keys) || internal.period !== period || internal.smoothing !== smoothing ||
          internal.count !== n || !finite(internal.prevClose) || !finite(internal.trSum) ||
          !numberArray(internal.trWindow, smoothing === "simple" ? Math.min(period, n) : 0) ||
          internal.trWindow.some(item => item < 0) || !finite(internal.atr) || !finite(internal.previousAtr) ||
          !finite(internal.trueRange) || internal.trueRange < 0 || internal.lastValue !== internal.atr ||
          value.currentValue !== internal.atr || value.previousValue !== internal.previousAtr) return null;
      break;
    }
    case "macd": {
      keys = ["shortEma", "longEma", "signalEma", "shortMult", "longMult", "signalMult"];
      if (!hasExactFields(internal, keys) || !finite(internal.shortEma) || !finite(internal.longEma) || !finite(internal.signalEma) ||
          internal.shortMult !== 2 / (Number(params.fastPeriod) + 1) ||
          internal.longMult !== 2 / (Number(params.slowPeriod) + 1) ||
          internal.signalMult !== 2 / (Number(params.signalPeriod) + 1)) return null;
      const macd = internal.shortEma - internal.longEma;
      if (!isDeepStrictEqual(value.currentValue, { macd, signal: internal.signalEma, histogram: macd - internal.signalEma })) return null;
      break;
    }
    case "bollinger bands": {
      keys = ["window", "period", "stdDev", "runningSum", "runningSumSquares"];
      const stdDev = Number(params.stdDev ?? params.std_dev_multiplier);
      if (!hasExactFields(internal, keys) || internal.period !== period || internal.stdDev !== stdDev ||
          !numberArray(internal.window, Math.min(period, n)) || !finite(internal.runningSum) ||
          !finite(internal.runningSumSquares)) return null;
      const middle = internal.runningSum / period;
      const stdev = Math.sqrt(Math.max(internal.runningSumSquares / period - middle * middle, 0));
      if (!isDeepStrictEqual(value.currentValue, n >= period ? { upper: middle + stdev * stdDev, middle, lower: middle - stdev * stdDev } : 0)) return null;
      break;
    }
    case "obv": {
      keys = ["obv", "prevClose"];
      if (!hasExactFields(internal, keys) || !finite(internal.obv) || !finite(internal.prevClose) ||
          value.currentValue !== internal.obv) return null;
      break;
    }
    case "vwap": {
      keys = ["cumTPV", "cumVol", "prevTime", "sessionType"];
      if (!hasExactFields(internal, keys) || internal.sessionType !== "daily" || !finite(internal.cumTPV) ||
          !finite(internal.cumVol) || internal.cumVol < 0 || !isoTimestamp(internal.prevTime) ||
          Date.parse(String(internal.prevTime)) !== Number(value.lastBarTime) ||
          (internal.cumVol > 0 && value.currentValue !== internal.cumTPV / internal.cumVol)) return null;
      break;
    }
    case "volume-oscillator": {
      keys = ["shortEma", "longEma", "shortMult", "longMult", "shortPeriod", "longPeriod", "outputType", "count"];
      if (!hasExactFields(internal, keys) || internal.shortPeriod !== params.short_period ||
          internal.longPeriod !== params.long_period || internal.outputType !== params.type || internal.count !== n ||
          !finite(internal.shortEma) || !finite(internal.longEma) ||
          internal.shortMult !== 2 / (Number(params.short_period) + 1) ||
          internal.longMult !== 2 / (Number(params.long_period) + 1)) return null;
      const diff = internal.shortEma - internal.longEma;
      const output = n < Number(params.long_period) ? 0 :
        params.type === "percentage" ? internal.longEma === 0 ? 0 : diff / internal.longEma * 100 : diff;
      if (value.currentValue !== output) return null;
      break;
    }
    case "adx": {
      keys = ["period", "prevHigh", "prevLow", "prevClose", "seedCount", "trSeed", "plusDmSeed", "minusDmSeed",
        "tr14", "plusDm14", "minusDm14", "dxSeedSum", "dxSeedCount", "smoothedReady", "adx", "lastValue"];
      if (!hasExactFields(internal, keys) || internal.period !== period ||
          internal.seedCount !== Math.min(period, n - 1) || internal.smoothedReady !== (n - 1 >= period) ||
          !["prevHigh", "prevLow", "prevClose", "trSeed", "plusDmSeed", "minusDmSeed", "tr14", "plusDm14",
            "minusDm14", "dxSeedSum"].every(key => finite(internal[key])) ||
          !finite(internal.dxSeedCount) || !Number.isInteger(internal.dxSeedCount) ||
          internal.dxSeedCount < 0 || internal.dxSeedCount > Math.min(n - 1, Math.max(2, period)) ||
          (internal.adx !== null && !finite(internal.adx)) ||
          (internal.lastValue !== null && (!numericRecord(internal.lastValue, ["adx", "pdi", "mdi"]) ||
            (internal.lastValue as Record<string, unknown>).adx !== internal.adx)) ||
          !isDeepStrictEqual(value.currentValue, internal.lastValue ?? 0)) return null;
      break;
    }
    case "stochastic": {
      keys = ["period", "signalPeriod", "highWindow", "lowWindow", "kValues", "kRunningSum", "lastValue"];
      const k = Number(params.k_period), d = Number(params.d_period);
      if (!hasExactFields(internal, keys) || internal.period !== k || internal.signalPeriod !== d ||
          !numberArray(internal.highWindow, Math.min(k, n)) || !numberArray(internal.lowWindow, Math.min(k, n)) ||
          !numberArray(internal.kValues, Math.min(d, Math.max(0, n - k + 1))) || !finite(internal.kRunningSum) ||
          (internal.lastValue !== null && !numericRecord(internal.lastValue, ["k", "d"])) ||
          !isDeepStrictEqual(value.currentValue, internal.lastValue ?? 0)) return null;
      break;
    }
    case "ichimoku": {
      keys = ["conversionPeriod", "basePeriod", "spanPeriod", "displacement", "maxPeriod", "highWindow",
        "lowWindow", "spanAQueue", "spanBQueue", "closeQueue", "lastClose", "lastValue"];
      const conversion = Number(params.conversion_period), base = Number(params.base_period);
      const span = Number(params.leading_span_b_period), displacement = Number(params.displacement);
      const max = Math.max(conversion, base, span), queued = Math.min(displacement, n);
      const nullableQueue = (queue: unknown, minimum: number) => Array.isArray(queue) && queue.length === queued &&
        queue.every((item, index) => n - queued + index + 1 < minimum ? item === null : finite(item));
      if (!hasExactFields(internal, keys) || internal.conversionPeriod !== conversion || internal.basePeriod !== base ||
          internal.spanPeriod !== span || internal.displacement !== displacement || internal.maxPeriod !== max ||
          !numberArray(internal.highWindow, Math.min(max, n)) || !numberArray(internal.lowWindow, Math.min(max, n)) ||
          !nullableQueue(internal.spanAQueue, Math.max(conversion, base)) || !nullableQueue(internal.spanBQueue, span) ||
          !numberArray(internal.closeQueue, queued) || !finite(internal.lastClose) || internal.lastValue !== null) return null;
      const output = value.currentValue;
      if (!hasExactFields(output, ["tenkan", "kijun", "senkouA", "senkouB", "chikou"])) return null;
      const { highWindow, lowWindow } = internal;
      const midpoint = (period: number) => n < period ? null :
        (Math.max(...highWindow.slice(-period)) + Math.min(...lowWindow.slice(-period))) / 2;
      if (output.tenkan !== midpoint(conversion) || output.kijun !== midpoint(base) ||
          !(n < Math.max(conversion, base) + displacement ? output.senkouA === null : finite(output.senkouA)) ||
          !(n < span + displacement ? output.senkouB === null : finite(output.senkouB)) ||
          !(n <= displacement ? output.chikou === null : finite(output.chikou)) ||
          internal.closeQueue[queued - 1] !== internal.lastClose) return null;
      break;
    }
    case "support-resistance": {
      keys = ["mode", "numLevels", "lookback", "sensitivity", "highWindow", "lowWindow", "lastHigh", "lastLow", "lastClose",
        "lastValue", "prevHigh", "prevLow", "prevClose"];
      const lookback = Number(params.lookback_period);
      if (!hasExactFields(internal, keys) || internal.mode !== params.method || internal.numLevels !== params.num_levels ||
          internal.lookback !== lookback || internal.sensitivity !== Number(params.sensitivity) / 100 ||
          !numberArray(internal.highWindow, Math.min(n, lookback)) || !numberArray(internal.lowWindow, Math.min(n, lookback)) ||
          !["lastHigh", "lastLow", "lastClose"].every(key => finite(internal[key])) ||
          !["prevHigh", "prevLow", "prevClose"].every(key => n === 1 ? internal[key] === null : finite(internal[key])) ||
          (internal.lastValue !== null && !levels(internal.lastValue, Number(params.num_levels), params.method === "pivot")) ||
          !isDeepStrictEqual(value.currentValue, internal.lastValue ?? 0)) return null;
      break;
    }
    default: return null;
  }
  // All fields and nested arrays/objects above have been checked. Preserve updater
  // field ordering in the immutable wire representation.
  return Object.fromEntries(keys.map(key => [key, structuredClone((internal as Record<string, unknown>)[key])]));
}

function readExpandedIndicatorState(value: unknown): IndicatorState | null {
  const fields = ["version", "indicator", "params", "currentValue", "previousValue", "lastBarTime",
    "warmupCompleted", "isReady", "observedBars", "requiredWarmupBars", "internalState"] as const;
  if (!hasExactFields(value, fields) &&
      (!hasExactFields(value, [...fields, "lastWarmupTs"]) || !timestamp(value.lastWarmupTs) ||
        String(value.lastWarmupTs) !== value.lastBarTime || value.observedBars !== 1)) return null;
  const indicator = typeof value.indicator === "string" ? localIndicatorType(value.indicator) : null;
  if (!indicator || indicator === "ema" || indicator !== value.indicator) return null;
  const params = readLocalIndicatorParams(indicator, value.params);
  if (!params || !isDeepStrictEqual(params, value.params) || value.version !== STATE_VERSION ||
      !expandedOutput(indicator, value.currentValue, params) || !expandedOutput(indicator, value.previousValue, params) ||
      typeof value.lastBarTime !== "string" || !timestamp(Number(value.lastBarTime)) ||
      String(Number(value.lastBarTime)) !== value.lastBarTime ||
      !finite(value.observedBars) || !Number.isSafeInteger(value.observedBars) || value.observedBars < 1 ||
      value.requiredWarmupBars !== requiredWarmupBars(indicator, params) ||
      value.isReady !== (value.observedBars >= value.requiredWarmupBars) ||
      value.warmupCompleted !== value.isReady) return null;
  const internalState = expandedInternal(indicator, params, value);
  if (!internalState) return null;
  return {
    version: STATE_VERSION, indicator, params,
    currentValue: structuredClone(value.currentValue) as IndicatorState["currentValue"],
    previousValue: structuredClone(value.previousValue) as IndicatorState["previousValue"],
    lastBarTime: value.lastBarTime, warmupCompleted: value.isReady, isReady: value.isReady,
    observedBars: value.observedBars, requiredWarmupBars: value.requiredWarmupBars, internalState,
    ...("lastWarmupTs" in value && { lastWarmupTs: Number(value.lastWarmupTs) }),
  };
}

/** The v3 profile remains byte-compatible; only new or repeated owners require v4. */
export function protectedStateVersion(sections: readonly ProtectedStateSection[]): 3 | 4 {
  return sections.some(section => section.kind === "indicator" || section.kind === "empty" ||
    (section.kind === "window" && (section.size > PROTECTED_WINDOW_LIMIT || section.bars.some(bar => "timestamp" in bar)))) ||
    new Set(sections.map(section => section.kind)).size !== sections.length ? 4 : 3;
}

function isConsolidatorState(value: unknown): value is ConsolidatorState {
  const fields = ["workingBar", "lastInput"] as const;
  if (!hasExactFields(value, fields) &&
      (!hasExactFields(value, [...fields, "lastEmittedEndTimestamp"]) ||
        !isoTimestamp(value.lastEmittedEndTimestamp))) return false;
  const barFields = ["timestamp", ...OHLCV] as const;
  const { workingBar, lastInput } = value;
  if (!hasExactFields(workingBar, [...barFields, "endTimestamp"]) || !hasExactFields(lastInput, barFields) ||
      !isoTimestamp(workingBar.timestamp) || !isoTimestamp(workingBar.endTimestamp) || !isoTimestamp(lastInput.timestamp) ||
      !OHLCV.every(key => finite(workingBar[key]) && finite(lastInput[key]))) return false;
  // The graph-bound check validates bucket endpoints using the configured local timezone.
  return workingBar.close === lastInput.close && Number(workingBar.high) >= Number(lastInput.high) &&
    Number(workingBar.low) <= Number(lastInput.low) && Number(workingBar.volume) >= Number(lastInput.volume);
}

export function readProtectedStateSections(value: unknown, version: 3 | 4 = 3): readonly ProtectedStateSection[] | null {
  if (!Array.isArray(value) || value.length < 1 ||
      value.length > (version === 3 ? 3 : PROTECTED_WORKFLOW_NODE_LIMIT - 1)) return null;
  const kinds = new Set<string>();
  let lastId = "";
  const sections: ProtectedStateSection[] = [];
  for (const candidate of value as unknown[]) {
    if (!candidate || typeof candidate !== "object" || !("kind" in candidate) || !("nodeId" in candidate) ||
        !isBoundedIdentityString(candidate.nodeId) || candidate.nodeId <= lastId ||
        typeof candidate.kind !== "string" || (version === 3 && kinds.has(candidate.kind))) return null;
    const { kind, nodeId } = candidate;
    if (version === 4 && kind === "empty" && hasExactFields(candidate, ["nodeId", "kind", "ownerKind"]) &&
        (candidate.ownerKind === "ema" || candidate.ownerKind === "indicator" || candidate.ownerKind === "window" ||
          candidate.ownerKind === "consolidator")) {
      sections.push({ nodeId, kind, ownerKind: candidate.ownerKind });
    } else if (kind === "ema" && hasExactFields(candidate, ["nodeId", "kind", "state"]) && isEmaState(candidate.state)) {
      const state = candidate.state;
      sections.push({ nodeId, kind, state: {
        version: state.version, indicator: state.indicator, params: { ...state.params },
        currentValue: state.currentValue, previousValue: state.previousValue, lastBarTime: state.lastBarTime,
        warmupCompleted: state.warmupCompleted, isReady: state.isReady,
        observedBars: state.observedBars, requiredWarmupBars: state.requiredWarmupBars,
        internalState: { prevEma: state.internalState.prevEma, multiplier: state.internalState.multiplier, period: state.internalState.period },
        ...(state.lastWarmupTs !== undefined && { lastWarmupTs: state.lastWarmupTs }),
      } });
    } else if (version === 4 && kind === "indicator" && hasExactFields(candidate, ["nodeId", "kind", "state"])) {
      const state = readExpandedIndicatorState(candidate.state);
      if (!state) return null;
      sections.push({ nodeId, kind, state });
    } else if (kind === "window" && hasExactFields(candidate, ["nodeId", "kind", "size", "bars"]) &&
        finite(candidate.size) && Number.isInteger(candidate.size) && candidate.size >= 1 &&
        candidate.size <= (version === 3 ? PROTECTED_WINDOW_LIMIT : PROTECTED_WINDOW_V4_LIMIT) &&
        Array.isArray(candidate.bars) && candidate.bars.length > 0 && candidate.bars.length <= candidate.size) {
      const bars: ProtectedWindowBar[] = [];
      for (const bar of candidate.bars as unknown[]) {
        if (isProtectedCandle(bar)) bars.push(candleFields(bar));
        else if (version === 4 && isDerivedWindowBar(bar)) bars.push({ timestamp: bar.timestamp, open: bar.open,
          high: bar.high, low: bar.low, close: bar.close, volume: bar.volume, endTimestamp: bar.endTimestamp });
        else return null;
      }
      sections.push({ nodeId, kind, size: candidate.size, bars });
    } else if (kind === "consolidator" && hasExactFields(candidate, ["nodeId", "kind", "state"]) && isConsolidatorState(candidate.state)) {
      const { workingBar, lastInput, lastEmittedEndTimestamp } = candidate.state;
      const barFields = ({ timestamp, open, high, low, close, volume }: ConsolidatorState["lastInput"]) =>
        ({ timestamp, open, high, low, close, volume });
      sections.push({ nodeId, kind, state: {
        workingBar: { ...barFields(workingBar), endTimestamp: workingBar.endTimestamp }, lastInput: barFields(lastInput),
        ...(lastEmittedEndTimestamp !== undefined && { lastEmittedEndTimestamp }),
      } });
    } else {
      return null;
    }
    kinds.add(kind);
    lastId = nodeId;
  }
  return version === 4 || protectedStateVersion(sections) === 3 ? sections : null;
}

/** Cold, single-update-per-owner profiles cannot skip counters, erase owners, or
 * rewrite an unchanged sample. A later seed or multi-invocation profile needs its
 * own transition contract rather than relaxing these rules. */
export function validProtectedSuccessor(prior: readonly ProtectedStateSection[] | undefined,
  next: readonly ProtectedStateSection[]): boolean {
  if (prior && prior.length !== next.length) return false;
  return next.every((section, index) => {
    const before = prior?.[index];
    if (before && (before.nodeId !== section.nodeId ||
        (before.kind === "empty" ? before.ownerKind : before.kind) !==
        (section.kind === "empty" ? section.ownerKind : section.kind))) return false;
    if (section.kind === "empty") return !before || before.kind === "empty";
    if (!before || before.kind === "empty") {
      if (section.kind === "ema" || section.kind === "indicator") return section.state.observedBars === 1;
      if (section.kind === "window") return section.bars.length === 1;
      return true;
    }
    if ((section.kind === "ema" || section.kind === "indicator") &&
        (before.kind === "ema" || before.kind === "indicator")) {
      const a = before.state, b = section.state;
      if (a.indicator !== b.indicator || !isDeepStrictEqual(a.params, b.params) ||
          (a.indicator === "rsi" && a.internalState.algorithm !== b.internalState.algorithm)) return false;
      if (b.observedBars === a.observedBars) return isDeepStrictEqual(a, b);
      return b.observedBars === a.observedBars + 1 && Number(b.lastBarTime) > Number(a.lastBarTime) &&
        isDeepStrictEqual(b.previousValue, a.currentValue);
    }
    if (section.kind === "window" && before.kind === "window") {
      if (section.size !== before.size) return false;
      if (isDeepStrictEqual(section.bars, before.bars)) return true;
      const expected = [...before.bars, section.bars[section.bars.length - 1]].slice(-section.size);
      return isDeepStrictEqual(section.bars, expected);
    }
    if (section.kind === "consolidator" && before.kind === "consolidator") {
      const a = Date.parse(before.state.lastInput.timestamp), b = Date.parse(section.state.lastInput.timestamp);
      return b > a || (b === a && isDeepStrictEqual(before.state, section.state));
    }
    return false;
  });
}
