/** Optional high-resolution duration, measured before history writer admission. */
export function isElapsedMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function readBacktestElapsedMs(scope: unknown): number | undefined {
  if (!scope || typeof scope !== "object") return undefined;
  const value = (scope as Record<string, unknown>).backtestElapsedMs;
  return isElapsedMs(value) ? value : undefined;
}
