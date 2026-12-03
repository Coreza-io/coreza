export type EquityChartType = "line" | "candle";
export type EquityInterval = "auto" | "1m" | "5m" | "15m" | "1h" | "1D" | "1W" | "1M";
export type FixedEquityInterval = Exclude<EquityInterval, "auto">;

export interface EquityChartContext {
  runId: string;
  mode: "backtest" | "live";
  active: boolean;
  completedBacktest?: { endDate?: string; timeZone?: string };
  initialCapital?: number | null;
  capitalInferred?: boolean;
  inputDiagnostics?: { invalidRows: number; duplicateRows: number };
}

interface EquityOhlc {
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface EquityCandle extends EquityOhlc {
  startMs: number;
  endMs: number;
  displayOhlc?: EquityOhlc;
  isPartial?: boolean;
  returnPct: number | null;
  // Valid comparison used by period return and the continuous candle open.
  returnBaseline: number | null;
  sampleCount: number;
  // Daily persisted rows do not retain individual observation timestamps.
  firstObservedMs: number | null;
  lastObservedMs: number | null;
  isProvisional: boolean;
  quality: "observed" | "sparse";
  returnSpansGap: boolean;
}

export interface EquityChartModel {
  candles: EquityCandle[];
  interval: FixedEquityInterval;
  candleAvailable: boolean;
  unavailableReason?: string;
  diagnostics: { invalidRows: number; duplicateRows: number; foreignRows: number };
}
