import { sameMarketSymbol, sameMarketTimeframe } from "./normalizeCandles";

type CandleMetadata = { symbol?: string; timeframe?: string };

function matchesMetadata(actual: CandleMetadata, requested: CandleMetadata): boolean {
  return (!actual.symbol || !requested.symbol || sameMarketSymbol(actual.symbol, requested.symbol))
    && (!actual.timeframe || !requested.timeframe || sameMarketTimeframe(actual.timeframe, requested.timeframe));
}

function matchesCandles(value: unknown, candles: unknown): boolean {
  if (value === candles) return true;
  if (!Array.isArray(value)) return false;
  if (!Array.isArray(candles)) return value.includes(candles);
  const members = new Set(value);
  return candles.length > 0 && candles.every(candle => members.has(candle));
}

function readMetadata(value: unknown, requested: CandleMetadata, depth = 0, selected?: unknown): CandleMetadata {
  if (depth > 4) return {};
  if (typeof value === "string" && /^\s*[\[{]/.test(value)) {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  if (Array.isArray(value)) {
    const first = readMetadata(value[0], {}, depth + 1);
    if ((!first.symbol && !first.timeframe) || !matchesMetadata(first, requested)) return {};
    return value.every((bar, index) => index === 0 || matchesMetadata(readMetadata(bar, {}, depth + 1), first))
      ? first : {};
  }
  if (!value || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.BarSeries)) {
    const seriesList = selected === undefined ? record.BarSeries : record.BarSeries.filter(
      series => series && matchesCandles(series.bars, selected),
    );
    const matches = seriesList.map(series => readMetadata(series, requested, depth + 1))
      .filter(series => (!requested.symbol || (series.symbol && sameMarketSymbol(series.symbol, requested.symbol)))
        && (!requested.timeframe || (series.timeframe && sameMarketTimeframe(series.timeframe, requested.timeframe))));
    return matches.length === 1 ? matches[0] : {};
  }
  const symbol = typeof record.symbol === "string" ? record.symbol.trim() : undefined;
  const interval = record.timeframe ?? record.interval;
  const timeframe = typeof interval === "string" ? interval.trim() : undefined;
  if (symbol || timeframe) {
    const metadata = { symbol, timeframe };
    const inputs = [record.bars, record.window, record.bar, record.workingBar].filter(input => input != null);
    if (selected !== undefined && inputs.length && !inputs.some(input => matchesCandles(input, selected))) return {};
    return matchesMetadata(metadata, requested) ? metadata : {};
  }
  return readMetadata(record.data, requested, depth + 1, selected);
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
  const source = known.symbol && known.timeframe ? {} : readMetadata(upstream, known, 0, params.candle_data);
  const inferredSymbol = known.symbol || source.symbol;
  const inferredTimeframe = known.timeframe || source.timeframe;
  return {
    ...params,
    ...(!symbol && inferredSymbol ? { symbol: inferredSymbol } : {}),
    ...(!timeframe && inferredTimeframe ? { [timeframeField]: inferredTimeframe } : {}),
  };
}
