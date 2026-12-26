import { useMemo } from "react";
import type { EquityChartContext } from "@/components/backtest/equityChartTypes";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EquityCurveChart } from "@/components/backtest/EquityCurveChart";
import { PerformanceMetricsCard } from "@/components/backtest/PerformanceMetricsCard";
import { TradesTable } from "@/components/backtest/TradesTable";
import { OrdersTable } from "@/components/backtest/OrdersTable";
import { useAuth } from "@/contexts/AuthContext";
import { useBacktestResults } from "@/hooks/useBacktestResults";
import { useLiveStrategyDetail } from "@/hooks/useLiveStrategyDetail";
import { aggregateFillsToOrders } from "@/hooks/useLiveOrders";
import {
  ArrowLeft,
  Download,
  Workflow,
  Clock3,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/hooks/use-toast";
import { createBacktestMoneyFormatter } from "@/lib/backtestFormatting";
import { DAILY_EQUITY_TIMEZONE, sampleBacktestReturns } from "../../coreza-backend/src/reporting/backtestStatistics";

export type BacktestResultsMode = "backtest" | "live";

const FLAT_EQUITY_EPSILON = 1e-6;

const isFlatEquityCurve = (snapshots: Array<{ total_value: number }>): boolean => {
  if (snapshots.length < 2) return false;

  let minEquity = snapshots[0].total_value;
  let maxEquity = snapshots[0].total_value;

  for (let i = 1; i < snapshots.length; i++) {
    const totalValue = snapshots[i].total_value;
    if (totalValue < minEquity) minEquity = totalValue;
    if (totalValue > maxEquity) maxEquity = totalValue;
  }

  return maxEquity - minEquity < FLAT_EQUITY_EPSILON;
};

const statusVariants: Record<
  string,
  "default" | "secondary" | "destructive" | "outline"
> = {
  pending: "outline",
  running: "secondary",
  completed: "default",
  failed: "destructive",
};

function formatCost(
  model: string | undefined,
  amount: number | undefined,
  money: ReturnType<typeof createBacktestMoneyFormatter>,
  fixedUnit: string,
) {
  if (model === "none") return "None (0)";
  if (amount == null || !Number.isFinite(amount)) return "Unknown";
  if (model === "percentage") {
    return `Percentage · ${(amount * 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 8 })}%`;
  }
  if (model === "per_share") return `Per share · ${money(amount)}/share`;
  if (model === "fixed") return `Fixed · ${money(amount)}/${fixedUnit}`;
  return `${amount.toLocaleString(undefined, { maximumFractionDigits: 12 })} (model and units unknown)`;
}

interface BacktestResultsProps {
  mode?: BacktestResultsMode;
}

const BacktestResults = ({ mode = "backtest" }: BacktestResultsProps) => {
  const { id } = useParams();
  const { user } = useAuth();
  const isLive = mode === "live";
  const [searchParams] = useSearchParams();

  const backtestData = useBacktestResults(id, !isLive);
  const liveData = useLiveStrategyDetail(id, isLive, searchParams.get("executionId"));
  const { backtest, metrics, trades, snapshots, loading, error } = isLive
    ? liveData
    : backtestData;
  const executionConfig = isLive ? undefined : metrics?.metrics_context?.execution_config;
  const currency = metrics?.base_currency ?? executionConfig?.base_currency ?? null;
  const money = createBacktestMoneyFormatter(currency);
  const backtestEndDate = isLive ? undefined : executionConfig?.end_date ?? backtest?.end_date;
  const backtestTimeZone = executionConfig?.data_timezone;
  const equityChartContext = useMemo<EquityChartContext>(() => ({
    runId: `${mode}:${backtest?.id ?? id ?? ""}:${currency ?? ""}:${isLive ? liveData.chartSourceKey : ""}`,
    mode, active: isLive && backtest?.status === "running",
    completedBacktest: !isLive && backtest?.status === "completed"
      ? { endDate: backtestEndDate, timeZone: backtestTimeZone }
      : undefined,
    initialCapital: backtest?.initial_capital,
    capitalInferred: metrics?.metrics_context?.initial_capital === "inferred",
    inputDiagnostics: isLive ? liveData.chartDiagnostics : undefined,
  }), [mode, isLive, id, backtest?.id, backtest?.status, backtestEndDate, backtestTimeZone, backtest?.initial_capital, currency, metrics?.metrics_context?.initial_capital, liveData.chartSourceKey, liveData.chartDiagnostics]);
  const liveOrdersResult = isLive
    ? aggregateFillsToOrders(liveData.rawFills ?? [])
    : { orders: [] };

  const backPath = isLive ? "/dashboard/live" : "/dashboard/backtests";
  const pageLabel = isLive ? "Live Strategy" : "Backtest";
  const formatPercent = (value: number) => {
    const abs = Math.abs(value);
    if (abs >= 0.01) return `${value.toFixed(2)}%`;
    if (abs > 0) return `${value.toFixed(4)}%`;
    return "0.00%";
  };

  const renderHeader = () => {
    if (error && (!isLive || !backtest)) return <p role="alert" className="text-destructive">{error}</p>;
    if (!backtest || (!isLive && loading)) {
      return (
        <div className="space-y-3">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="h-4 w-64" />
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-bold">{backtest.name}</h1>
          <Badge
            variant={statusVariants[backtest.status] || "outline"}
            className="capitalize"
          >
            {isLive && backtest.status === "running" ? "Active" : isLive && backtest.status === "cancelled" ? "Stopped" : backtest.status}
          </Badge>
          <Badge variant="outline" className="gap-1">
            <Clock3 className="h-4 w-4" />
            {backtest.started_at
              ? new Date(backtest.started_at).toLocaleString()
              : isLive ? "Unknown" : "Not started"}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
          <div className="flex items-center gap-2">
            <Workflow className="h-4 w-4" />
            <span>Workflow:</span>
            <Link
              to={`/dashboard/workflow/${backtest.workflow_id}/run?${isLive ? "liveExecutionId" : "backtestId"}=${encodeURIComponent(backtest.id)}`}
              className="text-primary hover:underline"
            >
              {backtest.workflow_id}
            </Link>
          </div>
          <div className="flex items-center gap-2">
            <span>Currency:</span>
            <span className="font-medium text-foreground">{currency || (isLive ? "—" : "Unknown")}</span>
          </div>
        </div>
      </div>
    );
  };

  const dailyCount = snapshots.length;
  const isFlatEquity = isFlatEquityCurve(snapshots);
  const statistics = metrics?.metrics_context?.backtest_statistics;
  const psr = statistics?.probabilistic_sharpe_ratio;
  const hasInsufficientReturns = statistics
    ? statistics.diagnostics.return_sample_count < statistics.diagnostics.minimum_return_samples
    : dailyCount < 30 || isFlatEquity;
  const showSharpeInsufficientData =
    (metrics?.sharpe_ratio === 0 || metrics?.sharpe_ratio == null) &&
    hasInsufficientReturns;
  const showSortinoInsufficientData =
    (metrics?.sortino_ratio === 0 || metrics?.sortino_ratio == null) &&
    hasInsufficientReturns;

  const exportBacktest = () => {
    if (backtest?.status !== "completed" || !metrics) return;
    const rows = backtestData.snapshots;
    const closes = rows.map(snapshot => ({
      statistics_date: snapshot.date,
      snapshot_timestamp: snapshot.snapshot_at ?? null,
      closing_equity: snapshot.total_value,
    }));
    const returnSampling = statistics?.return_sampling ?? "observed";
    let observed: ReturnType<typeof sampleBacktestReturns>;
    let selected: ReturnType<typeof sampleBacktestReturns>;
    try {
      observed = sampleBacktestReturns(closes, "observed");
      selected = returnSampling === "observed" ? observed : sampleBacktestReturns(closes, returnSampling);
      if (statistics?.sampling_version === 1 && (
        selected.returns.length !== statistics.diagnostics.return_sample_count
        || selected.diagnostics.observed_day_count !== statistics.diagnostics.observed_day_count
        || selected.diagnostics.first_statistics_date !== statistics.diagnostics.first_statistics_date
        || selected.diagnostics.last_statistics_date !== statistics.diagnostics.last_statistics_date
      )) {
        throw new Error("Saved equity dates and sample counts differ from the reported statistics.");
      }
    } catch (error) {
      toast({ title: "Could not export backtest statistics", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
      return;
    }
    const legacySessionDates = statistics?.sampling_version === undefined;
    const dailyEquity = rows.map((snapshot, index) => ({
      statistics_date: snapshot.date,
      session_date: legacySessionDates ? snapshot.date : null,
      close_timestamp: snapshot.snapshot_at ?? null,
      snapshot_timestamp: snapshot.snapshot_at ?? null,
      closing_equity: snapshot.total_value,
      closing_cash: snapshot.cash_balance,
      closing_positions_value: snapshot.stock_value,
      daily_return: observed.series[index].daily_return,
    }));
    const payload = {
      backtest_id: backtest.id,
      initial_equity: executionConfig?.initial_capital ?? backtest.initial_capital,
      final_equity: metrics.final_portfolio_value ?? null,
      currency,
      execution_config: executionConfig ?? null,
      equity_timezone: statistics?.equity_timezone ?? DAILY_EQUITY_TIMEZONE,
      statistics_timezone: statistics?.statistics_timezone ?? DAILY_EQUITY_TIMEZONE,
      return_sampling: returnSampling,
      session_date_policy: legacySessionDates ? "legacy_utc_bucket" : null,
      return_unit: "decimal",
      statistics: statistics ?? null,
      sharpe_ratio: metrics.sharpe_ratio,
      sortino_ratio: metrics.sortino_ratio,
      probabilistic_sharpe_ratio: psr ?? null,
      annualized_return_percent: metrics.annualized_return,
      max_drawdown_percent: metrics.max_drawdown,
      daily_equity: dailyEquity,
      statistics_series: selected.series,
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `backtest-${backtest.id}-statistics.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const finalEquity = backtest?.status === "completed" ? metrics?.final_portfolio_value : undefined;
  const initialEquity = executionConfig?.initial_capital ?? backtest?.initial_capital;
  const equityGain = finalEquity != null && initialEquity != null ? finalEquity - initialEquity : undefined;
  const winRate = metrics?.win_rate;
  const winRateDelta = !isLive && (metrics?.total_trades ?? 0) > 0 && winRate != null ? winRate - 50 : undefined;

  const metricColor = (value?: number | null, colorZero = false) => {
    if (value == null || !Number.isFinite(value) || (value === 0 && !colorZero)) return "";
    return value >= 0 ? "text-emerald-600" : "text-red-600";
  };

  const metricCards: Array<{
    label: string;
    value?: number | null;
    format: "currency" | "percent" | "number";
    color?: string;
  }> = [
    ...(!isLive ? [{
      label: "Equity",
      value: finalEquity,
      format: "currency" as const,
      color: metricColor(equityGain),
    }] : []),
    {
      label: "Net Profit",
      value: metrics?.net_profit,
      format: "currency",
      color: metricColor(metrics?.net_profit, true),
    },
    {
      label: "Total Return",
      value: metrics?.total_return,
      format: "percent",
      color: metricColor(metrics?.total_return, true),
    },
    ...(isLive ? [{
      label: "Sharpe Ratio",
      value: showSharpeInsufficientData ? undefined : metrics?.sharpe_ratio,
      format: "number" as const,
    }] : []),
    { label: "Win Rate", value: winRate, format: "percent", color: metricColor(winRateDelta) },
  ];

  const formatMetric = (
    value?: number | null,
    format: "percent" | "number" | "currency" = "number",
  ) => {
    if (value === undefined || value === null || !Number.isFinite(value)) return "—";
    if (format === "percent") return formatPercent(value);
    if (format === "currency")
      return isLive ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : money(value);
    return value.toFixed(2);
  };

  // Header/child rows must belong to the selected route before any renderer or
  // settings field reads them. Keep a loaded chart mounted during same-run refresh.
  const selectedExecution = searchParams.get("executionId");
  const hasCurrentResult = backtest && (isLive
    ? backtest.workflow_id === id && (!selectedExecution || backtest.id === selectedExecution)
    : backtest.id === id);
  if (!hasCurrentResult) return <div className="space-y-4">
    <Button variant="outline" asChild><Link to={backPath}><ArrowLeft className="mr-2 h-4 w-4" />Back</Link></Button>
    {error ? <p role="alert" className="text-destructive">{error}</p> :
      <div role="status" aria-label="Loading strategy results"><Skeleton className="h-6 w-48" /><Skeleton className="mt-6 h-[360px] w-full" /></div>}
  </div>;

  const costMoney = createBacktestMoneyFormatter(currency, 8);
  const settingsStatistics = executionConfig?.statistics ?? statistics;
  const legacyFrequency = backtest.data_frequency?.toLowerCase() === "1d"
    ? `${backtest.data_frequency} (unverified)`
    : backtest.data_frequency || "Unknown";
  const extendedHours = executionConfig?.include_extended_hours;
  const settings = !isLive ? [
    ["Date Range", `${executionConfig?.start_date ?? backtest.start_date ?? "Unknown"} to ${executionConfig?.end_date ?? backtest.end_date ?? "Unknown"}`],
    ["Initial Capital", money(executionConfig?.initial_capital ?? backtest.initial_capital)],
    ["Currency", currency ?? "Unknown"],
    ["Data Frequency", executionConfig?.interval ?? legacyFrequency],
    ["Provider", executionConfig?.provider ?? "Unknown"],
    ["Asset Type", executionConfig?.asset_type ?? "Unknown"],
    ["Symbols", executionConfig?.symbols.join(", ") || "Unknown"],
    ["Data Feed", executionConfig?.feed ?? "Unknown"],
    ["Adjustment", executionConfig?.adjustment ?? "Unknown"],
    ...(extendedHours == null ? [] : [["Trading Hours", extendedHours ? "All available hours" : "Regular session only"]]),
    ["Warm-up", executionConfig ? `${executionConfig.warmup_days} days` : "Unknown"],
    ["Fill Model", executionConfig ? executionConfig.fill_model === "immediate" ? "Immediate" : "Next Bar Open" : "Unknown"],
    ["Short Selling", executionConfig ? executionConfig.allow_short ? "Enabled" : "Disabled" : "Unknown"],
    ["Commission", formatCost(executionConfig?.commission_model, executionConfig?.commission_value ?? backtest.commission_rate, costMoney, "fill")],
    ["Slippage", formatCost(executionConfig?.slippage_model, executionConfig?.slippage_value ?? backtest.slippage_rate, costMoney, "unit")],
    ["Statistics Methodology", settingsStatistics
      ? `${settingsStatistics.methodology === "compounded" ? "Compounded" : "Coreza"} v${settingsStatistics.version} · ${settingsStatistics.return_sampling === "calendar" ? "Calendar Days" : "Observed Days"}`
      : "Unknown"],
    ["Annualization", settingsStatistics ? `${settingsStatistics.periods_per_year} periods/year` : "Unknown"],
    ["Annual Risk-free Rate", settingsStatistics ? formatPercent(settingsStatistics.annual_risk_free_rate * 100) : "Unknown"],
  ] : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Button variant="outline" asChild>
            <Link to={backPath} className="flex items-center gap-2">
              <ArrowLeft className="h-4 w-4" /> Back
            </Link>
          </Button>
          {renderHeader()}
        </div>
        <div className="flex gap-2">
          {isLive && <div className="text-right text-sm text-muted-foreground" role="status" title={error ?? "New reporting data appears automatically; fallback checks run every 15 seconds while visible and online."}>
            <div>{error ? "Update failed · retrying automatically" : loading ? "Updating…" : "Auto-updating"}</div>
            {liveData.lastCheckedAt !== null && <div className="text-xs">Last checked <time dateTime={new Date(liveData.lastCheckedAt).toISOString()}>{new Date(liveData.lastCheckedAt).toLocaleTimeString()}</time></div>}
          </div>}
          <Button variant="secondary" onClick={isLive ? undefined : exportBacktest} disabled={!isLive && (!metrics || backtest.status !== "completed")}>
            <Download className="h-4 w-4 mr-2" /> Export
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {metricCards.map((metric) => (
          <Card key={metric.label}>
            <CardHeader className="pb-2">
              <CardDescription>{metric.label}</CardDescription>
              <CardTitle className={`text-2xl ${metric.color ?? ""}`}>
                {formatMetric(metric.value, metric.format)}
              </CardTitle>
            </CardHeader>
          </Card>
        ))}
      </div>

      {isLive && snapshots.length === 0 && <p role="status" className="text-sm text-muted-foreground">Waiting for portfolio equity snapshots. This view updates automatically when reporting data arrives.</p>}
      <EquityCurveChart key={equityChartContext.runId} snapshots={snapshots} currency={currency} context={equityChartContext} />

      <Tabs defaultValue="performance" className="space-y-4">
        <TabsList>
          <TabsTrigger value="performance">Performance</TabsTrigger>
          <TabsTrigger value="trades">Trades</TabsTrigger>
          {isLive && <TabsTrigger value="orders">Orders</TabsTrigger>}
          {!isLive && <TabsTrigger value="settings">Settings</TabsTrigger>}
        </TabsList>

        <TabsContent value="performance" className="space-y-4">
          <PerformanceMetricsCard
            metrics={metrics}
            currency={currency}
            isBacktest={!isLive}
            showSharpeInsufficientData={showSharpeInsufficientData}
            showSortinoInsufficientData={showSortinoInsufficientData}
          />
        </TabsContent>

        <TabsContent value="trades">
          <TradesTable key={isLive ? undefined : `${user?.id ?? ""}:${backtest.id}`} trades={trades} currency={currency} quoteCurrency={executionConfig?.quote_currency} isBacktest={!isLive} showBreakEven={!isLive && !!statistics} />
        </TabsContent>
        {isLive && (
          <TabsContent value="orders">
            <OrdersTable
              orders={liveOrdersResult.orders}
            />
          </TabsContent>
        )}

        {!isLive && (
          <TabsContent value="settings">
            <Card>
              <CardHeader>
                <CardTitle>{pageLabel} Configuration</CardTitle>
                <CardDescription>
                  Settings used during this {pageLabel.toLowerCase()} run.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <dl className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  {settings.map(([label, value]) => (
                    <div key={label} className="p-3 rounded-lg border bg-muted/40">
                      <dt className="text-xs text-muted-foreground">{label}</dt>
                      <dd className="text-sm font-medium break-words">{value}</dd>
                    </div>
                  ))}
                  {backtest.description && (
                    <div className="p-3 rounded-lg border bg-muted/40 col-span-full">
                      <dt className="text-xs text-muted-foreground">Description</dt>
                      <dd className="text-sm font-medium">{backtest.description}</dd>
                    </div>
                  )}
                </dl>
              </CardContent>
            </Card>
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
};

export default BacktestResults;
