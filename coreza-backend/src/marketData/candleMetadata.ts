import { sameMarketSymbol, sameMarketTimeframe } from "./normalizeCandles";

type CandleMetadata = { symbol?: string; timeframe?: string };

function readMetadata(value: unknown, requested: CandleMetadata, depth = 0): CandleMetadata {
  if (depth > 4) return {};
  if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  if (Array.isArray(value)) {
    const first = readMetadata(value[0], requested, depth + 1);
    if (!first.symbol && !first.timeframe) return {};
    return value.every((bar, index) => {
      if (index === 0) return true;
      const other = readMetadata(bar, requested, depth + 1);
      return (!other.symbol || !first.symbol || sameMarketSymbol(other.symbol, first.symbol))
        && (!other.timeframe || !first.timeframe || sameMarketTimeframe(other.timeframe, first.timeframe));
    }) ? first : {};
  }
  if (!value || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.BarSeries)) {
    const matches = record.BarSeries.map(series => readMetadata(series, requested, depth + 1))
      .filter(series => (!requested.symbol || (series.symbol && sameMarketSymbol(series.symbol, requested.symbol)))
        && (!requested.timeframe || (series.timeframe && sameMarketTimeframe(series.timeframe, requested.timeframe))));
    return matches.length === 1 ? matches[0] : {};
  }
  const symbol = typeof record.symbol === "string" ? record.symbol.trim() : undefined;
  const interval = record.timeframe ?? record.interval;
  const timeframe = typeof interval === "string" ? interval.trim() : undefined;
  if ((symbol && requested.symbol && !sameMarketSymbol(symbol, requested.symbol)) ||
      (timeframe && requested.timeframe && !sameMarketTimeframe(timeframe, requested.timeframe))) return {};
  if (symbol || timeframe) return { symbol, timeframe };
  return readMetadata(record.data, requested, depth + 1);
}

export function fillCandleMetadata<T extends Record<string, unknown>>(
  params: T,
  upstream?: unknown,
  timeframeField = "timeframe",
): T {
  const symbol = String(params.symbol ?? "").trim();
  const timeframe = String(params[timeframeField] ?? "").trim();
  if (symbol && timeframe) return params;
  const candle = readMetadata(params.candle_data, { symbol, timeframe });
  const known = { symbol: symbol || candle.symbol, timeframe: timeframe || candle.timeframe };
  const source = known.symbol && known.timeframe ? {} : readMetadata(upstream, known);
  const inferredSymbol = known.symbol || source.symbol;
  const inferredTimeframe = known.timeframe || source.timeframe;
  return {
    ...params,
    ...(!symbol && inferredSymbol ? { symbol: inferredSymbol } : {}),
    ...(!timeframe && inferredTimeframe ? { [timeframeField]: inferredTimeframe } : {}),
  };
}
