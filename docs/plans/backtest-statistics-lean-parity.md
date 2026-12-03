# Backtest statistics accuracy and LEAN parity

Target: dev. Documentation-only plan; implementation to follow in a separate change.

## Baseline (2026-12-03)
Tech Momentum Winner Rotation, AMD/AAPL/TSLA, 2018-01-08–2020-09-11, daily, $100,000, one share, zero fees/slippage, zero risk-free rate, split-adjusted configuration as discussed.
Coreza: equity $100,093.16, Sharpe 0.91, Sortino 0.87, 19 closed trades, 13 wins, 6 losses, max drawdown 0.06%, profit factor 8.33.
LEAN: equity $100,093.91, Sharpe 0.764, Sortino 0.673, 39 orders, win rate 68% rounded, drawdown 0.100%, profit-loss ratio 3.85, expectancy 2.320.
Ten previously visible trades matched symbol and dates. All trades and actual daily returns have not yet been reconciled. Final equity difference $0.75; do not assume dividends account for it.

## Phase 1 — Diagnose before changing formulas (P0)
- Inspect coreza-backend/src/backtest/simBroker/index.ts: getMetrics, resampleToDailyReturns, calculateSharpeRatio, calculateSortinoRatio, standardDeviation.
- Inspect coreza-backend/src/backtest/session/BacktestSession.ts: broker market updates and post-timestamp equity snapshot. Ensure one final portfolio observation per event timestamp, no warm-up samples, no stale held-symbol mark, no double counting with explicit update_mtm.
- Export unrounded timestamped daily closing equity and returns from Coreza and LEAN (actual performance series, not weekly chart). Record timezone, initial equity, daily sample count, missing dates, mean, sample standard deviation, negative count, downside RMS, negative sample SD, annualization and risk-free rate. Use decimal return units.
- Compare daily equity and returns by trading session; inspect largest differences, first/last day, holiday/weekend policy and corporate actions. LEAN StatisticsBuilder skips first two performance points; do not blindly skip two Coreza equity points: match return intervals.
- Confirm fill timestamps represent when close becomes available; investigate any look-ahead separately. Reconcile $0.75 with price marks, fills, dividends and cash ledger. No artificial adjustment to match final value.
- Run both formulas on identical deterministic return arrays and then both exported arrays; distinguish formula vs input differences. Retain evidence in regression fixtures without credentials.

## Phase 2 — Isolated statistics module (P1)
Extract pure helpers into proposed coreza-backend/src/reporting/backtestStatistics.ts; keep SimBroker.getMetrics as integration boundary. Preserve current persisted keys, units and existing default behavior. No order/fill/rolling-window changes. Add optional versioned statistics configuration: methodology (coreza/lean-compatible), annual risk-free rate (decimal, default 0), periods per year (default existing 252; explicit 365 for crypto, other values configurable). Validate finite rates > -1 and positive annualization. Wire BacktestInit definition, config/interfaces, batch/manual/session paths, persisted settings and results metadata; avoid schema migration unless actually required.
- Coreza Sharpe: sqrt(N) * mean(daily excess returns) / sampleSD(daily excess returns). Daily RF = (1+annualRF)^(1/N)-1.
- LEAN-compatible Sharpe: ((1+mean(raw returns))^N-1-annualRF)/(sampleSD(raw returns)*sqrt(N)).
- Coreza Sortino: downside RMS of negative excess returns only, annualized as currently implemented.
- LEAN-compatible Sortino: sampleSD(raw returns < 0)*sqrt(N), same numerator as LEAN Sharpe. Zero variance/insufficient samples => 0 in LEAN mode; preserve existing legacy guards; never persist Infinity/NaN. Document threshold, sample counts and no-downside policy.
- Historical risk-free model is optional follow-up (LEAN defaults to historical US Primary Credit Rate). Start with fixed annual rate only; no silent substitution of current rates or remote network calls in hot path.
- CAGR: calendar elapsed days / 365 in LEAN-compatible mode, preserve legacy convention by default. Handle zero duration/nonpositive equity explicitly.
- Drawdown: preserve unrounded peak-relative percentage, distinguish LEAN display rounding (fraction rounded to 3 decimals before percentage). Do not change Coreza accuracy to mimic display.
- Add optional diagnostics: return sample count, mean, annualized volatility, downside deviation, annual performance, applied RF, periods/year, convention version. Expose full precision in export; UI can format.

## Phase 3 — Reporting definitions (P2)
- Keep profit factor (gross winning net P&L / absolute losing net P&L) and monetary expectancy (average closed trade P&L).
- Add profit-loss ratio and normalized expectancy, explicitly define units. For strict LEAN parity use trade returns normalized by running capital and LEAN transaction classification; dollar average-win/loss ratio is an approximation, label accordingly.
- Clarify total orders vs closed trades and break-even treatment; do not change classifications silently.
- Label annual volatility, expectancy currency and methodology in PerformanceMetricsCard; preserve older results without retroactive recalculation.

## Tests and acceptance
- Unit fixtures: mixed returns, all positive, all negative, constant, zero, one sample, 29/30 samples, tiny volatility, fixed RF 0 and nonzero, 252/365 annualization. Negative returns [-.01,-.02,-.03] have RMS .02160246899 and sample SD .01. Independently compute expected values; compare same-array formulas within 1e-10 absolute tolerance for ordinary finite values.
- Equity sampling fixtures: multiple symbols at same timestamp, intraday points, session timezone/DST, missing sessions, initial baseline, warm-up, final snapshot, batch vs manual. Preserve chronological order; avoid sorting/allocation in hot loop unless evidence demands it.
- Integration: rerun rotation strategy with identical fees, slippage, RF, adjustment and dates; compare all trade rows, holdings/cash, order counts, unrounded equity. Establish any residual data-provider/corporate-action differences explicitly.
- Acceptance: same return inputs + same conventions reproduce reference metrics within tolerance; no NaN/Infinity persisted; legacy defaults retain results; no trading changes; existing backtest and reporting tests pass. Do not hardcode 0.764/0.673 as targets on differing equity series.
- Rollout: diagnostics first, then isolated calculator/config, then reporting enhancements. Keep legacy default until validated; make LEAN mode opt-in and versioned. Run existing performance suite to ensure no meaningful regression.

## Source references
- Coreza: https://github.com/Coreza-io/coreza/blob/dev/coreza-backend/src/backtest/simBroker/index.ts
- Coreza session: https://github.com/Coreza-io/coreza/blob/dev/coreza-backend/src/backtest/session/BacktestSession.ts
- LEAN: https://github.com/QuantConnect/Lean/blob/master/Common/Statistics/PortfolioStatistics.cs
- https://github.com/QuantConnect/Lean/blob/master/Common/Statistics/Statistics.cs
- https://github.com/QuantConnect/Lean/blob/master/Common/Statistics/StatisticsBuilder.cs
- https://github.com/QuantConnect/Lean/blob/master/Common/Data/InterestRateProvider.cs
Pin source revisions and actual cloud LEAN version when building regression fixtures.

## Statistics conventions in version 1

- Backtest Init defaults to Coreza, a fixed annual risk-free rate of `0`, and `252` periods per year. LEAN-compatible mode and other annualizations are opt-in. Enter `365` for daily markets that trade every day. The methodology and resolved settings are recorded with each new report.
- Both methodologies use the last equity observation of each observed UTC date. The first close is the baseline, and dates without a close contribute no samples. Return intervals following a nonpositive previous close are omitted. The chart's first-day return from initial capital remains a separate value. **Export** downloads the UTC date, actual closing observation timestamp when recorded, full-precision equity, cash, positions value, decimal returns, and calculator diagnostics. Older snapshots may have only a date.
- Coreza keeps its 30-return minimum, `1e-8` deviation floor, and negative excess return RMS for Sortino. Positive excess with no downside is stored as `null`. LEAN-compatible Sharpe uses at least two raw returns and their sample standard deviation. Its Sortino uses the sample standard deviation of negative raw returns and reports zero with fewer than two negatives or zero downside variance. LEAN-compatible CAGR uses observed elapsed days divided by 365 and is zero for zero duration, nonpositive initial equity, or negative final equity. Drawdown remains an unrounded peak-relative percentage. LEAN rounds the drawdown fraction to three decimal places for display.
- Profit factor uses closed-trade net P&L. Monetary expectancy is mean net P&L per closed trade. The profit-loss ratio divides average winning return by the magnitude of average losing return, with each trade's return measured against running realized capital just before the close. Normalized expectancy is `win rate × profit-loss ratio − loss rate`, in average-loss units. Both normalized metrics are undefined without a usable average loss. Break-even trades are included in the closed-trade count and classified as neither wins nor losses. Order count is the number of broker tickets. These calculations use Coreza's closed-trade ledger and classification.
- Batch replay marks all symbols before strategy execution and samples after the timestamp completes, outside warm-up. Manual reporting refreshes the last observation after downstream orders and mark-to-market actions without adding a sample. The replay clock uses candle availability. Trade timestamps are candle timestamps, while fill records distinguish the source and event clocks. Execution and fill rules are unchanged.

Formulas were traced against the public LEAN source at [`bbcf0cbc`](https://github.com/QuantConnect/Lean/tree/bbcf0cbc645931a276c63f0833f48812c1e2e738/Common/Statistics). The baseline's actual cloud LEAN version, daily performance series, and full fills and cash ledger are still needed to reconcile its returns and final equity difference.
