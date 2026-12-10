import { BacktestBarHistory } from "../src/backtest/session/BacktestBarHistory";
import { archiveSummaryForRow, isArchiveSummary } from "../src/backtest/session/history/ArchivePack";
import { readBacktestElapsedMs } from "../src/backtest/session/history/HistoryTiming";
import type { BarRow, HistorySink } from "../src/backtest/session/history/HistorySink";

describe("backtest history elapsed timing", () => {
  it("captures monotonic duration before the writer calls the row builder", async () => {
    jest.useFakeTimers();
    try {
      let stored: BarRow | undefined;
      const sink: HistorySink = {
        encodeRow: row => ({ bytes: Buffer.byteLength(JSON.stringify(row)) + 1 }),
        enqueue: async build => {
          jest.advanceTimersByTime(50);
          stored = build().row;
        },
        close: async () => {},
      };
      const history = new BacktestBarHistory("11111111-1111-4111-8111-111111111111", "workflow", "user",
        () => sink, new AbortController().signal, 1);
      const capture = history.createCapture(false);
      capture.observe("node", { status: "success", data: 1 }, 0.0012);
      jest.advanceTimersByTime(3);
      await history.record(0, "SNPS", "2026-12-10T12:00:00.000Z", capture, "success");
      expect(history.failure).toBeUndefined();
      expect(stored).toBeDefined();
      expect(readBacktestElapsedMs(stored?.scope_snapshot)).toBe(3);
      expect(stored?.result).toMatchObject({ timing: { node: { totalMs: 0.0012, count: 1, avgMs: 0.0012 } } });
      expect(archiveSummaryForRow(stored as unknown as Record<string, unknown>)[7]).toBe(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it("retains old seven-field archive indexes and appends valid durations only", () => {
    const row = {
      id: "event", status: "success", started_at: "2026-12-10T12:00:00Z", completed_at: "2026-12-10T12:00:00Z",
      scope_snapshot: { backtestBarTime: "2026-12-10T12:00:00Z", backtestBarIndex: 0, backtestBarSymbol: "SNPS" },
    };
    const old = archiveSummaryForRow(row);
    const next = archiveSummaryForRow({ ...row, scope_snapshot: { ...row.scope_snapshot, backtestElapsedMs: 0.218 } });
    expect(old).toHaveLength(7);
    expect(next).toEqual([...old, 0.218]);
    expect(isArchiveSummary(old)).toBe(true);
    expect(isArchiveSummary(JSON.parse(JSON.stringify(next)))).toBe(true);
    for (const invalid of [null, -1, NaN, Infinity, "0.2"]) {
      expect(isArchiveSummary([...old, invalid])).toBe(false);
      expect(readBacktestElapsedMs({ backtestElapsedMs: invalid })).toBeUndefined();
    }
    expect(readBacktestElapsedMs({ backtestElapsedMs: 0 })).toBe(0);
  });
});
