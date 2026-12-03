import type { EquityChartContext } from "../src/components/backtest/equityChartTypes";
import type { PortfolioSnapshot } from "../src/hooks/useBacktestResults";
import { buildEquityChartData, formatEquityReturn } from "../src/lib/equityChartData";

const completed: EquityChartContext = {
  runId: "example",
  mode: "backtest",
  active: false,
  completedBacktest: { endDate: "2020-09-11" },
  initialCapital: 100_000,
};

function snapshot(date: string, close: number, open = close, high = Math.max(open, close), low = Math.min(open, close), count = 1): PortfolioSnapshot {
  return {
    id: date,
    live_strategy_id: completed.runId,
    date,
    cash_balance: close,
    stock_value: 0,
    total_value: close,
    equity_open: open,
    equity_high: high,
    equity_low: low,
    equity_close: close,
    equity_sample_count: count,
  };
}

// Intermediate sample values are fixture data within the reported weekly range.
const finalWeek = [
  snapshot("2020-09-04", 100_108.36),
  snapshot("2020-09-08", 100_078.99),
  snapshot("2020-09-09", 100_084.00),
  snapshot("2020-09-10", 100_090.00),
  snapshot("2020-09-11", 100_093.16),
];

describe("continuous backtest equity candles", () => {
  it("uses the previous weekly close and preserves the four observed valuations", () => {
    const rows = finalWeek.map(row => Object.freeze({ ...row }));
    Object.freeze(rows);
    const model = buildEquityChartData(rows, completed, "1W");
    expect(model.candles).toHaveLength(2);
    const [previous, final] = model.candles;
    expect(final).toMatchObject({
      startMs: Date.UTC(2020, 8, 7),
      endMs: Date.UTC(2020, 8, 14),
      open: 100_078.99,
      high: 100_093.16,
      low: 100_078.99,
      close: 100_093.16,
      firstObservedMs: null,
      lastObservedMs: null,
      sampleCount: 4,
      isPartial: true,
      returnSpansGap: false,
      returnBaseline: previous.close,
      displayOhlc: { open: 100_108.36, high: 100_108.36, low: 100_078.99, close: 100_093.16 },
    });
    expect(final.returnPct).toBeCloseTo((100_093.16 / 100_108.36 - 1) * 100, 10);
    expect(formatEquityReturn(final.returnPct)).toBe("-0.02%");
  });

  it.each([
    [90, 90, 120, 1],
    [100, 95, 120, 1],
    [110, 95, 120, 0],
    [130, 95, 130, -1],
  ])("includes baseline %s and observed extrema in the candle", (baseline, low, high, direction) => {
    const rows = [snapshot("2020-09-10", baseline), snapshot("2020-09-11", 110, 115, 120, 95, 4)];
    const candle = buildEquityChartData(rows, completed, "1D").candles[1];
    expect(candle.displayOhlc).toEqual({ open: baseline, high, low, close: 110 });
    expect(Math.sign(candle.returnPct!)).toBe(direction);
    expect(Math.sign(candle.displayOhlc!.close - candle.displayOhlc!.open)).toBe(direction);
  });

  it.each([undefined, 0, -10, Infinity])("keeps returns unavailable for first capital %s", initialCapital => {
    const row = snapshot("2020-09-11", 115, 110, 120, 105, 2);
    const [candle] = buildEquityChartData([row], { ...completed, initialCapital }, "1D").candles;
    expect(candle.returnBaseline).toBeNull();
    expect(candle.returnPct).toBeNull();
    expect(candle.displayOhlc).toEqual({ open: 110, high: 120, low: 105, close: 115 });
  });

  it("uses eligible inferred capital without adding observations or filling gaps", () => {
    const context = { ...completed, initialCapital: 95, capitalInferred: true };
    const rows = [snapshot("2020-09-07", 100), snapshot("2020-09-11", 110)];
    const [first, last] = buildEquityChartData(rows, context, "1D").candles;
    expect(first).toMatchObject({
      displayOhlc: { open: 95, high: 100, low: 95, close: 100 },
      sampleCount: 1,
      quality: "sparse",
    });
    expect(last).toMatchObject({
      displayOhlc: { open: 100, high: 110, low: 100, close: 110 },
      returnSpansGap: true,
      sampleCount: 1,
      quality: "sparse",
    });
  });

  it("falls back to the observed open after a nonpositive prior close", () => {
    const rows = [snapshot("2020-09-10", 0), snapshot("2020-09-11", 3, 2, 4, 1, 3)];
    const candle = buildEquityChartData(rows, completed, "1D").candles[1];
    expect(candle.displayOhlc).toEqual({ open: 2, high: 4, low: 1, close: 3 });
    expect(candle.returnPct).toBeNull();
  });

  it.each(["1D", "1W", "1M", "auto"] as const)(
    "preserves existing buckets, return data, and line closes at %s",
    interval => {
      const original = buildEquityChartData(finalWeek, { ...completed, completedBacktest: undefined }, interval);
      const continuous = buildEquityChartData(finalWeek, completed, interval);
      expect(continuous.interval).toBe(interval === "auto" ? "1W" : interval);
      expect(continuous.candles.map(({ displayOhlc, isPartial, ...observed }) => observed)).toEqual(original.candles);
      expect(continuous.candles.every(candle => candle.displayOhlc?.close === candle.close)).toBe(true);
    },
  );

  it("keeps incomplete OHLC backtests in close-only Line mode", () => {
    const rows = [finalWeek[0], { ...finalWeek[1], equity_high: null }];
    const candles = buildEquityChartData(rows, completed, "1D");
    const line = buildEquityChartData(rows, completed, "1D", 0, true);
    expect(candles).toMatchObject({ candleAvailable: false, candles: [] });
    expect(line.candleAvailable).toBe(false);
    expect(line.candles.map(candle => candle.close)).toEqual(rows.map(row => row.total_value));
    expect(line.candles.every(candle => candle.displayOhlc === undefined)).toBe(true);
  });

  it("retains live flat filtering, gaps and the provisional sparse bucket", () => {
    const rows = [
      snapshot("2020-09-11T10:00:00Z", 100),
      snapshot("2020-09-11T10:01:00Z", 110),
      snapshot("2020-09-11T10:03:00Z", 115),
    ];
    const live = buildEquityChartData(rows, { ...completed, mode: "live", active: true, initialCapital: 100 }, "1m",
      Date.parse("2020-09-11T10:03:30Z"));
    expect(live.candles).toHaveLength(2);
    expect(live.candles[1]).toMatchObject({
      open: 115,
      close: 115,
      returnBaseline: 110,
      returnSpansGap: true,
      firstObservedMs: Date.parse("2020-09-11T10:03:00Z"),
      quality: "sparse",
      isProvisional: true,
    });
    expect(live.candles.every(candle => candle.displayOhlc === undefined)).toBe(true);
  });
});
