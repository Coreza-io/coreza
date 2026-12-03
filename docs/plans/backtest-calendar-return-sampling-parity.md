# Backtest calendar return sampling and session-date parity

Target: dev. Follow-up to [backtest statistics](backtest-statistics.md).

## Evidence and objective
Rotation backtest (AMD/AAPL/TSLA, 2018-01-08 through 2020-09-11, daily, zero costs, zero risk-free rate, 252 periods/year, split adjustment).
Coreza Compounded v1 export: 674 returns, 309 negative, mean daily return 0.0000013818417264530652, annual performance 0.0003482845114426732, annual volatility 0.00038149968331434634, downside deviation 0.00035972965950505054, Sharpe 0.9129352570, Sortino 0.9681840300, equity 100093.16.
The external benchmark reported equity 100093.91, Sharpe 0.764, Sortino 0.673. Prior export analysis identified 977 performance samples including 305 zeros; adding 303 zeros to Coreza's array approximately yields Sharpe 0.758 and Sortino 0.668. Treat this as a diagnostic experiment, not an instruction to pad to a fixed count. Reproduce the exact sample counts and boundary handling from original exports before coding; the benchmark’s final date may have multiple points. The remaining $0.75 equity difference is not reconciled.
Coreza first snapshot is 2018-01-09T05:00:00Z for the January 8 trading session; exported session_date is January 9. This is a timestamp semantics issue, not proof of wrong equity valuation.

## Scope
- Add optional calendar-day return sampling, with explicit forward fill on non-observed days and auditable metadata.
- Correct session-date labeling separately from event timestamps.
- Keep existing Coreza and Compounded formulas unchanged, along with order execution, fills, MTM, warm-up, rolling windows, cash ledger and trade statistics. Do not change actual simulation timestamps in this patch. Any fill-time or corporate-action accounting defect discovered should have a separate issue.

## 1. Reproduce and pin reference
- Use the original Coreza statistics JSON and benchmark result JSON as local regression fixtures (sanitize identifiers; do not commit credentials). Pin the benchmark version and source revision.
- Extract Strategy Equity daily performance points and replicate StatisticsBuilder's preprocessing, including date dictionary semantics, duplicate points, skipped initial points, percentage-to-decimal conversion and end-of-run sample policy. Record raw vs effective counts, dates and zero counts.
- Compare Coreza observed closes by actual trading session date, not blindly by UTC snapshot date. Independently compute both formulas using the exact arrays.
- Establish explicit expected first/last return intervals. The previous zero-padding experiment is approximate; never hardcode 303 or 977 in production. Determine if a boundary policy is required for exact benchmark parity.

## 2. Add optional configuration
In src/nodes/BacktestInit.json add statistics_return_sampling select:
- observed (default): Observed Days — existing behavior, including crypto and intraday workflows.
- calendar: Calendar Days — forward-fill prior equity on unobserved calendar dates inside the defined backtest sampling range.

Extend BacktestStatisticsConfig, DEFAULT_BACKTEST_STATISTICS, parseBacktestStatistics and metadata in coreza-backend/src/reporting/backtestStatistics.ts. Validate enum, preserve defaults for absent/empty legacy parameters. Persist effective sampling policy with methodology/version, RF and periods per year; bump convention version or add a sampling version if needed, preserving historical interpretation. Verify all execution routes (manual, batch, compiled) use same config. Avoid DB migration unless needed by existing persistence format.
Keep annualization independently configurable. For comparison with the benchmark use compounded/calendar/252; for a conventional calendar-daily series use 365 unless explicitly overridden. Document that calendar/252 is a compatibility convention, not a universal statistical correction.

## 3. Sampling implementation
Keep existing observed return calculation intact. Introduce a pure sampler producing date-keyed observations and returns from ordered snapshots. Reuse the same series for calculator and export, avoiding duplicated implementations.
- Collapse multiple observations for one statistics day to the last valid equity point, deterministically.
- Start with the first valid observed close as baseline unless a separately documented reference boundary policy requires initial capital; preserve legacy baseline. Iterate only through defined start/end bounds, with no invented pre-start or post-end return.
- For gaps between observations, emit each missing calendar date with prior equity and zero return. At next observed close compute change from carried equity; do not split the actual price change across gap days.
- Distinguish synthetic observations from real samples (is_forward_filled, source timestamp/date; synthetic observation timestamp must not claim a real market event). Do not fabricate fills, dividends or cash snapshots. Missing expected trading sessions should be flagged rather than silently treated as confirmed holidays; document the policy.
- Use calendar date arithmetic, not local 24-hour milliseconds across DST. Preserve original snapshot instant. Keep UTC observed semantics for legacy mode; define calendar bucketing timezone and boundary behavior explicitly. If session-aware calendar bucketing is introduced, isolate it and test it.
- Do not write synthetic points into broker equity arrays, portfolio snapshots, trade logs or existing charts by default. Perform sampling only at statistics/reporting time, O(observations + output days), with bounded range and validation of chronological/finite data.
- Feed selected returns to existing calculateBacktestRisk. CAGR in compounded mode must still use actual elapsed time, not padded sample count. Preserve existing observed-mode CAGR. Define behavior for legacy methodology with calendar sampling (use calendar elapsed time or explicitly reject unsupported combination rather than accidentally changing duration).
- Drawdown stays on actual observed equity; no rounding to imitate benchmark display rounding.

## 4. Session-date semantics
Inspect BacktestSession.ts buildSnapshotTimestamp, market bar envelope, historical data timestamp normalization, reporting/equityOhlc.ts and export mapping. Identify actual call sites in current dev before implementation.
- Distinguish trading session_date (exchange calendar), snapshot_timestamp (actual instant), and statistics_date (bucket label). Optionally expose bar start/end if available.
- For US daily candles whose end timestamp is midnight next day in America/New_York, derive session date from authoritative bar/session metadata or documented interval semantics. January 8 close must label January 8, while original January 9 05:00Z timestamp stays unchanged.
- Never apply a universal minus-one-day or fixed timezone offset. Test DST, early close, holidays, crypto UTC daily bars, intraday and mixed markets. Define fallback when session identity is unavailable; do not assert guessed session dates.
- Do not change scheduler, fill time, OnBar or execution ordering as part of an export label correction.
- Keep historical exports understandable; add explicit new fields or version semantics rather than silently reinterpreting persisted dates.

## 5. Diagnostics and UI/export
- Persist return_sampling, statistics_timezone, effective range, observed day count, synthetic day count, total return count, zero/positive/negative counts, missing expected session count where known, baseline policy, mean, volatility, downside and annualization.
- Export exact selected series, including synthetic marker, daily_return in decimal units and source observation metadata; first baseline return null. Retain observed equity export or clearly separate selected statistics series. Export and persisted metrics must reproduce each other.
- Display sampling methodology alongside Compounded v1/version and annualization in results UI. No retroactive recalculation of old results.
- Keep cash/positions fields nullable for synthetic observations unless explicitly marked as carried values.

## 6. Tests
- Pure sampler: Friday close 100, Monday close 103 => observed [0.03], calendar [0,0,0.03]; same terminal equity. Holiday gap; leap day; DST; duplicate timestamps; multiple same-day observations; zero/negative equity guard; missing/empty inputs; single observation; boundary dates; no synthetic days outside range.
- Legacy observed fixtures must preserve prior results and existing default configuration. Test both methodologies and 252/365 annualization, nonzero RF, and no-downside cases; ensure no NaN/Infinity persistence.
- Session tests: Jan 8 2018 US daily bar ends Jan 9 05:00Z but session label Jan 8; summer DST midnight 04:00Z; Friday/holiday, early close; crypto and intraday untouched. Verify final Sep 11 session label.
- Integration: same config across compiled/manual/batch paths, same selected array in export and calculator, stable trade count 19, orders 39, wins 13, losses 6, equity 100093.16, no change to existing actual equity curve or fill events.
- Reference acceptance: reproduce exact metrics for identical arrays within 1e-10 ordinary finite tolerance. With current different provider equity data, expect calendar-mode Sharpe near 0.758 and Sortino near 0.668 if previous sample experiment is reproduced; compare to the benchmark 0.764/0.673 and explain residuals, not force targets. Confirm actual calendar count through boundary analysis. No promise of exact parity on differing data.
- Run reporting/backtest regressions and benchmark large intraday and long daily datasets. No meaningful hot-loop regression.

## Suggested files
- coreza-backend/src/reporting/backtestStatistics.ts (configuration, sampler, diagnostics)
- coreza-backend/src/backtest/simBroker/index.ts (integration)
- coreza-backend/src/backtest/simBroker/interfaces.ts, BacktestExecutor.ts (configuration propagation if needed)
- coreza-backend/src/backtest/session/BacktestSession.ts (inspect timestamp semantics; only metadata changes if required)
- coreza-backend/src/reporting/equityOhlc.ts and existing statistics export path (verify actual export call site)
- src/nodes/BacktestInit.json
- src/components/backtest/PerformanceMetricsCard.tsx
- existing statistics, reporting, and backtest tests; add focused sampler fixtures.

## Rollout
1. Reproduce exports and boundary behavior.
2. Add sampler/config/diagnostics with observed default.
3. Correct session labels separately and test.
4. Verify end-to-end export and metrics; document remaining data-provider/dividend differences.

## Implemented sampling conventions

- Observed Days is the default. Both modes use the last observed equity on each UTC date. Calendar Days carries equity forward only between the first and last observed UTC dates. The first close is the baseline. Intervals following a nonpositive close have no return. Calendar sampling accepts up to 73,200 dates.
- The export keeps actual equity and cash in `daily_equity`. The `statistics_series` contains the exact selected return inputs, with each forward-filled point marked and linked to its source close. A synthetic point has no market timestamp, cash, or position value. A gap identifies an unobserved date. Expected trading sessions remain unknown because the daily reporting input includes no exchange calendar.
- The `statistics_date` is the UTC day bucket. For Alpaca daily stock candles, `session_date` identifies the New York date immediately before the exclusive availability boundary. The backtest checks that this date agrees with the source candle date before enabling the label. This accounts for local midnight and daylight saving time while preserving the original timestamp. Older exports retain the original date label under the `legacy_utc_bucket` policy.
- Periods per year remain configurable. Use 365 for a conventional calendar-daily series. Using 252 periods with Calendar Days is a benchmark comparison convention. Calendar Days uses actual elapsed time for CAGR under either methodology. Observed Days retains each methodology’s existing duration convention. Drawdown continues to use actual observations.
- The original benchmark export and transaction ledgers are needed to establish exact boundary parity and reconcile the equity difference.
