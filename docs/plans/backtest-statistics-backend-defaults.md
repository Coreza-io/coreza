# Backend-only backtest statistics policy

Target: dev. Follow-up to [backtest statistics](backtest-statistics.md) and [calendar return sampling](backtest-calendar-return-sampling-parity.md). Where they propose user-selectable statistics settings, this plan supersedes those UI/configuration decisions.

## Goal
Simplify BacktestInit: statistics are engine policy rather than strategy inputs. Use a single compounded calculation methodology for all new backtests. Resolve annualization and sampling centrally in the backend, with no user-facing statistics settings.

## Effective defaults
- Methodology: compounded.
- Annual risk-free rate: 0 (decimal).
- Return sampling: calendar days, forward-fill prior equity on missing dates within the established sampling range.
- Periods/year: stocks 252, crypto 365, forex 252.
- Version: statistics convention v2.
- Calendar sampling with 252 for stocks/forex is an intentional benchmark comparison convention, not a universal annualization rule. Crypto uses 365. No external historical risk-free rate provider in scope.
- Use an explicit asset-type mapping based on the normalized backend asset type, not UI labels. Inspect supported asset types in current dev; define and test a documented fallback for absent legacy values (252 with existing equity convention), and do not silently classify mixed-market portfolios as crypto. Mixed-market policy is out of scope unless already supported; document deterministic handling.

The backend treats the normalized `crypto` and `spot` asset types as 365-period markets. Stocks, forex, omitted values, and unrecognized values use 252. The asset type applies to the entire backtest.

## Implementation
1. Inspect current dev, including whether the calendar sampler and session-date changes from the preceding plan have landed. If absent, implement and validate that plan's sampling/boundary work first or in the same change. Do not hardcode a return sample count or add arbitrary zero returns to match a reference.
2. In coreza-backend/src/reporting/backtestStatistics.ts, create one backend policy resolver, e.g. resolveBacktestStatistics(assetType). Keep constants and asset mapping in this module. Remove branching between arithmetic and compounded calculations for new runs. Keep compound annual performance, sample standard deviation, sample SD of raw negative returns for Sortino, zero-denominator handling, finite-value guards and elapsed-calendar-time CAGR. Retain diagnostics and explicit sampling metadata. Do not introduce changes to the established compounded formulas.
3. In src/nodes/BacktestInit.json remove statistics_methodology, statistics_risk_free_rate, statistics_periods_per_year and statistics_return_sampling if present. Remove associated help text and any dedicated controls. Retain all trading/execution settings. No replacement UI, advanced toggle, or DB configuration table.
4. Trace config propagation through BacktestExecutor.ts, simBroker/interfaces.ts, simBroker/index.ts, session and compiled/manual/batch execution routes. Resolve the policy once per run from trusted backend asset configuration; reuse the same effective policy for metrics, persisted settings and exports. No client-side override or expression evaluation of retired statistics keys. Remove obsolete parsing, types, conditionals and dead references only after checking call sites. Keep legacy inputs tolerated, even invalid stale values, but ignored for new backtests; workflow import/load/save must not fail.
5. Keep observed equity snapshots, fills, orders, cash, positions, warm-up, RollingWindow and scheduler unchanged. Calendar fill is statistics-only. Preserve actual snapshot timestamps and distinguish session date, statistics date and synthetic points per the previous plan. Do not mutate persisted actual equity curves or introduce synthetic trades.
6. Historical results: retain stored metric values and their original methodology, version, sampling and annualization. Continue supporting old metadata in readers/exporters; do not relabel old Coreza results as compounded. No retroactive recalculation, destructive migration or changes to saved trade logs. Rerunning an old workflow is a new run using the new policy and can produce different risk metrics.
7. Results UI may show read-only effective methodology, risk-free rate, periods/year and sampling in metadata or export, but not editable controls. Keep volatility, profit-loss ratio, expectancy, order count and existing trade statistics intact. Update docs and release notes to explain the intentional change in defaults.

## Tests and acceptance
- Resolver: stock=252, crypto=365, forex=252; normalized enum values, absent legacy asset type and supported fallback; all use compounded/calendar/zero RF. Verify configuration cannot be overridden by old workflow keys or request parameters.
- Existing workflow with legacy coreza/observed or custom RF/periods loads and reruns successfully with new defaults; historical result remains unchanged and correctly labeled.
- Same compounded return arrays produce identical results to existing compounded formula implementation within numerical tolerance. Test small samples, zero variance, all positive/negative returns, nonfinite input guards and calendar-based CAGR. Verify no NaN/Infinity persisted.
- Calendar fixtures: Friday to Monday, holidays, leap day, DST, missing expected sessions, duplicate timestamps, first and last sample boundaries, crypto daily and intraday. Validate selected exported returns reproduce persisted Sharpe/Sortino.
- Integration across compiled, manual and batch: same policy, same trades and actual equity snapshots. BacktestInit no longer exposes statistics inputs. No additional network calls or meaningful hot-path overhead.
- Momentum rotation reference (2018-01-08 to 2020-09-11, AMD/AAPL/TSLA, zero fees/slippage): Coreza equity $100,093.16, 39 orders, 19 closed trades, 13 wins, 6 losses unchanged for identical data and execution settings. Prior zero-padding experiment suggests calendar/252 Sharpe ~0.758, Sortino ~0.668 versus the benchmark’s 0.764/0.673. These are illustrative targets, not hardcoded acceptance values; derive exact results from actual calendar boundaries and exported inputs. Residual $0.75 equity gap remains a separate data/corporate-action reconciliation.
- Run existing backend/frontend tests and typechecks; ensure historical metadata parsing remains compatible. No changes to live metrics methodology in this patch unless separately scoped.

## Suggested files
- coreza-backend/src/reporting/backtestStatistics.ts
- coreza-backend/src/backtest/simBroker/index.ts
- coreza-backend/src/backtest/simBroker/interfaces.ts
- coreza-backend/src/backtest/BacktestExecutor.ts
- coreza-backend/src/backtest/session/BacktestSession.ts (inspect only unless propagation requires changes)
- src/nodes/BacktestInit.json
- results UI/export readers and existing backtest statistics tests (discover actual paths in dev)
- docs/portfolio-calculations.md and related documentation if applicable

## Rollout
Verify current implementation and calendar sampler prerequisites; centralize policy; remove controls and legacy calculation path; preserve old metadata readers; run regression/reference tests; document behavior. No trading-engine refactor and no new settings table.
