# Backtest Portfolio MTM output

Backtest **Portfolio** and **Backtest Portfolio** nodes offer an **MTM output** setting for **Update MTM**.

- **Full (legacy)** includes the cumulative closed-trade list in `data.trades`. Saved nodes with no setting use Full. **Get Portfolio** continues to return its full output.
- **Summary** returns portfolio values such as positions, P&L, and equity. It omits the closed-trade list and statistics such as trade count, win rate, and profit factor. The Backtest starter template opts into Summary. Existing workflows can opt in per node.

Before switching an existing node to Summary, check downstream references to its trade fields. For trade statistics, add a **Portfolio** node in Backtest mode with **Get Portfolio** selected and reference its output. For individual trades, use **Get Trades** and reference its `data.trades`. Reference previews flag direct trade field references when the source has returned a Summary result. Review dynamic references separately.

Captured Backtest bars can omit cumulative trades even when the node uses Full. The history panels show the number omitted and link to final trades when a completed result is available. Final trades reflect the whole backtest. Failed or cancelled backtests may have no final trade list. Existing history rows stay readable.

For rollback, select Full on affected nodes or revert the runtime change independently of history compaction.
