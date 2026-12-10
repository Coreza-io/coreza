export function isMeasuredDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Round only for presentation; never round the stored node or event timing. */
export function formatDurationMs(value: unknown): string {
  if (!isMeasuredDuration(value)) return "—";
  if (value < 0.001) return "<1 µs";
  if (value < 1) return `${Number((value * 1000).toFixed(1))} µs`;
  if (value < 1000) return `${Number(value.toFixed(2))} ms`;
  return `${(value / 1000).toFixed(1)} s`;
}

export function formatExecutionElapsed(execution: {
  started_at?: string | null;
  completed_at?: string | null;
  elapsed_ms?: number | null;
}): string {
  if (!execution.completed_at || !execution.started_at) return "—";
  if (isMeasuredDuration(execution.elapsed_ms)) return formatDurationMs(execution.elapsed_ms);
  const start = Date.parse(execution.started_at);
  const end = Date.parse(execution.completed_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "—";
  // Legacy wall-clock timestamps cannot recover actual sub-ms execution duration.
  return end === start ? "<1 ms (approx.)" : formatDurationMs(end - start);
}
