import type { HistorySinkFactory } from "./history/HistorySink";
import { WorkflowEdge, WorkflowNode } from "../../nodes/types";
import { BacktestSession, MultiBarEvent } from "./BacktestSession";
import type { IndicatorInitialization } from "./BacktestSession";
import { IndicatorStateManager } from "../../engine/indicatorStateManager";
import type { BranchOrderEntry } from "../../engine/graphRuntime";

export class BacktestSessionManager {
  private static instance: BacktestSessionManager;
  private readonly sessions = new Map<string, BacktestSession>();
  private readonly disposals = new Map<string, Promise<void>>();
  private readonly scopeIndex = new Map<string, string>();
  private readonly editorExpiry = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingActivations = new Map<Promise<void>, { runId: string; cancel: () => void }>();
  private shuttingDown = false;

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  get activeRunIds(): string[] {
    return Array.from(this.pendingActivations.values(), item => item.runId);
  }

  trackActivation(runId: string, cancel: () => void): () => void {
    let settle!: () => void;
    const completion = new Promise<void>(resolve => { settle = resolve; });
    this.pendingActivations.set(completion, { runId, cancel });
    return () => {
      this.pendingActivations.delete(completion);
      settle();
    };
  }

  private renewEditorSession(backtestId: string): void {
    clearTimeout(this.editorExpiry.get(backtestId));
    const timer = setTimeout(() => {
      const session = this.sessions.get(backtestId);
      if (session?.isExecuting) this.renewEditorSession(backtestId);
      else this.deleteSession(backtestId);
    }, 30 * 60 * 1000);
    timer.unref();
    this.editorExpiry.set(backtestId, timer);
  }

  static getInstance(): BacktestSessionManager {
    if (!BacktestSessionManager.instance) {
      BacktestSessionManager.instance = new BacktestSessionManager();
    }
    return BacktestSessionManager.instance;
  }

  createSession(
    backtestId: string,
    workflowId: string,
    nodeId: string,
    userId: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[],
    entryNodeIds: string[],
    backtestInitResult: Record<string, any>,
    bars: MultiBarEvent[],
    runId: string,
    stateManager?: IndicatorStateManager,
    indicatorInitialization?: IndicatorInitialization,
    persistResults = true,
    parentRunId?: string,
    strategyStartTime?: number,
    logBacktestExecutionHistory?: boolean,
    entryFork?: BranchOrderEntry,
    leaseToken?: string,
    historySink?: HistorySinkFactory,
  ): BacktestSession {
    if (this.shuttingDown) throw new Error("Backtests cannot start during server shutdown");
    const scopeKey = `${userId}:${workflowId}:${nodeId}:${persistResults ? "database" : runId}`;
    const existingBacktestId = this.scopeIndex.get(scopeKey);

    if (existingBacktestId) {
      if (persistResults) {
        throw new Error("Wait for the previous backtest to finish");
      }
      this.deleteSession(existingBacktestId);
    }

    const session = new BacktestSession(
      backtestId,
      workflowId,
      nodeId,
      userId,
      nodes,
      edges,
      entryNodeIds,
      backtestInitResult,
      bars,
      runId,
      stateManager,
      indicatorInitialization,
      persistResults,
      parentRunId,
      strategyStartTime,
      logBacktestExecutionHistory,
      entryFork,
      leaseToken,
      historySink,
    );

    this.sessions.set(backtestId, session);
    this.scopeIndex.set(scopeKey, backtestId);
    if (!persistResults) this.renewEditorSession(backtestId);

    return session;
  }

  getSession(backtestId: string): BacktestSession | undefined {
    const session = this.sessions.get(backtestId);
    if (session && !session.persistResults) this.renewEditorSession(backtestId);
    return session;
  }

  getEditorSession(userId: string, workflowId: unknown, executionId: unknown): BacktestSession | undefined {
    if (typeof workflowId !== "string" || typeof executionId !== "string") return;
    for (const session of this.sessions.values()) {
      if (!session.persistResults && session.userId === userId && session.workflowId === workflowId
        && session.executionId === executionId) {
        this.renewEditorSession(session.backtestId);
        return session;
      }
    }
  }

  deleteSession(backtestId: string): void {
    const session = this.sessions.get(backtestId);
    if (session && !session.persistResults) this.removeSession(session);
  }

  private removeSession(session: BacktestSession): void {
    const { backtestId } = session;
    if (this.sessions.get(backtestId) !== session) return;
    clearTimeout(this.editorExpiry.get(backtestId));
    this.editorExpiry.delete(backtestId);
    session.cleanup();
    this.sessions.delete(backtestId);
    const scopeKey = `${session.userId}:${session.workflowId}:${session.nodeId}:${session.persistResults ? "database" : session.executionId}`;
    if (this.scopeIndex.get(scopeKey) === backtestId) {
      this.scopeIndex.delete(scopeKey);
    }
  }

  async stopBacktest(backtestId: string): Promise<void> {
    const stopping = this.disposals.get(backtestId);
    if (stopping) return stopping;
    const session = this.sessions.get(backtestId);
    if (!session) return;
    const disposal = session.stop().then(() => this.removeSession(session)).finally(() => this.disposals.delete(backtestId));
    this.disposals.set(backtestId, disposal);
    await disposal;
  }

  isRunning(backtestId: string): boolean {
    const session = this.sessions.get(backtestId);
    return !!session && session.status === "running";
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    const activations = [...this.pendingActivations.entries()];
    for (const [, { cancel }] of activations) cancel();
    const stopped = await Promise.allSettled([
      ...[...this.sessions.keys()].map(id => this.stopBacktest(id)),
      ...activations.map(([completion]) => completion),
    ]);
    const failures = stopped.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) {
      throw new AggregateError(failures, "Backtest shutdown incomplete");
    }
  }
}
