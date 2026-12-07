import type { NodeResult } from "../../contracts/nodeResult";
import type { HistoryOmission } from "../../engine/types";
import type { WorkflowPlan } from "../../engine/workflowPlan";
import { BacktestExecutor } from "../BacktestExecutor";
import { PortfolioExecutor } from "../../nodes/executors/PortfolioExecutor";

type PortfolioExecutorKind = "portfolio" | "backtestPortfolio";

export function backtestHistoryPortfolioNodes(plan: WorkflowPlan): ReadonlyMap<string, PortfolioExecutorKind> {
  const identities = new Map<string, PortfolioExecutorKind>();
  for (const node of plan.graph.nodeById.values()) {
    const executor = plan.nodeExecutorMap.get(node.id);
    if (executor instanceof PortfolioExecutor) identities.set(node.id, "portfolio");
    if (executor instanceof BacktestExecutor && (node.name === "BacktestPortfolio" || node.name === "Portfolio")) {
      identities.set(node.id, "backtestPortfolio");
    }
  }
  return identities;
}

export function projectBacktestHistoryNodeResult(
  result: NodeResult,
  executor: PortfolioExecutorKind | undefined,
  params?: Readonly<Record<string, unknown>>,
): { result: NodeResult; omission: HistoryOmission } | undefined {
  if (result.status !== "success" || params?.operation !== "update_mtm" ||
      !(executor === "backtestPortfolio" || (executor === "portfolio" && params.mode === "backtest"))) {
    return undefined;
  }

  const data = result.data;
  if (data === null || typeof data !== "object" || Array.isArray(data) ||
      !Object.prototype.hasOwnProperty.call(data, "trades") || !Array.isArray(data.trades) || data.trades.length === 0) {
    return undefined;
  }

  const { trades, ...portfolio } = data;
  return {
    result: { ...result, data: portfolio },
    omission: { path: "data.trades", reason: "cumulative_trade_history", itemCount: trades.length },
  };
}
