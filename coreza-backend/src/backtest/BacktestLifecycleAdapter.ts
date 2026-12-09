import type { HistorySinkFactory } from "./session/history/HistorySink";
import { WorkflowEdge, WorkflowNode, type NodeResult } from "../nodes/types";
import { bullMqJobQueue as jobQueue } from "../infra/jobQueue/jobQueueManager";
import { BacktestSessionManager } from "./session/BacktestSessionManager";

export class BacktestLifecycleAdapter {
  private static readonly active = new Map<string, { controller: AbortController; execution: Promise<NodeResult> }>();

  cancelRun(runId: string): Promise<void> | undefined {
    const run = BacktestLifecycleAdapter.active.get(runId);
    if (!run) return;
    run.controller.abort();
    return run.execution.then(() => {}, () => {});
  }

  async startBacktest(
    runId: string,
    workflowId: string,
    userId: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[],
    triggerNode: WorkflowNode,
    lease: { token: string; controller: AbortController; barHistory: boolean; historySink?: HistorySinkFactory },
  ): Promise<NodeResult> {
    if (BacktestSessionManager.getInstance().isShuttingDown) {
      throw new Error("Backtests cannot start during server shutdown");
    }
    const { controller, token, barHistory, historySink } = lease;
    const execution = jobQueue.startBacktest(runId, workflowId, userId, nodes, edges, triggerNode, controller.signal, { token, barHistory, historySink });
    BacktestLifecycleAdapter.active.set(runId, { controller, execution });
    try {
      return await execution;
    } finally {
      BacktestLifecycleAdapter.active.delete(runId);
    }
  }
}
