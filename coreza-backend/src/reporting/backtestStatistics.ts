import { formatInTimeZone } from "date-fns-tz";

export type BacktestReturnSampling = "observed" | "calendar";
export type BacktestSessionDatePolicy = "alpaca-stock-daily";

export interface BacktestStatisticsConfig {
  version: 1;
  methodology: "coreza" | "compounded";
  annual_risk_free_rate: number;
  periods_per_year: number;
  return_sampling: BacktestReturnSampling;
}

export const DEFAULT_BACKTEST_STATISTICS: BacktestStatisticsConfig = {
  version: 1,
  methodology: "coreza",
  annual_risk_free_rate: 0,
  periods_per_year: 252,
  return_sampling: "observed",
};

export const DAILY_EQUITY_TIMEZONE = "UTC";
const DAY_MS = 86_400_000;
const MAX_CALENDAR_DAYS = 200 * 366;
const COREZA_DEVIATION_FLOOR = 1e-8;

export function parseBacktestStatistics(params: Record<string, unknown>): BacktestStatisticsConfig {
  const defaults = DEFAULT_BACKTEST_STATISTICS;
  const requestedMethodology = params.statistics_methodology;
  const methodology = requestedMethodology === "" ? defaults.methodology : requestedMethodology ?? defaults.methodology;
  if (methodology !== "coreza" && methodology !== "compounded") {
    throw new Error("Statistics methodology must be Coreza or Compounded");
  }
  const annualRiskFreeRate = readNumber(params.statistics_risk_free_rate, defaults.annual_risk_free_rate);
  if (!Number.isFinite(annualRiskFreeRate) || annualRiskFreeRate <= -1) {
    throw new Error("Annual risk-free rate must be a finite decimal greater than -1");
  }
  const periodsPerYear = readNumber(params.statistics_periods_per_year, defaults.periods_per_year);
  if (!Number.isFinite(periodsPerYear) || periodsPerYear <= 0) {
    throw new Error("Statistics periods per year must be finite and positive");
  }
  const sampling = params.statistics_return_sampling;
  const returnSampling = sampling === "" ? defaults.return_sampling : sampling ?? defaults.return_sampling;
  if (returnSampling !== "observed" && returnSampling !== "calendar") {
    throw new Error("Return sampling must be Observed Days or Calendar Days");
  }
  return { ...defaults, methodology, annual_risk_free_rate: annualRiskFreeRate, periods_per_year: periodsPerYear, return_sampling: returnSampling };
}

function readNumber(value: unknown, fallback: number): number {
  if (value == null || (typeof value === "string" && !value.trim())) return fallback;
  return typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
}

function finite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

export function dailyCloseReturn(previous: number | undefined, close: number): number | null {
  return previous !== undefined && previous > 0 ? finite((close - previous) / previous) : null;
}

export interface DailyEquityClose {
  statistics_date: string;
  snapshot_timestamp: string | null;
  closing_equity: number;
}

/** Yield the last observation of each UTC date without sorting the replay. */
export function* observedDailyCloses(
  timestamps: Float64Array,
  equity: Float64Array,
  length: number,
): Generator<DailyEquityClose> {
  for (let i = 0; i < length; i++) {
    const timestamp = timestamps[i];
    if (!Number.isFinite(timestamp) || !Number.isFinite(equity[i]) || (i > 0 && timestamp < timestamps[i - 1])) {
      throw new Error("Backtest equity observations must be finite and chronological");
    }
    if (i + 1 < length && Math.floor(timestamp / DAY_MS) === Math.floor(timestamps[i + 1] / DAY_MS)) continue;
    const iso = new Date(timestamp).toISOString();
    yield { statistics_date: iso.slice(0, 10), snapshot_timestamp: iso, closing_equity: equity[i] };
  }
}

interface StatisticsSample extends DailyEquityClose {
  is_forward_filled: boolean;
  source_statistics_date: string;
  source_snapshot_timestamp: string | null;
  daily_return: number | null;
}

/** Take observed UTC dates in order. Fill only dates between the first and last closes. */
export function sampleBacktestReturns(
  closes: Iterable<DailyEquityClose>,
  sampling: BacktestReturnSampling,
  includeSeries = true,
) {
  const series: StatisticsSample[] = [];
  const returns: number[] = [];
  let previous: DailyEquityClose | undefined;
  let previousDay = 0;
  let firstDay: number | undefined;
  let firstDate: string | null = null;
  let observedDays = 0;
  let syntheticDays = 0;
  let zeroReturns = 0;
  let positiveReturns = 0;

  const append = (source: DailyEquityClose, filledDay?: number) => {
    const dailyReturn = dailyCloseReturn(previous?.closing_equity, source.closing_equity);
    if (dailyReturn !== null) {
      returns.push(dailyReturn);
      if (dailyReturn === 0) zeroReturns++;
      if (dailyReturn > 0) positiveReturns++;
    }
    if (filledDay !== undefined) syntheticDays++;
    if (includeSeries) {
      series.push({
        statistics_date: filledDay === undefined ? source.statistics_date : new Date(filledDay).toISOString().slice(0, 10),
        snapshot_timestamp: filledDay === undefined ? source.snapshot_timestamp : null,
        closing_equity: source.closing_equity,
        daily_return: dailyReturn,
        is_forward_filled: filledDay !== undefined,
        source_statistics_date: source.statistics_date,
        source_snapshot_timestamp: source.snapshot_timestamp,
      });
    }
  };

  for (const close of closes) {
    const day = Date.parse(close.statistics_date);
    if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== close.statistics_date
      || !Number.isFinite(close.closing_equity) || (previous && day <= previousDay)) {
      throw new Error("Backtest daily closes must have finite equity and unique, ordered UTC dates");
    }
    firstDay ??= day;
    firstDate ??= close.statistics_date;
    if (sampling === "calendar" && previous) {
      if ((day - firstDay) / DAY_MS >= MAX_CALENDAR_DAYS) throw new Error("Backtest calendar sampling is limited to 73,200 dates");
      for (let missing = previousDay + DAY_MS; missing < day; missing += DAY_MS) {
        append(previous, missing);
      }
    }
    append(close);
    observedDays++;
    previous = close;
    previousDay = day;
  }

  return {
    series,
    returns,
    diagnostics: {
      first_statistics_date: firstDate,
      last_statistics_date: previous?.statistics_date ?? null,
      observed_day_count: observedDays,
      synthetic_day_count: syntheticDays,
      zero_return_count: zeroReturns,
      positive_return_count: positiveReturns,
      // Price gaps alone cannot establish which dates had an expected trading session.
      missing_expected_session_count: null,
    },
  };
}

export function backtestSessionDate(timestamp: string | null, policy?: BacktestSessionDatePolicy | null): string | null {
  if (policy !== "alpaca-stock-daily" || timestamp === null) return null;
  const end = Date.parse(timestamp);
  // A stock daily candle's availability is the end of its trading-date interval.
  return Number.isFinite(end) ? formatInTimeZone(end - 1, "America/New_York", "yyyy-MM-dd") : null;
}

function average(values: readonly number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function sampleStandardDeviation(values: readonly number[], mean = average(values)): number {
  if (values.length < 2 || values.every(value => value === values[0])) return 0;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1));
}

function rootMeanSquare(values: readonly number[]): number {
  return values.length ? Math.sqrt(values.reduce((sum, value) => sum + value ** 2, 0) / values.length) : 0;
}

function compoundReturn(rate: number, periods: number): number {
  // Preserve rates too small to survive adding them to 1 before compounding.
  return rate >= -1 ? Math.expm1(Math.log1p(rate) * periods) : Math.pow(1 + rate, periods) - 1;
}

export function calculateBacktestRisk(returns: readonly number[], config: BacktestStatisticsConfig) {
  const isCompounded = config.methodology === "compounded";
  const periods = config.periods_per_year;
  const annualRate = config.annual_risk_free_rate;
  const annualization = Math.sqrt(periods);
  const mean = average(returns);
  const deviation = sampleStandardDeviation(returns, mean);
  const negativeReturns = returns.filter(value => value < 0);
  const downsideRms = rootMeanSquare(negativeReturns);
  const downsideSampleDeviation = sampleStandardDeviation(negativeReturns);
  const annualPerformance = compoundReturn(mean, periods);
  const dailyRate = isCompounded || annualRate === 0 ? 0 : compoundReturn(annualRate, 1 / periods);
  const excessReturns = dailyRate === 0 ? returns : returns.map(value => value - dailyRate);
  const meanExcess = excessReturns === returns ? mean : average(excessReturns);
  const excessDeviation = excessReturns === returns ? deviation : sampleStandardDeviation(excessReturns, meanExcess);
  const negativeExcess = excessReturns === returns ? negativeReturns : excessReturns.filter(value => value < 0);
  const downside = isCompounded ? downsideSampleDeviation : excessReturns === returns ? downsideRms : rootMeanSquare(negativeExcess);
  const minimumSamples = isCompounded ? 2 : 30;

  let sharpeRatio = 0;
  let sortinoRatio: number | null = 0;
  if (returns.length >= minimumSamples) {
    if (isCompounded) {
      const annualExcess = annualPerformance - annualRate;
      if (deviation > 0) sharpeRatio = finite(annualExcess / (deviation * annualization)) ?? 0;
      if (downside > 0) sortinoRatio = finite(annualExcess / (downside * annualization)) ?? 0;
    } else {
      if (excessDeviation >= COREZA_DEVIATION_FLOOR) sharpeRatio = finite(meanExcess / excessDeviation * annualization) ?? 0;
      // Positive excess with no downside is undefined in persisted Coreza results.
      if (negativeExcess.length === 0 && meanExcess > 0) sortinoRatio = null;
      else if (downside >= COREZA_DEVIATION_FLOOR) sortinoRatio = finite(meanExcess / downside * annualization) ?? 0;
    }
  }

  return {
    sharpeRatio,
    sortinoRatio,
    diagnostics: {
      return_sample_count: returns.length,
      minimum_return_samples: minimumSamples,
      mean_daily_return: finite(mean),
      daily_sample_standard_deviation: finite(deviation),
      annualized_volatility: finite(deviation * annualization),
      negative_return_count: negativeReturns.length,
      negative_excess_return_count: isCompounded ? null : negativeExcess.length,
      negative_return_rms: finite(downsideRms),
      negative_return_sample_standard_deviation: finite(downsideSampleDeviation),
      annualized_downside_deviation: finite(downside * annualization),
      annual_performance: finite(annualPerformance),
    },
  };
}

export function calculateAnnualizedReturn(
  initialEquity: number,
  finalEquity: number,
  returnCount: number,
  elapsedMs: number,
  config: BacktestStatisticsConfig,
): number {
  if (initialEquity <= 0) return 0;
  const isCompounded = config.methodology === "compounded";
  const useElapsedTime = isCompounded || config.return_sampling === "calendar";
  const years = useElapsedTime ? elapsedMs / DAY_MS / 365 : returnCount / config.periods_per_year;
  if (years <= 0) return useElapsedTime ? 0 : finite((finalEquity - initialEquity) / initialEquity * 100) ?? 0;
  if (finalEquity < 0) return 0;
  if (isCompounded) {
    const change = (finalEquity - initialEquity) / initialEquity;
    const logGrowth = Math.abs(change) <= 0.5
      ? Math.log1p(change)
      : Math.log(finalEquity) - Math.log(initialEquity);
    return finite(Math.expm1(logGrowth / years) * 100) ?? 0;
  }
  return finite((Math.pow(finalEquity / initialEquity, 1 / years) - 1) * 100) ?? 0;
}

/** Normalize Coreza closed trades by capital immediately before each realized P&L. */
export function calculateNormalizedTradeMetrics(trades: readonly { netPnl: number }[], initialCapital: number) {
  let capital = initialCapital;
  let wins = 0;
  let losses = 0;
  let winReturns = 0;
  let lossReturns = 0;
  for (const { netPnl } of trades) {
    if (capital <= 0 || !Number.isFinite(capital) || !Number.isFinite(netPnl)) {
      return { profit_loss_ratio: null, normalized_expectancy: null };
    }
    if (netPnl > 0) {
      winReturns += netPnl / capital;
      wins++;
    } else if (netPnl < 0) {
      lossReturns -= netPnl / capital;
      losses++;
    }
    capital += netPnl;
  }

  const ratio = losses && lossReturns > 0 && Number.isFinite(lossReturns)
    ? finite((wins ? winReturns / wins : 0) / (lossReturns / losses))
    : null;
  return {
    profit_loss_ratio: ratio,
    normalized_expectancy: ratio === null ? null : finite((wins * ratio - losses) / trades.length),
  };
}

export type BacktestStatisticsMetadata = Omit<BacktestStatisticsConfig, "return_sampling"> & {
  return_sampling?: BacktestReturnSampling;
  sampling_version?: 1;
  statistics_timezone?: typeof DAILY_EQUITY_TIMEZONE;
  baseline_policy?: "first_observed_close";
  session_date_policy?: BacktestSessionDatePolicy | null;
  equity_timezone: typeof DAILY_EQUITY_TIMEZONE;
  diagnostics: ReturnType<typeof calculateBacktestRisk>["diagnostics"] & Partial<ReturnType<typeof sampleBacktestReturns>["diagnostics"]>;
  trade_statistics: ReturnType<typeof calculateNormalizedTradeMetrics> & { total_orders: number; breakeven_trades: number };
};
