export type BacktestReturnSampling = "observed" | "calendar";

export interface BacktestStatisticsConfig {
  version: 2;
  methodology: "compounded";
  annual_risk_free_rate: 0;
  periods_per_year: 252 | 365;
  return_sampling: "calendar";
}

export const DAILY_EQUITY_TIMEZONE = "UTC";
const DAY_MS = 86_400_000;
const MAX_CALENDAR_DAYS = 200 * 366;

export function resolveBacktestStatistics(assetType?: unknown): BacktestStatisticsConfig {
  const market = typeof assetType === "string" ? assetType.trim().toLowerCase() : undefined;
  // The supported spot asset type represents crypto spot markets.
  const periodsPerYear = market === "crypto" || market === "spot" ? 365 : 252;
  return { version: 2, methodology: "compounded", annual_risk_free_rate: 0, periods_per_year: periodsPerYear, return_sampling: "calendar" };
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
  const periods = config.periods_per_year;
  const annualization = Math.sqrt(periods);
  const mean = average(returns);
  const deviation = sampleStandardDeviation(returns, mean);
  const negativeReturns = returns.filter(value => value < 0);
  const downsideRms = rootMeanSquare(negativeReturns);
  const downsideSampleDeviation = sampleStandardDeviation(negativeReturns);
  const annualPerformance = compoundReturn(mean, periods);
  const annualExcess = annualPerformance - config.annual_risk_free_rate;
  const minimumSamples = 2;

  const sharpeRatio = returns.length >= minimumSamples && deviation > 0
    ? finite(annualExcess / (deviation * annualization)) ?? 0 : 0;
  const sortinoRatio = downsideSampleDeviation > 0
    ? finite(annualExcess / (downsideSampleDeviation * annualization)) ?? 0 : 0;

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
      negative_excess_return_count: null,
      negative_return_rms: finite(downsideRms),
      negative_return_sample_standard_deviation: finite(downsideSampleDeviation),
      annualized_downside_deviation: finite(downsideSampleDeviation * annualization),
      annual_performance: finite(annualPerformance),
    },
  };
}

// Rational approximation for the normal tail (West), followed by a continued fraction.
const NORMAL_TAIL_NUMERATOR = [0.0352624965998911, 0.700383064443688, 6.37396220353165,
  33.912866078383, 112.079291497871, 221.213596169931, 220.206867912376];
const NORMAL_TAIL_DENOMINATOR = [0.0883883476483184, 1.75566716318264, 16.064177579207,
  86.7807322029461, 296.564248779674, 637.333633378831, 793.826512519948, 440.413735824752];

function normalCdf(value: number): number {
  const x = Math.abs(value);
  let tail = 0;
  if (x < 38.5) {
    const density = Math.exp(-x * x / 2);
    if (x < Math.sqrt(50)) {
      const numerator = NORMAL_TAIL_NUMERATOR.reduce((sum, coefficient) => sum * x + coefficient, 0);
      const denominator = NORMAL_TAIL_DENOMINATOR.reduce((sum, coefficient) => sum * x + coefficient, 0);
      tail = density * numerator / denominator;
    } else {
      const fraction = x + 1 / (x + 2 / (x + 3 / (x + 4 / (x + 0.65))));
      tail = density / (Math.sqrt(2 * Math.PI) * fraction);
    }
  }
  return value < 0 ? tail : 1 - tail;
}

export function calculateProbabilisticSharpeRatio(returns: readonly number[], config: BacktestStatisticsConfig): number | null {
  const n = returns.length;
  if (n < 4) return null;
  const mean = average(returns);
  const deviation = sampleStandardDeviation(returns, mean);
  if (!Number.isFinite(deviation) || deviation <= 0) return null;

  let cubes = 0;
  let fourthPowers = 0;
  for (const value of returns) {
    const centered = (value - mean) / deviation;
    cubes += centered ** 3;
    fourthPowers += centered ** 4;
  }
  // Bias-corrected sample skewness and excess kurtosis, matching MathNet 5.
  const skewness = n * cubes / ((n - 1) * (n - 2));
  const kurtosis = n * (n + 1) * fourthPowers / ((n - 1) * (n - 2) * (n - 3))
    - 3 * (n - 1) ** 2 / ((n - 2) * (n - 3));
  const sharpe = (mean - config.annual_risk_free_rate / config.periods_per_year) / deviation;
  const benchmark = 1 / Math.sqrt(config.periods_per_year);
  const variance = (1 - skewness * sharpe + (kurtosis - 1) / 4 * sharpe ** 2) / (n - 1);
  if (!Number.isFinite(variance) || variance <= 0) return null;
  return normalCdf((sharpe - benchmark) / Math.sqrt(variance));
}

export function calculateAnnualizedReturn(initialEquity: number, finalEquity: number, elapsedMs: number): number {
  if (initialEquity <= 0 || finalEquity < 0 || elapsedMs <= 0) return 0;
  const years = elapsedMs / DAY_MS / 365;
  const change = (finalEquity - initialEquity) / initialEquity;
  const logGrowth = Math.abs(change) <= 0.5
    ? Math.log1p(change)
    : Math.log(finalEquity) - Math.log(initialEquity);
  return finite(Math.expm1(logGrowth / years) * 100) ?? 0;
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

export type BacktestStatisticsMetadata = {
  version: 1 | 2;
  methodology: "coreza" | "compounded";
  annual_risk_free_rate: number;
  periods_per_year: number;
  return_sampling?: BacktestReturnSampling;
  sampling_version?: 1;
  statistics_timezone?: typeof DAILY_EQUITY_TIMEZONE;
  baseline_policy?: "first_observed_close";
  equity_timezone: typeof DAILY_EQUITY_TIMEZONE;
  probabilistic_sharpe_ratio?: number | null;
  psr_version?: 1;
  diagnostics: ReturnType<typeof calculateBacktestRisk>["diagnostics"] & Partial<ReturnType<typeof sampleBacktestReturns>["diagnostics"]>;
  trade_statistics: ReturnType<typeof calculateNormalizedTradeMetrics> & { total_orders: number; breakeven_trades: number };
};
