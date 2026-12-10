import { v5 as uuidv5 } from "uuid";
import type { Database } from "../../../types/supabase";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";

export type BarRow = Database["public"]["Tables"]["workflow_runs"]["Insert"];
export const MAX_HISTORY_ROW_BYTES = 8 * 1024 * 1024;

export function historyBarId(runId: string, sequence: number): string {
  return uuidv5(`backtest-bar:${sequence}`, runId);
}

export interface EncodedHistoryRow {
  // A row plus one separator, matching the database batch writer's accounting.
  bytes: number;
  frame?: Buffer;
}

export interface HistorySink {
  encodeRow(row: BarRow): EncodedHistoryRow;
  enqueue(buildRow: () => EncodedHistoryRow & { row: BarRow }): Promise<void>;
  close(complete: boolean): Promise<void>;
}

export type HistorySinkFactory = (
  metrics: BacktestHistoryMetrics, onFailure: (error: unknown) => void, signal: AbortSignal,
) => HistorySink;

export type BacktestHistoryCapture = { mode: "off" } | { mode: "journal"; createSink: HistorySinkFactory };
