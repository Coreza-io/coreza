import { Link } from "react-router-dom";
import type { HistoryOmission } from "../../coreza-backend/src/engine/types";

export function HistoryOmissionNotice({ omissions, backtestTradesUrl }: {
  omissions?: readonly HistoryOmission[];
  backtestTradesUrl?: string;
}) {
  const omittedTrades = omissions?.find(omission => omission.path === "data.trades");
  if (!omittedTrades) return null;
  return (
    <div className="mb-2 rounded-md border border-border p-2 text-xs text-muted-foreground">
      <p>Cumulative trade history omitted from this execution snapshot ({omittedTrades.itemCount.toLocaleString()} trades).</p>
      {backtestTradesUrl ? (
        <Link className="text-primary hover:underline" to={backtestTradesUrl}>View final trades</Link>
      ) : <p>Final trades may be unavailable for incomplete backtests.</p>}
    </div>
  );
}
