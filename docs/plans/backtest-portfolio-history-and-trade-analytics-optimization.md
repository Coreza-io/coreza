# Backtest portfolio output and execution-history optimization

Target branch: `dev`. Implement in two independently reviewable phases. This document is a plan, not an applied code or database migration.

## 1. Problem and measured baseline

The December 7, 2026 development database investigation found 33,750 rows in public.workflow_runs, 961 MiB allocated total, 931 MiB TOAST and 895 MiB in current result values (pg_column_size). The 100 largest results had approximately 65 MiB of uncompressed nodeResults. In ten large runs of the SNPS/CDNS pair strategy, UpdatePortfolio averaged 657 KiB; one sample contained 1,837 closed trades occupying 656 KiB in data.trades, while positions occupied 270 bytes. These are sampled uncompressed values, not a whole-database savings estimate. A bulk DELETE timed out; TOAST write work is plausible but the exact timeout mechanism was not measured. A referencing backtests index exists; autovacuum was observed.

Verified dev sources:
- [PortfolioExecutor](../../coreza-backend/src/nodes/executors/PortfolioExecutor.ts): backtest update_mtm returns backtestGetAll; calculateTradeAnalytics scans state.trades; backtestGetAll exposes trades: state.trades. get_portfolio shares that helper, and get_trades is a dedicated operation.
- [SimBroker](../../coreza-backend/src/backtest/simBroker/index.ts): closing fills append a Trade, including partial closes; getMetrics and getTrades use that internal history.
- [BacktestSession](../../coreza-backend/src/backtest/session/BacktestSession.ts): executeCapturedBar constructs BacktestBarCapture and attaches it to compiled runBar or dynamic WorkflowRun; capture-disabled path is separate.
- [BacktestBarHistory](../../coreza-backend/src/backtest/session/BacktestBarHistory.ts): observe currently deep-copies full output using JSON.parse(stringifyNodeResult(result)); record creates deterministic child workflow_runs rows; flush upserts up to 200 rows or about 1 MiB, retries and ignores duplicate IDs.
- [NodeResult contract](../../coreza-backend/src/contracts/nodeResult.ts), [workflow result serializer](../../coreza-backend/src/utils/workflowRunResultContract.ts): shared transport boundaries, not a place to globally discard output.
- [Execution history hook](../../src/hooks/useExecutionHistory.ts): list fetches summaries; selected details normalize nodeResults and render captured outputs.
- [BacktestExecutor](../../coreza-backend/src/backtest/BacktestExecutor.ts): finalization reads full trades from SimBroker and upserts trades in 500-row chunks, alongside performance/equity persistence. It also has a separate BacktestPortfolio implementation used by editor/legacy paths; audit it rather than assuming all paths call PortfolioExecutor.
- [Portfolio definition](../../src/nodes/Portfolio.json) and [existing backtest template](../../src/templates/workflows/backtest.json): distinct Get Trades and Update MTM operations; template references unrealized_pnl. Saved user workflows are not covered by repository search.

## 2. Goals and invariants

- Retain one selectable history row per captured bar/symbol; preserve status, errors, timestamps, warm-up semantics, timing, execution order, node outcomes, deterministic IDs, ownership and history clear behavior. Do not change capture defaults or settings.
- Keep SimBroker trades, fills, accounting, reservations, order timing, fees/slippage, metrics, equity curve and final trade persistence intact.
- Phase 1 must not change runtime outputs, references, node identity, pinned results, engine slots or editor/live/paper output.
- Phase 2 introduces a versioned/opt-in lean runtime contract for backtest MTM and O(1) trade analytics. Existing graphs and versions remain compatible until explicitly migrated.
- No new external storage, Redis subsystem or database schema is needed for the core optimization. Add schema only if an existing typed version/config mechanism cannot support compatibility; justify separately.

## Phase 1 — Compact execution-history snapshots (non-breaking runtime change)

### 3. Identify exact capture scope

1. Review BacktestSession.executeCapturedBar, compiled/vm.ts, executionRuntime.ts, workflowRun.ts, engine/types/executionError.ts (NodeResultObserver), node registry and resolveCategory. Confirm current graph definition and resolved operation are available at capture time. The observer currently receives only nodeId, result and elapsedMs.
2. Create a typed, pure backtest-history projection helper in backtest/session (e.g. projectBacktestHistoryNodeResult.ts). Match actual canonical Portfolio/BacktestPortfolio executor identity plus effective resolved operation and backtest mode. Never use display name UpdatePortfolio, ID text, or merely presence of a trades field. Build immutable identity lookup once per session; static known operations can be preclassified. If operation is expression-driven, supply optional resolved identity context from the execution site to observer in both engines, without changing existing result arguments or runtime behavior. If identity is ambiguous, preserve full output rather than guessing. Explicitly test aliases and legacy executor routing.
3. For successful backtest update_mtm only, remove data.trades from a shallow cloned data object before JSON serialization, preserving the original NodeResult wrapper, status, metadata and all other data fields. Keep get_trades full (explicit request); leave get_portfolio and other operations untouched initially, then consider an explicitly tested extension if measured to be a separate problem. Do not remove a field from failure/cancellation diagnostics or unrelated nodes. No array slicing or serialization of omitted values; only read length for omission metadata. Do not mutate or freeze original result or SimBroker arrays.
4. Pass projected output to the existing stringifyNodeResult then snapshot parse; preserve validation and immutable snapshot semantics for remaining fields. The projected object is only for history capture, never published into engine slots, expression context, result store or pinned outputs. Keep batching, retry and failure behavior unchanged.

### 4. Transparent history contract and UI

Use additive, typed, history-only omission metadata, for example top-level WorkflowExecutionResult.historyOmissions keyed by node ID with [{path: "data.trades", reason: "cumulative_trade_history", itemCount: 1837}]. Choose this shape after reviewing shared types and serializers; it avoids pretending an omitted array is empty and avoids altering NodeResult.data. Ensure serializeWorkflowRunResult and frontend parsing preserve this metadata. Associate metadata with the last captured invocation for each node, consistent with existing nodeResults semantics; clear stale markers on subsequent unprojected output.

Update useExecutionHistory.ts and actual node-output/detail consumers (ExecutionDetailView, InputPanel, and output panel where appropriate) to show “Cumulative trade history omitted from this execution snapshot (1,837 trades).” When final trades are available, direct user to the existing Backtest Results / Trades view. Do not promise historical as-of reconstruction or display a later complete trade list as the selected bar’s output. Distinguish omitted, empty, missing and legacy full payload. Old rows with no metadata continue to render as before. Failed/cancelled backtests may not have final trade persistence: explicitly disclose this and retain a configurable full-history debugging option if required by audit/product policy; do not falsely promise recovery of omitted history.

### 5. Phase 1 tests and acceptance

- Unit test 1,837-trade sample: result does not contain trades, omission count is correct, remaining fields and status identical; original result and array reference/content unchanged. Test zero trades, absent array, nested unrelated trades, failure, malformed/unknown operation, renamed node and multiple invocations. Test captured copy remains stable when original state mutates later.
- Run compiled and dynamic equivalent strategies with capture on/off. Check same downstream references to full runtime trades (length and last trade), fills, orders, timestamps, equity samples, P&L, statistics, cancellation and result statuses. Test warm-up and multi-symbol/loop behaviors supported by each runtime.
- Test writer boundaries, oversized unrelated output, retry/idempotency, failed writes, final flush, disabled capture, and existing row count/order/filter/clear invariants. Verify frontend old and new detail rendering and upstream output display.
- Replay the exact SNPS/CDNS pair strategy with same input data, date range, config, engine and costs. Compare captured byte sizes and rows/sec, elapsed time, batch count/bytes, persisted result size, final trades and metrics. For a representative 1,837-trade snapshot, target under 3 KiB for the portfolio node (unless legitimately many positions/orders), and at least 99% reduction in that node's uncompressed output. Do not treat this as a guarantee for all rows or database allocation.
- Ship as a standalone commit/PR; rollback by reverting projection/UI change or a narrowly scoped capture setting, preserving backward-readable rows. Do not block Phase 1 on Phase 2.

## Phase 2 — Lightweight runtime output and incremental analytics

### 6. Separate Portfolio operations without breaking workflows

1. Inventory all consumers of backtest update_mtm and get_portfolio, including PortfolioExecutor, BacktestExecutor's separate portfolio helper, compiled adapters, dynamic engine, editor routes, templates, typed expression/output mappings and tests. Review current workflow version/config contract and saved workflow usage in a read-only authorized environment. Search persisted graph expressions for .trades, ['trades'], references by node ID/name and dynamic access; static search cannot prove absence of references.
2. Add an explicit versioned runtime output contract or per-node compatibility option (e.g. legacy/full vs summary) using existing configuration conventions. Default legacy behavior for existing, missing-version and unclassified saved graphs and editor replays. New graphs can opt into summary once UI/docs and migration are ready; change the default for newly created nodes only after acceptance. Never silently reinterpret an already saved graph/version. Apply the same resolved option in compiled, dynamic and editor routes. Preserve broker/live/paper behavior.
3. Refactor backtestGetAll to produce the existing portfolio fields and trade statistics from the shared state. For lean update_mtm, omit raw trades from runtime output but keep positions, orders, equity, realized/unrealized P&L, all existing counts and statistics with unchanged names, units, null/zero rules. Legacy mode returns the original shape. Keep get_portfolio behavior unchanged by default; any lean variant requires explicit selection/contract. Keep get_trades returning full, current closed-trade history. Do not substitute [] for missing history. Update any separate BacktestPortfolio MTM helper consistently if the same contract applies; don't conflate its output with PortfolioExecutor.
4. Document migration: use trades_count for length; connect a Get Trades node on branches that need raw history, and reference its output. Validate expressions and warn on incompatible references where detectable. Update UI node help, output examples and new templates. Do not automatically rewrite arbitrary expressions or add Get Trades nodes without user approval.
5. Phase 1 projection still handles legacy runtime outputs; lean MTM already has no trades array, so avoid double projection and show a truthful summary-mode indication, not an invented omitted count.

### 7. O(1) trade analytics inside SimBroker

The current PortfolioExecutor.calculateTradeAnalytics loops over all closed trades on every MTM/get_portfolio invocation. Keep the underlying full Trade[] unchanged; maintain a separate internal accumulator per SimBroker instance:

- totalTrades (including breakeven), netProfit, profitableTrades, losingTrades, sumWins, sumLosses (signed), largestWin (initial 0), largestLoss (initial 0).
- Add a trade exactly once at the canonical accepted closing-fill append site in simBroker/index.ts (currently state.trades.push(trade)); cover full closes, partial closes, position reversals, long and short. Audit all trade mutations/reset/restore paths, including replay/reset, any external array mutations, and future correction paths. Rebuild once on restore or replacement if supported; ensure empty initialization/reset and no cross-run sharing. If trade mutation is not append-only, enforce or explicitly reconcile that invariant before trusting the accumulator.
- Use the same netPnl and iteration/addition order as the existing scan (do not change fee/P&L precision or financial rounding). Maintain existing semantics: winRate = wins / all trades * 100; profitFactor = sumWins / abs(sumLosses), Infinity if wins but no losses, 0 if neither; avgLoss remains negative; avgWin/loss zero if no relevant trades; averageTradeReturn = netProfit / initialCapital * 100 / totalTrades when capital valid; expectancy = netProfit / totalTrades, otherwise zero. Preserve serialization of non-finite profit factor as null where the existing output does so. Preserve breakeven behavior and all other units.
- Expose a read-only summary accessor on SimBroker that computes derived metrics in O(1), with no copies/scans of the full array on the MTM path. Replace backtestGetAll's scan with it and optionally use counts in get_trades while preserving output. Leave the broker PortfolioManager path and final SimBroker.getMetrics formulas unchanged in this change; they may have distinct semantics.
- Keep the old scan as a reference implementation in tests. If an alternate initialization path cannot guarantee accumulator consistency, keep the old scan there until parity is established rather than returning stale metrics.

### 8. Phase 2 tests and acceptance

- Unit/property tests compare accumulator to reference scan after every append across zero/breakeven, all wins, all losses, mixed trades, fees, partial closes, reversals, shorts, reset and multiple independent sessions; include randomized inputs and precision-sensitive cases. Test restore if supported, duplicate/rejected order events and warm-up (no trades).
- Integration tests for legacy/full and summary MTM across compiled VM, dynamic engine and applicable editor/legacy routes. Verify Get Trades still returns complete history and existing graphs using trades continue unchanged under legacy mode. Test version/config propagation and unknown defaults.
- Compare baseline and optimized SNPS/CDNS runs at same dataset, dates, initial capital, fee/slippage and engine. Compare every trade's financial fields, count/order, equity curve, cash, P&L, metrics including PSR/Sharpe/Sortino and final trades-table persistence. Normalize nondeterministic IDs/timestamps only when explicitly documented. Ensure no change to live/paper behavior.
- Benchmark MTM analytics with 0, 100, 1,837, 10,000 and 100,000 synthetic closed trades. Summary analytics should be independent of historical trade count (O(1)); legacy full output or explicit Get Trades may still serialize O(n). Separate compute, output serialization and persistence timings.
- Add release notes, tests for UI compatibility, and a rollback plan: retain legacy output and reference scan until parity is confirmed; revert Phase 2 independently without reverting Phase 1.

## 9. Existing database cleanup — separate operational task

Phase 1/2 reduce future writes; they do not remove existing data or automatically shrink allocated disk space.

1. Take a verified backup, confirm dev vs production, stop relevant writers/backtests for maintenance where appropriate. Check the foreign key delete action explicitly (confdeltype), dependent tables, permissions and actual locks while cleanup runs. Never run TRUNCATE CASCADE by default.
2. Prefer Coreza's existing scoped history-clear path (see useExecutionHistory.clearHistory and backend handler; inspect its actual child-only semantics before use). Preserve parent workflow_runs, backtests, trades, portfolio and live/paper audit rows. For a disposable dev dataset, explicit truncate of both tables is only an operator-approved alternative after inspecting all dependencies.
3. Optional historical compaction only for explicitly selected completed backtest child rows (scope_snapshot->>'backtestParentRunId' identifies parent; validate the relationship, ownership and finalized trade availability). Use a verified node ID/operation mapping from saved graph/version, not hardcoded names across all workflows. Apply JSONB path removal and matching omission metadata transactionally in bounded batches; verify before/after and preserve failure/cancelled rows unless separately authorized. Updating large JSONB generates new TOAST/WAL, so prefer deleting obsolete child rows if history is not needed. Do not execute cleanup automatically as part of deployment.
4. Run ordinary VACUUM ANALYZE as a standalone maintenance command if needed (reusable space); VACUUM FULL only with planned exclusive lock, sufficient disk headroom and approval if returning space to OS is necessary. Recheck table/TOAST allocation and current payload sizes; do not confuse allocation with live payload.

Read-only baseline/after query (scope by the tested parent ID, do not mix run types):
```sql
SELECT count(*) AS bar_rows,
       pg_size_pretty(sum(pg_column_size(result))) AS result_bytes,
       round(avg(pg_column_size(result)), 1) AS avg_result_bytes,
       max(pg_column_size(result)) AS max_result_bytes
FROM public.workflow_runs
WHERE scope_snapshot->>'backtestParentRunId' = '<parent-run-id>';
```

## 10. Delivery checklist

- [ ] Establish reproducible baseline and identify tests/commands from package.json.
- [ ] Phase 1 projection + typed metadata + UI + tests, review, commit independently.
- [ ] Verify new captured history and unchanged runtime/final results in dev.
- [ ] Phase 2 compatibility contract + incremental accumulator + operation separation + docs/tests, separate review/commit.
- [ ] Run parity and benchmarks, record measured results and limitations.
- [ ] Perform separately authorized cleanup only if requested.
- [ ] No changes to main/SIT or production without separate approval.
