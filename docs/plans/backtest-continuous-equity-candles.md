# Backtest continuous equity candles

Target branch: dev. Documentation-only implementation plan.

## Problem and evidence
For the AMD/AAPL/TSLA momentum rotation backtest ending 2020-09-11, Coreza's final weekly candle (September 7–14, UTC) is green although the period return is negative. Coreza's first observed equity in the bucket is $100,078.99, high $100,093.16, low $100,078.99, close $100,093.16, four samples. Previous weekly close was reported as $100,108.36. Thus the observed open-to-close change is +$14.17, while the close-to-close change is -$15.20 (~-0.0152%). September 7 was a market holiday. Prior export comparison reconstructed a red LEAN candle for the equivalent bucket with open/high about $100,109.11, low $100,079.74 and close $100,093.91. Revalidate these figures against retained exports when constructing fixtures. LEAN maintains a running equity bar and samples portfolio valuations; its exact proprietary frontend aggregation is not verified. This change is intended to improve visual comparability, not claim exact LEAN rendering parity.

## Root cause
src/lib/equityChartData.ts buildEquityChartData currently groups actual observed OHLC by UTC buckets, sets the open to first observed equity, then calculates returnPct relative to the preceding bucket close (initial capital for the first bucket). Multi-sample candle direction uses open-to-close while the histogram uses close-to-close. A holiday, gap, or first observation after a price move can cause opposite signs. Backend coreza-backend/src/reporting/equityOhlc.ts preserves observed extrema correctly; do not change it.

## Desired behavior
For completed backtest candle charts, make continuous equity-change candles the default, with no extra user configuration. Apply consistently to supported 1D, 1W, 1M and auto-resolved intervals. Preserve observed source OHLC separately; the plotted open is a constructed baseline, not an observed market valuation.
- For each existing bucket in chronological order, select the previous observed bucket close; for the first bucket use known valid positive initial capital if available.
- If no valid baseline exists, fall back to observed open, retain unavailable return as null, and do not invent initial equity.
- Display open = baseline (when available), high = max(baseline, observed high), low = min(baseline, observed low), close = observed close. Preserve all observed extrema including original open. Do not create synthetic buckets, timestamps or observations.
- Keep returnPct and returnBaseline calculations unchanged; candle color must agree with the sign of close-to-close return whenever a valid positive baseline exists. Equal open/close uses neutral rendering as supported by the chart.
- Do not introduce calendar forward-fill points into the chart from the statistics sampler. Keep gaps and returnSpansGap metadata intact; explain when a return spans multiple periods.
- For the first bucket with inferred rather than confirmed initial capital, respect existing inferred-capital semantics; label it if used and do not claim a known baseline.
- Preserve line chart values, histogram values, existing interval selection, zoom/reset, chronological order, sample counts, and legacy close-only fallback. Do not enable candle charts for historical runs with incomplete observed OHLC merely because a baseline exists.
- Keep live chart behavior unchanged (including provisional candles, flat-bucket filtering and sparse observations). If backtest/live share rendering code, explicitly scope continuous transformation to backtest mode. Handle sparse one-sample backtest buckets consistently with existing equity-change bars; avoid double transformation.

## Implementation steps
1. Inspect current dev versions of src/lib/equityChartData.ts, src/components/backtest/EquityCurveChart.tsx, src/components/backtest/equityChartTypes.ts and chart tests. Identify all candle, tooltip, export and table consumers before changing shared types.
2. In the pure chart adapter, perform continuous display OHLC construction after observed aggregation and return baseline calculation, not before. Use a small pure helper or explicit backtest-only mapping; preserve original observed values through separate fields or immutable derived display objects. Reuse existing returnBaseline; do not duplicate return math. Example:
   const baseline = candle.returnBaseline;
   const displayOpen = baseline ?? candle.open;
   const displayHigh = Math.max(displayOpen, candle.high);
   const displayLow = Math.min(displayOpen, candle.low);
   const displayClose = candle.close;
   Validate finite values and OHLC invariants; keep actual observation timestamps/counts untouched.
3. Wire candle renderer and tooltip to the same display values. Explain that open is prior-period closing equity (or initial capital), and high/low include that baseline plus observed extrema. Clearly label continuous equity-change candles; do not describe constructed extrema as exclusively observed. If showing observed open separately in tooltip is useful, distinguish it explicitly. Preserve date range/timezone and mark last partial bucket if appropriate; never imply observations beyond backtest end. Keep return label tied to existing close-to-close calculation.
4. Review any chart-specific table/export: if it shows constructed OHLC, label it accordingly; raw portfolio/equity and statistics exports must remain unchanged. No schema migration or backend changes needed.
5. Update relevant chart documentation (including coreza-backend/docs/equity-chart-rollout.md if appropriate) to describe new semantics and the intentional difference from strictly observed OHLC.

## Reference expected result
Final weekly Coreza candle for the supplied run (verify previous close against fixture):
- Open $100,108.36
- High $100,108.36
- Low $100,078.99
- Close $100,093.16
- Red body, -$15.20 change, return about -0.0152% (display -0.02%).
- Four actual observations remain four; no synthetic holiday sample is added.
Final equity $100,093.16, net gain $93.16, Sharpe ~0.76, Sortino ~0.67, PSR ~32.78%, 39 orders and 19 closed trades remain unchanged for identical input. QuantConnect's $0.75 residual equity difference is outside scope.

## Tests and acceptance
- Deterministic final-week fixture: previous close 100108.36, observed open/low 100078.99, high/close 100093.16, sample count 4. Assert constructed OHLC, red direction, unchanged return, original OHLC, counts and timestamps.
- Opposite case: previous close below current close but observed open above current close => green continuous candle with observed high preserved.
- Baseline outside observed range on either side; baseline inside observed range; flat close-to-close with observed intraperiod movement; sparse bucket; first bucket with known/unknown/inferred capital; missing or invalid baseline; gaps and partial final week; daily/weekly/monthly/auto intervals.
- Assert OHLC high >= max(open,close) and low <= min(open,close), no added buckets, final candle close equals final observed equity, and direction agrees with valid return sign.
- Confirm tooltip, histogram, candle rendering and chart-derived labels are consistent; preserve line chart and zoom behavior.
- Regression: live chart unchanged; old incomplete OHLC runs retain existing fallback; actual raw exports, portfolio snapshots, metrics and fills untouched. Verify no mutation of input rows and no extra network calls. Run existing frontend chart tests/typecheck/build and update only tests whose expected semantics intentionally change.
- Compare matching UTC buckets with reference LEAN export where available; do not force exact candle count, OHLC or chart boundaries on differing sources.

## Non-goals
No changes to SimBroker, order execution, MTM, warm-up, RollingWindow, statistics formulas, calendar return sampling, currency/PSR implementation, database schema, or stored equity OHLC. No universal timestamp shift or fabricated intraday extrema. Exact LEAN frontend parity and session-date/fill timestamp discrepancies are separate investigations.

## Suggested files
- src/lib/equityChartData.ts
- src/components/backtest/EquityCurveChart.tsx
- src/components/backtest/equityChartTypes.ts (only if display/observed fields needed)
- Existing chart adapter and component tests (discover exact paths in dev)
- coreza-backend/docs/equity-chart-rollout.md (documentation only)

References: https://github.com/QuantConnect/Lean/blob/master/Engine/Results/BaseResultsHandler.cs ; https://github.com/Coreza-io/coreza/blob/dev/src/lib/equityChartData.ts ; https://github.com/Coreza-io/coreza/blob/dev/coreza-backend/src/reporting/equityOhlc.ts
