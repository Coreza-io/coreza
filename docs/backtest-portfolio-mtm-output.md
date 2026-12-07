# Backtest Portfolio MTM output

**Update MTM** returns portfolio values such as cash, positions, P&L, and equity, along with pending orders. This applies to **Portfolio** in Backtest mode and to **Backtest Portfolio**. The output omits closed-trade records and statistics.

If an existing workflow reads trade fields from Update MTM, use **Get Portfolio** on a **Portfolio** node in Backtest mode for statistics such as trade count, win rate, and profit factor. Use **Get Trades** when the workflow needs individual trade records.

Existing history rows keep their stored outputs. Final trades are available on the **Trades** tab of a completed Backtest report.
