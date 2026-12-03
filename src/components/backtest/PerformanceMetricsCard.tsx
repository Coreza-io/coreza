import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { BacktestResultMetrics } from "@/hooks/useBacktestResults";
import { createBacktestMoneyFormatter, PSR_DESCRIPTION } from "@/lib/backtestFormatting";

interface PerformanceMetricsCardProps {
  isBacktest?: boolean;
  currency?: string | null;
  metrics?: BacktestResultMetrics | null;
  showSharpeInsufficientData?: boolean;
  showSortinoInsufficientData?: boolean;
}

const MetricItem = ({ label, value, format = "number", money, description }: {
  label: string;
  value?: number | null;
  format?: "number" | "percent" | "currency" | "integer" | "duration";
  money?: ReturnType<typeof createBacktestMoneyFormatter>;
  description?: string;
}) => {
  const formatPercent = (percentValue: number) => {
    const abs = Math.abs(percentValue);
    if (abs >= 0.01) return `${percentValue.toFixed(2)}%`;
    if (abs > 0) return `${percentValue.toFixed(4)}%`;
    return "0.00%";
  };
  const formatValue = () => {
    if (format === 'currency' && money) return money(value);
    if (value === undefined || value === null || Number.isNaN(value)) return '—';
    if (value === Infinity) return '∞';
    if (format === 'percent') return formatPercent(value);
    if (format === 'currency') return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (format === 'integer') return Math.round(value).toString();
    if (format === 'duration') {
      const totalMinutes = Math.floor(value / 60000);
      const days = Math.floor(totalMinutes / (24 * 60));
      const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
      const minutes = totalMinutes % 60;
      if (days > 0) return `${days}d${hours > 0 ? ` ${hours}h` : ''}`;
      if (hours > 0) return `${hours}h${minutes > 0 ? ` ${minutes}m` : ''}`;
      return `${minutes}m`;
    }
    return value.toFixed(2);
  };

  return (
    <div className="p-3 rounded-lg border bg-muted/40">
      <p className="text-xs text-muted-foreground" title={description} aria-label={description ? `${label}. ${description}` : undefined} tabIndex={description ? 0 : undefined}>{label}</p>
      <p className="text-lg font-semibold">{formatValue()}</p>
    </div>
  );
};

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div className="space-y-3">
    <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wide">{title}</h3>
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
      {children}
    </div>
  </div>
);

export const PerformanceMetricsCard = ({
  metrics,
  isBacktest,
  currency,
  showSharpeInsufficientData = false,
  showSortinoInsufficientData = false,
}: PerformanceMetricsCardProps) => {
  const isIntradaySessionReturn = metrics?.annualized_return !== undefined && metrics?.total_return !== undefined && Math.abs(metrics.annualized_return - metrics.total_return) < 1e-9;
  const statistics = metrics?.metrics_context?.backtest_statistics;
  const annualizedLabel = !statistics && isIntradaySessionReturn ? "Session Return" : "Annualized Return";
  const annualizedVolatility = statistics?.diagnostics.annualized_volatility;
  const tradeStatistics = statistics?.trade_statistics;
  const psr = statistics?.probabilistic_sharpe_ratio;
  const money = isBacktest ? createBacktestMoneyFormatter(currency) : undefined;
  const costMoney = isBacktest ? createBacktestMoneyFormatter(currency, 8) : undefined;

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <CardTitle>Performance Metrics</CardTitle>
        {statistics && (
          <div>
            <p className="text-xs text-muted-foreground">Statistics Methodology</p>
            <p className="text-sm font-medium">{statistics.methodology === "compounded" ? "Compounded" : "Coreza"} v{statistics.version}</p>
            <p className="text-xs text-muted-foreground">
              {statistics.return_sampling === "calendar" ? "Calendar Days" : "Observed Days"} · {statistics.periods_per_year} periods/year
            </p>
          </div>
        )}
        <div>
          <p className="text-xs text-muted-foreground">Currency</p>
          <p className="text-sm font-medium">{isBacktest ? currency || "Unknown" : metrics?.base_currency || "—"}</p>
        </div>
      </CardHeader>
      <CardContent>
        {metrics ? (
          <div className="space-y-6">
            <Section title="Key Performance">
              <MetricItem label="Net Profit" value={metrics.net_profit} format="currency" money={money} />
              <MetricItem label="Total Return" value={metrics.total_return} format="percent" />
              <MetricItem label={annualizedLabel} value={metrics.annualized_return} format="percent" />
              <MetricItem label="Final Portfolio Value" value={metrics.final_portfolio_value} format="currency" money={money} />
            </Section>

            <Section title="Risk Metrics">
              <MetricItem
                label={showSharpeInsufficientData ? "Sharpe Ratio (Not enough data)" : "Sharpe Ratio"}
                value={showSharpeInsufficientData ? undefined : metrics.sharpe_ratio}
              />
              {isBacktest && <MetricItem label="Probabilistic Sharpe Ratio" value={psr == null ? null : psr * 100} format="percent" description={PSR_DESCRIPTION} />}
              <MetricItem
                label={showSortinoInsufficientData ? "Sortino Ratio (Not enough data)" : "Sortino Ratio"}
                value={showSortinoInsufficientData ? undefined : metrics.sortino_ratio}
              />
              <MetricItem label="Calmar Ratio" value={metrics.calmar_ratio} />
              <MetricItem label="Max Drawdown" value={metrics.max_drawdown} format="percent" />
              {statistics && <MetricItem label="Annualized Volatility" value={annualizedVolatility == null ? null : annualizedVolatility * 100} format="percent" />}
            </Section>

            <Section title="Trade Statistics">
              <MetricItem label={tradeStatistics ? "Closed Trades" : "Total Trades"} value={metrics.total_trades} format="integer" />
              {tradeStatistics && <MetricItem label="Total Orders" value={tradeStatistics.total_orders} format="integer" />}
              <MetricItem label="Winning Trades" value={metrics.profitable_trades} format="integer" />
              <MetricItem label="Losing Trades" value={metrics.losing_trades} format="integer" />
              {tradeStatistics && <MetricItem label="Break-even Trades" value={tradeStatistics.breakeven_trades} format="integer" />}
              <MetricItem label="Win Rate" value={metrics.win_rate} format="percent" />
              <MetricItem label="Profit Factor" value={metrics.total_trades === 0 && metrics.profit_factor === 0 ? undefined : (metrics.profit_factor === Infinity ? Number.POSITIVE_INFINITY : metrics.profit_factor)} />
              <MetricItem label={metrics.metrics_context?.avg_holding_period_unit === "bars" ? "Avg Holding Period (bars)" : "Avg Holding Period"} value={metrics.avg_holding_period} format={metrics.metrics_context?.avg_holding_period_unit === "bars" ? "number" : "duration"} />
            </Section>

            <Section title="P&L Analysis">
              <MetricItem label="Avg Win" value={metrics.avg_win} format="currency" money={money} />
              <MetricItem label="Avg Loss" value={metrics.avg_loss} format="currency" money={money} />
              <MetricItem label="Largest Win" value={metrics.largest_win} format="currency" money={money} />
              <MetricItem label="Largest Loss" value={metrics.largest_loss} format="currency" money={money} />
              <MetricItem label={statistics ? `Expectancy (${metrics.base_currency || "currency"} per trade)` : "Expectancy"} value={metrics.expectancy} format="currency" money={money} />
              {tradeStatistics && <MetricItem label="Profit-Loss Ratio (capital-normalized)" value={tradeStatistics.profit_loss_ratio} />}
              {tradeStatistics && <MetricItem label="Normalized Expectancy (average-loss units)" value={tradeStatistics.normalized_expectancy} />}
              <MetricItem label={metrics.metrics_context?.average_trade_return_unit === "currency" ? "Avg Trade P&L" : "Avg Trade Return"} value={metrics.average_trade_return} format={metrics.metrics_context?.average_trade_return_unit === "currency" ? "currency" : "percent"} money={money} />
            </Section>

            <Section title="Costs">
              <MetricItem label="Total Commission" value={metrics.total_commission} format="currency" money={costMoney} />
              <MetricItem label="Total Slippage" value={metrics.total_slippage} format="currency" money={costMoney} />
            </Section>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No performance metrics available yet.</p>
        )}
      </CardContent>
    </Card>
  );
};
