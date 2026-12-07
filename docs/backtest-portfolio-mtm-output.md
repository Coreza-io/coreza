# Backtest Portfolio output

**Get Portfolio** and **Update MTM** return the same valuation snapshot in **Portfolio** Backtest mode and in **Backtest Portfolio**. It contains cash, positions, P&L, equity, and drawdown.

Use **Get Trades** for individual closed trades and win/loss counts. Use **Get Pending Orders** on a **Backtest Portfolio** node for pending orders. Final trade statistics are available in the completed Backtest report.

If an existing workflow reads order or trade fields from Get Portfolio or Update MTM, update those references to use the relevant operation. Existing execution history keeps its stored outputs.
