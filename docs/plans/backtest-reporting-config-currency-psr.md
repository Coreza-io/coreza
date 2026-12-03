# Backtest reporting: configuration accuracy, currency, equity and PSR

Target: dev. Follow-up to the Compounded v2 statistics policy. BacktestInit keeps its existing controls.

## 1. Baseline and scope

Reference: AMD/AAPL/TSLA momentum rotation, 2018-01-08 to 2020-09-11, $100,000 initial capital, Alpaca daily split-adjusted data, zero commission/slippage. Latest Coreza screenshot: equity $100,093.16, net equity gain $93.16, Sharpe 0.76, Sortino 0.67, 39 orders, 19 closed trades, 13 wins, 6 losses, win rate 68.42%. Reference-engine comparison: equity $100,093.91, Sharpe 0.764, Sortino 0.673, PSR 33.200%. Coreza PSR is not yet calculated. Currency is blank. Settings shows commission 1.00% and slippage 0.10% despite zero-cost execution.

Objectives:
- Preserve explicit zero transaction costs and ensure persisted settings describe effective execution.
- Render model-specific units and a complete immutable configuration snapshot.
- Resolve/persist base currency and format monetary results correctly.
- Add Equity as first top summary metric; add PSR to summary, detailed metrics and export.
- Preserve historical records and existing Compounded v2 Sharpe/Sortino, sampling, CAGR and annualization conventions. No trading-engine refactor, new statistics settings, or live-statistics formula changes.

## 2. P0 — Audit and fix numeric configuration

Verified in coreza-backend/src/backtest/BacktestExecutor.ts: parseFloat(params.slippage_value) || 0.001 and parseFloat(params.commission_value) || 0.01 replace explicit zero with defaults. Those config values are persisted as commission_rate/slippage_rate. Yet actual latest trade costs are zero: trace actual effective SimBroker configuration and all initialization/override paths before attributing this solely to UI.

- Inspect BacktestInit definition, parameter resolution, BacktestExecutor, SimBroker constructor/config merging, session/manual/batch/compiled paths and persistence. Identify which path actually supplies zero fees and why the stored settings differ.
- Resolve numeric values once using a shared strict parser. Preserve numeric 0 and string "0"/"0.0"; absent/blank values may use documented existing defaults. Reject nonfinite, malformed and negative transaction cost values with clear validation errors (unless a supported model explicitly permits rebates, in which case document and test that policy). Do not use truthiness or parseFloat partial parsing. Avoid coercing booleans/objects.
- Confirm percentage model units (fraction vs percent), per-share, flat/fixed and any other supported model IDs from current source; do not introduce unit conversions into execution unless a separately demonstrated bug requires it.
- Persist the actual normalized config passed to the broker, not raw node values or a second independently parsed config. Where overrides are legitimate, record final effective values or explicit configuration-change events; do not pretend a single snapshot represents dynamic costs if these are supported.
- Audit nearby truthiness defaults for financial settings (including initial capital), but keep changes scoped and maintain documented validation. Do not turn invalid zero initial capital into an accepted run.
- Test both displayed settings and real fills with zero, missing and nonzero costs across all supported paths.

## 3. P0 — Immutable backtest configuration snapshot and Settings tab

Verified src/hooks/useBacktestResults.ts selects legacy numeric commission_rate/slippage_rate fields. src/pages/BacktestResults.tsx multiplies both by 100 and appends %, incorrectly treating per-share dollar cost as a rate.

- Inspect current schema, migrations, existing run metadata/config JSON and write/read paths. Reuse a suitable persisted JSON field if available; otherwise introduce a minimal additive nullable versioned configuration snapshot (proposed backtests.execution_config JSONB), following repo migration conventions and generated types. Do not persist credentials, tokens or broker secrets. Apply normal RLS/ownership policies. Do not change old migration files.
- Snapshot effective initial capital, dates, asset type, provider, nonsecret data feed, symbols, interval, warm-up days, adjustment, fill model, commission model/value, slippage model/value, short-selling flag, portfolio base currency and effective statistics policy/version as applicable. Include only known fields. Persist at initialization and ensure completion/reporting uses same snapshot; do not read the current workflow as historical truth.
- Keep legacy rate fields for compatibility where needed, but do not interpret model-specific values as percentages without model evidence. For old runs lacking a snapshot, show available verified values and unknown for ambiguous model/units. Do not infer zero configured fees from zero realized fees or retroactively overwrite old settings.
- Extend result hook/types and settings presentation. Model-aware formatting: percentage fraction 0.001 => 0.10% if that is the engine convention; per share 0.01 USD => $0.01/share; fixed costs => amount per order/fill according to actual semantics; none => None/zero. Explicit zero must remain visible. Unknown model => raw value with unit unknown or unavailable; no fabricated %.
- Display provider, symbols, warm-up, adjustment, fill model, effective fee/slippage models and values, base currency and read-only statistics metadata alongside existing date/capital/frequency fields. Keep layout responsive.

## 4. P1 — Base currency and monetary formatting

Verified results header uses metrics.base_currency || "—"; inspected backtest metrics persistence does not populate base_currency. Earlier export currency was null. Current top-card currency formatter uses locale number formatting without currency units.

- Resolve portfolio denomination once from trusted simulated account/broker/asset configuration. For supported Alpaca US stock simulation, USD is the known denomination. For crypto use actual simulated account denomination (e.g. USDT/USDC if configured), not blindly symbol suffix. Forex uses account currency. Inspect whether simulator actually supports currency conversion or multi-quote portfolios; do not label mixed-currency totals as converted USD. If denomination cannot be established, keep unknown explicitly rather than guessing. No new BacktestInit controls unless required in a separate scoped multi-currency change.
- Propagate base currency to persisted configuration and metrics, result/export DTOs, and chart/table formatters. Reuse existing base_currency schema if present; add nullable field only if necessary. Resolve one authoritative source and ensure metadata consistency. Preserve existing live results behavior; shared formatter changes must not break live currency or inferred-capital handling.
- Reuse or create a shared currency formatter: ISO fiat via Intl.NumberFormat currency style (with sensible locale and precision), non-ISO crypto units via numeric formatting plus currency code, safe fallback to numeric display with unknown currency. Handle zero, negative, null and nonfinite values; do not render unknown values as dollars. Retain sufficient price/fee precision for low-priced assets and per-share costs.
- Apply to header, top cards, detailed performance metrics, equity chart/tooltips, initial capital, trade table P&L/prices/fees when denominated in known currency, and exports. Distinguish quote currency from portfolio base currency where applicable. Ratios and percentages must not receive currency formatting.
- Historical backtests: display stored base currency if known; only derive from authoritative immutable metadata when safe, otherwise unknown. No destructive backfill.

## 5. P1 — Probabilistic Sharpe Ratio

The reference implementation at revision `bbcf0cbc645931a276c63f0833f48812c1e2e738` uses MathNet Numerics 5.0.0. It compares observed per-period Sharpe with an annual Sharpe benchmark of 1 divided by the square root of periods per year. PSR estimates confidence in exceeding that benchmark from sample skewness, excess kurtosis and sample size.

Implement a pure helper in coreza-backend/src/reporting/backtestStatistics.ts, called with the exact effective Compounded v2 return series already used by calculateBacktestRisk (including calendar forward-fill days). Do not derive PSR from rounded annualized Sharpe or equity chart candles.
- Use sample standard deviation and the bias-corrected sample skewness and excess kurtosis from MathNet Numerics 5.0.0.
- Let N be the effective periods per year, n the number of returns, s the per-period Sharpe with risk-free rate divided by N, b the benchmark 1 / sqrt(N), g the sample skewness and k the excess kurtosis.
- The estimator standard deviation is sqrt((1 - g*s + ((k-1)/4)*s^2)/(n-1)). PSR is the standard normal CDF of (s-b)/estimateSD. Coreza displays an unavailable value for fewer than four samples, zero return variance or an invalid estimator variance.
- Use a numerically stable tested standard normal CDF implementation (reuse dependency if available; no heavy dependency solely for this). Keep O(n) computation in final statistics, not per bar. Guard small samples, zero variance, nonfinite moments, invalid radicand, zero denominator and extreme tails. Never persist NaN/Infinity. Output decimal probability in [0,1] or null when unavailable.
- Keep benchmark fixed in backend (annual Sharpe 1); no user settings. Persist probabilistic_sharpe_ratio in decimal units, and optionally diagnostics for observed Sharpe, benchmark, sample count, skewness, kurtosis convention and estimator deviation. Store PSR calculation version separately if useful; do not change Compounded v2 version solely for an additive metric unless required by existing version semantics.
- Extend SimBroker metrics/interface, result persistence and retrieval, statistics JSON export and performance UI. Inspect existing metrics schema first and use additive nullable migration if required. Historical results without PSR show —, not 0%. Display decimal 0.332 as 33.20%, converting exactly once. Add tooltip explaining benchmark and statistical interpretation.
- Reference test: independently recompute PSR on the pinned reference export to reproduce 33.200% at displayed precision; calculate Coreza PSR from its own selected returns, which may differ because provider data and sample boundaries differ. Do not hardcode 33.200% or use it as an exact target for differing return series.

## 6. P1 — Top summary Equity and PSR

In src/pages/BacktestResults.tsx use existing persisted metrics.final_portfolio_value as the authoritative final equity for completed backtests. Equity includes cash and marked positions, not just realized P&L. Do not recompute from rounded net profit or closed trades. If missing, display unavailable or a clearly documented reliable final-snapshot fallback; do not substitute initial capital as final equity.
- Proposed order: Equity, Net Profit, Total Return, Sharpe Ratio, PSR, Win Rate.
- Equity example $100,093.16; net profit $93.16; total return 0.09%; Sharpe 0.76; PSR actual computed percentage; win rate 68.42%.
- Use responsive existing card styles, currency-aware formatting and existing accessibility conventions. Equity color based on gain/loss relative to starting capital if color is used, not whether absolute equity is positive. Retain detailed Final Portfolio Value and existing metrics.
- Backtest-specific additions should not accidentally alter live reporting. Preserve loading/error/empty state and historical results; PSR is optional for live unless separately implemented.

## 7. Files / integration points

Verified paths:
- coreza-backend/src/backtest/BacktestExecutor.ts
- coreza-backend/src/reporting/backtestStatistics.ts
- coreza-backend/src/backtest/simBroker/index.ts
- coreza-backend/src/backtest/simBroker/interfaces.ts (verify exact current types)
- src/hooks/useBacktestResults.ts
- src/pages/BacktestResults.tsx
- src/nodes/BacktestInit.json (inspect models only; no new statistics controls)

Discover exact current PerformanceMetricsCard, TradesTable, EquityCurveChart, shared formatting, export, database schema/type and test paths before implementation. If a database migration is necessary, coordinate backend/frontend deployment so new fields are available before selects depend on them. Keep changes additive and avoid unrelated refactors.

## 8. Regression tests and acceptance

- Numeric parser: 0, "0", "0.0", missing, blank, valid positive, negative, invalid text, NaN/Infinity, bool/object. Explicit zeros preserved in actual broker and persisted snapshot; nonzero commission/slippage still applied correctly.
- Configuration snapshot: exact effective values round-trip; current workflow edit after backtest does not alter displayed historical settings; stale legacy values do not override engine statistics defaults; no secrets in snapshot/export.
- Fee formatting: percentage, per-share, fixed/none, zero, missing and unknown legacy model. Validate units against engine model definitions.
- Currency: USD stock run, supported crypto/account denomination, unknown currency, negative/zero money, price precision, missing metadata, no double symbols, live shared UI regression.
- PSR: compare independently verified MathNet reference vectors with skewed/heavy-tailed returns, ordinary mixed returns, constant, all positive/negative, 0–4 samples, near-zero volatility, extreme tails, 252/365 and calendar forward fills. Verify units and null vs zero UI; exact same series reproduces stored value within documented tolerance (e.g. 1e-8 for CDF implementation).
- Integration: all execution paths use the same effective config and reporting data; reference zero-cost rotation still yields $100,093.16 equity, $93.16 gain, 39 orders, 19 closed trades, 13 wins/6 losses, Sharpe ~0.76 and Sortino ~0.67 on identical data. If fixing a real nonzero-cost execution bug changes other runs, reconcile and document rather than masking changes. Compare PSR only for comparable inputs.
- UI: Equity first, PSR visible in summary/detail/export, USD header for verified US stock run, zero configured costs displayed as $0.00/share and 0.00% for the actual models, no misleading legacy defaults.
- Run backend/frontend tests, typechecks and build; verify historical results and exports, no unnecessary DB reads in hot loop or meaningful performance regression.

## 9. Rollout and boundaries

1. Diagnose zero-cost inconsistency and effective config persistence first.
2. Add immutable configuration/currency metadata and model-aware settings rendering.
3. Implement and independently validate PSR; persist/export metric.
4. Update top summary and detailed UI; run complete regression.
5. Document compatibility and migrate schema only as needed.

Do not change Sharpe/Sortino formulas, calendar sampling, annualization, warm-up, RollingWindow, scheduler, fill timestamps, corporate-action accounting or live statistics in this patch. The remaining $0.75 equity difference and session timestamp investigation are separate work.

## Implementation notes

- The simulator charges zero under the None models. Previously, the legacy fields could retain defaults for those models, and Settings formatted both fields as percentages. New runs store the effective values and their models in the reporting header’s versioned configuration. Historical fields with unknown models display their stored amounts with units marked unknown.
- New runs save the requested frequency and record whether eligible intraday data is restricted to the regular trading session. Historical runs with the default daily frequency and no configuration snapshot show it as unverified.
- Fixed commission is charged per fill. Fixed slippage applies per unit. Alpaca stock metadata provides a known USD denomination. Other providers and asset types with unknown denomination display numerical values without a currency symbol.
- PSR uses the existing Compounded v2 series and West’s normal-tail approximation. The comparison run’s return series and fills were unavailable for reconciliation.
