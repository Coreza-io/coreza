# Backtest Portfolio MTM output

**Update MTM** returns portfolio values such as cash, positions, P&L, and equity. This applies to **Portfolio** in Backtest mode and to **Backtest Portfolio**. The output omits pending orders, closed-trade records, and trade statistics.

If an existing workflow reads trade fields from Update MTM, use **Get Portfolio** on a **Portfolio** node in Backtest mode for statistics such as trade count, win rate, and profit factor. Use **Get Trades** for individual trade records. Use **Get Pending Orders** on a **Backtest Portfolio** node or **Get Portfolio** on a **Portfolio** node in Backtest mode for pending orders.

Existing history rows keep their stored outputs. Final trades are available on the **Trades** tab of a completed Backtest report.
