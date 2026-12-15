import type { ConsolidatorState } from "../engine/consolidation/TimeBarConsolidator";
import { STATE_VERSION, requiredWarmupBars, type IndicatorState } from "../engine/indicatorStateManager";
import { hasExactFields, isBoundedIdentityString } from "./eventIdentity";

export const PROTECTED_WINDOW_LIMIT = 32;
export const PROTECTED_EMA_PERIOD_LIMIT = 500;
export const PROTECTED_WORKFLOW_NODE_LIMIT = 9;

export type ProtectedCandle = Readonly<{
  time: number; open: number; high: number; low: number; close: number; volume: number; vwap?: number;
}>;

export type ExpandedIndicator = "sma" | "rsi" | "atr";
export type ProtectedStateSection =
  | { nodeId: string; kind: "ema"; state: IndicatorState }
  | { nodeId: string; kind: "indicator"; state: IndicatorState }
  | { nodeId: string; kind: "window"; size: number; bars: readonly ProtectedCandle[] }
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

/** New cold incremental variants use the existing updater's exact state, never a generic object snapshot. */
function isExpandedIndicatorState(value: unknown): value is IndicatorState {
  const fields = ["version", "indicator", "params", "currentValue", "previousValue", "lastBarTime",
    "warmupCompleted", "isReady", "observedBars", "requiredWarmupBars", "internalState"] as const;
  if (!hasExactFields(value, fields) &&
      (!hasExactFields(value, [...fields, "lastWarmupTs"]) || !timestamp(value.lastWarmupTs) ||
        String(value.lastWarmupTs) !== value.lastBarTime || value.observedBars !== 1)) return false;
  const params = value.params;
  const indicator = value.indicator;
  if (indicator !== "sma" && indicator !== "rsi" && indicator !== "atr") return false;
  const period = hasExactFields(params, ["period"]) ? params.period :
    indicator !== "atr" && hasExactFields(params, ["window"]) ? params.window :
    indicator === "atr" && hasExactFields(params, ["period", "smoothing"]) &&
      (params.smoothing === "wilders" || params.smoothing === "simple") ? params.period : undefined;
  if (!finite(period) || !Number.isInteger(period) || period < 1 || period > PROTECTED_EMA_PERIOD_LIMIT ||
      value.version !== STATE_VERSION || !finite(value.currentValue) || !finite(value.previousValue) ||
      typeof value.lastBarTime !== "string" || !timestamp(Number(value.lastBarTime)) ||
      String(Number(value.lastBarTime)) !== value.lastBarTime ||
      !finite(value.observedBars) || !Number.isSafeInteger(value.observedBars) || value.observedBars < 1 ||
      value.requiredWarmupBars !== requiredWarmupBars(indicator, { period }) ||
      value.isReady !== (value.observedBars >= value.requiredWarmupBars) ||
      value.warmupCompleted !== value.isReady) return false;
  const internal = value.internalState;
  if (indicator === "sma") {
    return hasExactFields(internal, ["window", "period", "runningSum"]) &&
      internal.period === period && Array.isArray(internal.window) &&
      internal.window.length === Math.min(period, value.observedBars) && internal.window.every(finite) &&
      finite(internal.runningSum) && value.currentValue === (value.isReady ? internal.runningSum / period : 0);
  }
  if (indicator === "rsi") {
    if (!hasExactFields(internal, ["period", "avgGain", "avgLoss", "prevClose", "count"]) ||
        internal.period !== period || internal.count !== value.observedBars - 1 ||
        !finite(internal.prevClose) || !finite(internal.avgGain) || internal.avgGain < 0 ||
        !finite(internal.avgLoss) || internal.avgLoss < 0) return false;
    const rs = internal.avgLoss === 0 ? Infinity : internal.avgGain / internal.avgLoss;
    return value.currentValue === (value.isReady ? 100 - 100 / (1 + rs) : 0);
  }
  const smoothing = hasExactFields(params, ["period", "smoothing"]) ? params.smoothing : "wilders";
  return hasExactFields(internal, ["period", "smoothing", "prevClose", "count", "trSum", "trWindow",
    "atr", "previousAtr", "trueRange", "lastValue"]) && internal.period === period && internal.smoothing === smoothing &&
    internal.count === value.observedBars && finite(internal.prevClose) && finite(internal.trSum) &&
    Array.isArray(internal.trWindow) && internal.trWindow.length === (smoothing === "simple" ? Math.min(period, value.observedBars) : 0) &&
    internal.trWindow.every(item => finite(item) && item >= 0) &&
    finite(internal.atr) && finite(internal.previousAtr) && finite(internal.trueRange) && internal.trueRange >= 0 &&
    internal.lastValue === internal.atr && value.currentValue === internal.atr && value.previousValue === internal.previousAtr;
}

/** The v3 profile remains byte-compatible; only new or repeated owners require v4. */
export function protectedStateVersion(sections: readonly ProtectedStateSection[]): 3 | 4 {
  return sections.some(section => section.kind === "indicator") ||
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
    if (kind === "ema" && hasExactFields(candidate, ["nodeId", "kind", "state"]) && isEmaState(candidate.state)) {
      const state = candidate.state;
      sections.push({ nodeId, kind, state: {
        version: state.version, indicator: state.indicator, params: { ...state.params },
        currentValue: state.currentValue, previousValue: state.previousValue, lastBarTime: state.lastBarTime,
        warmupCompleted: state.warmupCompleted, isReady: state.isReady,
        observedBars: state.observedBars, requiredWarmupBars: state.requiredWarmupBars,
        internalState: { prevEma: state.internalState.prevEma, multiplier: state.internalState.multiplier, period: state.internalState.period },
        ...(state.lastWarmupTs !== undefined && { lastWarmupTs: state.lastWarmupTs }),
      } });
    } else if (version === 4 && kind === "indicator" && hasExactFields(candidate, ["nodeId", "kind", "state"]) &&
        isExpandedIndicatorState(candidate.state)) {
      const state = candidate.state;
      // Construct a fresh, ordered snapshot from the explicitly validated fields.
      const internal = state.internalState;
      const internalState = state.indicator === "sma"
        ? { window: [...internal.window], period: internal.period, runningSum: internal.runningSum }
        : state.indicator === "rsi"
          ? { period: internal.period, avgGain: internal.avgGain, avgLoss: internal.avgLoss, prevClose: internal.prevClose, count: internal.count }
          : { period: internal.period, smoothing: internal.smoothing, prevClose: internal.prevClose, count: internal.count,
              trSum: internal.trSum, trWindow: [...internal.trWindow], atr: internal.atr, previousAtr: internal.previousAtr,
              trueRange: internal.trueRange, lastValue: internal.lastValue };
      sections.push({ nodeId, kind, state: {
        version: state.version, indicator: state.indicator, params: { ...state.params },
        currentValue: state.currentValue, previousValue: state.previousValue, lastBarTime: state.lastBarTime,
        warmupCompleted: state.warmupCompleted, isReady: state.isReady,
        observedBars: state.observedBars, requiredWarmupBars: state.requiredWarmupBars, internalState,
        ...(state.lastWarmupTs !== undefined && { lastWarmupTs: state.lastWarmupTs }),
      } });
    } else if (kind === "window" && hasExactFields(candidate, ["nodeId", "kind", "size", "bars"]) &&
        finite(candidate.size) && Number.isInteger(candidate.size) && candidate.size >= 1 && candidate.size <= PROTECTED_WINDOW_LIMIT &&
        Array.isArray(candidate.bars) && candidate.bars.length > 0 && candidate.bars.length <= candidate.size &&
        candidate.bars.every(isProtectedCandle)) {
      sections.push({ nodeId, kind, size: candidate.size, bars: candidate.bars.map(candleFields) });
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
  return protectedStateVersion(sections) === version ? sections : null;
}
