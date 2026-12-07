# Backtest Portfolio MTM output

Backtest **Portfolio** and **Backtest Portfolio** nodes offer an **MTM output** setting for **Update MTM**.

- **Full (legacy)** includes the cumulative closed-trade list in `data.trades`. Saved nodes with no setting use Full. **Get Portfolio** continues to return its full output.
- **Summary** keeps the portfolio values and statistics, including `data.trades_count`, and omits the cumulative trade list from the runtime output. The Backtest starter template opts into Summary. Existing workflows can opt in per node.

Before switching an existing node to Summary, check any references to its `data.trades`. For example, replace `{{ $('UpdatePortfolio').json.data.trades.length }}` with `{{ $('UpdatePortfolio').json.data.trades_count }}`. If a downstream branch needs the trade records, connect **Get Trades** and reference that node's `data.trades` instead. Reference previews flag direct trades references when a source has returned a Summary result. Review dynamic references separately.

Captured Backtest bars can omit cumulative trades even when the node uses Full. The history panels show the number omitted and link to final trades when a completed result is available. Final trades reflect the whole backtest. Failed or cancelled backtests may have no final trade list. Existing history rows stay readable.

For rollback, select Full on affected nodes or revert the runtime change independently of history compaction.
