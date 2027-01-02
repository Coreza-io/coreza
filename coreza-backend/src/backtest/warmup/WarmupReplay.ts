import {
  historicalBarTimestamp,
  type HistoricalBar,
} from "../../marketData/HistoricalDataService";
import type { MultiBarEvent } from "../session/BacktestSession";

export interface AlignedMultiBarEvent extends MultiBarEvent {
  fillForwardSymbols: string[];
}

type ReplayCandle = Omit<HistoricalBar, "t"> & {
  time: number;
  _isFillForward: boolean;
};

// Estimates for the event and its per-symbol objects, arrays and map entries.
const REPLAY_EVENT_BYTES = 384;
const REPLAY_CANDLE_BYTES = 320;

/** Aligns symbols on the union of timestamps with causal fill-forward bars. */
export function alignMultiSymbolBars<T extends HistoricalBar & { _sourceTimestamp?: number }>(
  symbols: string[],
  barsBySymbol: ReadonlyMap<string, readonly T[]>,
  interval: string,
  eventTime: (bar: T) => number = historicalBarTimestamp,
  strategyStart = -Infinity,
  reserveMemory?: (bytes: number) => void,
): AlignedMultiBarEvent[] {
  const timestamps = new Set<number>();
  for (const bars of barsBySymbol.values()) {
    for (const bar of bars) timestamps.add(eventTime(bar));
  }
  const orderedTimestamps = [...timestamps].filter(Number.isFinite).sort((a, b) => a - b);
  const warmupCount = orderedTimestamps.findIndex((timestamp) => timestamp >= strategyStart);
  const strategyOffset = warmupCount < 0 ? orderedTimestamps.length : warmupCount;
  const indexes = new Map(symbols.map((symbol) => [symbol, 0]));
  const previousBars = new Map<string, { candle: ReplayCandle; sourceTimestamp: number }>();
  return orderedTimestamps.map((timestamp, index) => {
    reserveMemory?.(REPLAY_EVENT_BYTES);
    const isWarmingUp = timestamp < strategyStart;
    const bars: Record<string, ReplayCandle> = {};
    let fillForwardSourceTimestamps: Record<string, number> | undefined;
    const activeSymbols: string[] = [];
    const fillForwardSymbols: string[] = [];
    for (const symbol of symbols) {
      const source = barsBySymbol.get(symbol) ?? [];
      const barIndex = indexes.get(symbol) ?? 0;
      const bar = source[barIndex];
      const previous = previousBars.get(symbol);
      if (bar && eventTime(bar) === timestamp) {
        reserveMemory?.(REPLAY_CANDLE_BYTES);
        const { t, _sourceTimestamp, ...fields } = bar;
        const candle = fields as ReplayCandle;
        candle.time = historicalBarTimestamp(bar);
        candle._isFillForward = false;
        bars[symbol] = candle;
        if (previous) {
          previous.candle = candle;
          previous.sourceTimestamp = timestamp;
        } else {
          previousBars.set(symbol, { candle, sourceTimestamp: timestamp });
        }
        indexes.set(symbol, barIndex + 1);
        activeSymbols.push(symbol);
        continue;
      }
      if (!isWarmingUp && previous && previous.sourceTimestamp >= strategyStart) {
        reserveMemory?.(REPLAY_CANDLE_BYTES);
        const { candle, sourceTimestamp } = previous;
        bars[symbol] = {
          ...candle,
          time: timestamp - (sourceTimestamp - candle.time),
          ...(candle.closeTime === undefined ? {} : { closeTime: timestamp }),
          _isFillForward: true,
        };
        (fillForwardSourceTimestamps ??= Object.create(null))[symbol] = sourceTimestamp;
        activeSymbols.push(symbol);
        fillForwardSymbols.push(symbol);
      }
    }
    return {
      timestamp: new Date(timestamp).toISOString(),
      barIndex: index - strategyOffset,
      isWarmingUp,
      interval,
      symbols: activeSymbols,
      bars,
      fillForwardSymbols,
      fillForwardSourceTimestamps,
    };
  });
}

export function buildWarmupEvents(
  warmupBarsBySymbol: ReadonlyMap<string, readonly HistoricalBar[]>,
  interval: string,
): MultiBarEvent[] {
  return alignMultiSymbolBars(
    [...warmupBarsBySymbol.keys()],
    warmupBarsBySymbol,
    interval,
  );
}
