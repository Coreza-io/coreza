import { activeVariableSnapshots } from "../utils/metrics";
import { readNodeResult } from "../contracts/nodeResult";
import type { INodeExecutor, NodeResult } from "../nodes/types";
import { LIVE_TIMING_ENABLED, timingNow, observeStage, type LiveExecutionTiming } from "../utils/liveTiming";
import { DataContext, DataContextManager } from "./DataContext";
import {
  BacktestExecutionRuntime,
  BaseExecutionRuntime,
  StandardExecutionRuntime,
  type RuntimeOptions,
} from "./executionRuntime";
import { IndicatorStateManager } from "./indicatorStateManager";
import { NodeStoreV2 } from "./nodeStoreV2";
import { ENGINE_CONFIG } from "./config/engineConfig";
import { emptyVariableSnapshot, overlayVariables, type VariableChange, type VariableSnapshot } from "../variables/contract";
import { WorkflowPlan } from "./workflowPlan";
import {
  ExecutionMode,
  FlushPolicy,
  MultiBarExecutionContext,
  WorkflowExecutionResult,
  NodeExecutionOutcome,
  type NodeResultObserver,
  createNodeOutcomes,
  toExecutionError,
} from "./types";

type NodeResults = NonNullable<WorkflowExecutionResult["nodeResults"]>;

export type IndicatorCheckpoint = "confirmed" | "no_write_needed" | "unconfirmed" | "not_applicable";

export interface WorkflowRunOptions {
  executionId: string;
  reportingExecutionId?: string;
  protectedOutcome?: true;
  workflowId: string;
  userId: string;
  mode?: "best-effort" | "fail-fast";
  abortSignal?: AbortSignal;
  flushPolicy?: FlushPolicy;
  executionMode: ExecutionMode;
  allowedExecutableNodeIds?: readonly string[];
  executionScope?: import("./types").NodeExecutionContext["executionScope"];
  boundaryOutputEdges?: readonly import("../nodes/types").WorkflowEdge[];
  isolated?: {
    dataContext: DataContext;
    indicatorStateManager: IndicatorStateManager;
    nodeExecutorMap: ReadonlyMap<string, INodeExecutor>;
    maxInvocations: number;
    checkNodeResult?: RuntimeOptions["checkNodeResult"];
  };
}

interface ExecutionContextExtras {
  liveTiming?: LiveExecutionTiming;
  liveFinancialFence?: import("../live/financialFence").LiveFinancialFence;
  variableEventId?: string;
  multiBarContext?: MultiBarExecutionContext;
  isWarmingUp?: boolean;
  runId?: string;
}

export interface WorkflowEntryActivation {
  nodeId: string;
  inputs: ReadonlyArray<{
    edgeId: string;
    value: unknown;
    sourceNodeId?: string;
    sourceHandle?: string;
    targetHandle?: string;
    provenance?: string;
  }>;
}

function mergeActivationInputs(inputs: WorkflowEntryActivation["inputs"]): unknown {
  if (inputs.length === 0) return undefined;
  if (inputs.length === 1) return inputs[0].value;
  return {
    data: inputs.map(({ value }) => value),
    inputsByEdge: Object.fromEntries(inputs.map(({ edgeId, value }) => [edgeId, value])),
  };
}

export class WorkflowRun {
  private _lastBuildResultMs = 0;
  private variables?: VariableSnapshot;
  private disposed = false;
  private variablesCounted = false;

  initialize(): Promise<void> {
    if (this.disposed || this.options.abortSignal?.aborted) return Promise.reject(new Error("Workflow initialization cancelled"));
    return Promise.resolve();
  }

  private commitVariables = (changes: readonly VariableChange[], token: string): void | Promise<void> => {
    if (this.disposed || this.options.abortSignal?.aborted) throw new Error("Persistent variable execution unavailable");
    // Allocate only after all changes validate; startup and reads create nothing.
    const base = this.variables ?? emptyVariableSnapshot(this.options.userId, this.options.workflowId);
    const next = overlayVariables(base, changes);
    this.variables = Object.freeze({ ...next, revision: (BigInt(base.revision) + 1n).toString() });
    if (!this.variablesCounted) {
      activeVariableSnapshots.inc();
      this.variablesCounted = true;
    }
  };
  get variableRevision(): string | undefined { return this.variables?.revision; }

  /** Preserve an immutable overlay in process only. The owner promotes it after event confirmation. */
  stageLiveVariables() {
    const { variables, plan } = this;
    const { userId, workflowId, reportingExecutionId, executionMode } = this.options;
    if (!variables || this.disposed || this.checkCancellation() || executionMode !== "live" || !reportingExecutionId) return undefined;
    return (next: WorkflowRun) => {
      if (next.plan !== plan || next.options.executionMode !== executionMode || next.options.userId !== userId ||
          next.options.workflowId !== workflowId || next.options.reportingExecutionId !== reportingExecutionId ||
          next.variables || next.disposed || next.checkCancellation()) throw new Error("Live variable scope changed");
      next.variables = variables;
    };
  }

  private readonly store: NodeStoreV2;
  private runtime: BaseExecutionRuntime;
  private readonly dataContext: DataContext;
  private indicatorStateManager: IndicatorStateManager;
  private readonly flushPolicy: FlushPolicy;

  constructor(
    private readonly plan: WorkflowPlan,
    private readonly options: WorkflowRunOptions,
  ) {
    this.flushPolicy =
      options.flushPolicy ??
      (plan.isBacktest
        ? ENGINE_CONFIG.BACKTEST_FLUSH_POLICY
        : ENGINE_CONFIG.DEFAULT_FLUSH_POLICY);

    this.store = new NodeStoreV2(
      options.executionId,
      [...plan.nodes],
      options.userId,
      options.workflowId,
    );

    this.dataContext = options.isolated?.dataContext ?? DataContextManager.getInstance().getContext({
      executionId: options.executionId,
      workflowId: options.workflowId,
      userId: options.userId,
    });

    this.indicatorStateManager = options.isolated?.indicatorStateManager ?? new IndicatorStateManager(
      plan.isBacktest
        ? ENGINE_CONFIG.BACKTEST_INDICATOR_RETENTION_SECONDS
        : undefined,
      plan.executionMode === "live" && LIVE_TIMING_ENABLED,
    );

    this.runtime = this.buildRuntime();
  }

  get lastBuildResultMs(): number {
    return this._lastBuildResultMs;
  }

  get lastStoreClearMs(): number {
    return this.runtime instanceof BacktestExecutionRuntime
      ? this.runtime.lastStoreClearMs
      : 0;
  }

  private buildRuntime(): BaseExecutionRuntime {
    const runtimeOptions = {
      executionId: this.options.executionId,
      reportingExecutionId: this.options.reportingExecutionId,
      protectedOutcome: this.options.protectedOutcome,
      workflowId: this.options.workflowId,
      userId: this.options.userId,
      mode: this.options.mode ?? "best-effort",
      abortSignal: this.options.abortSignal,
      executionMode: this.plan.executionMode,
      nodes: [...this.plan.nodes],
      edges: [...this.plan.edges],
      nodeExecutorMap: this.options.isolated?.nodeExecutorMap ?? this.plan.nodeExecutorMap,
      isolatedParameters: !!this.options.isolated,
      maxInvocations: this.options.isolated?.maxInvocations,
      checkNodeResult: this.options.isolated?.checkNodeResult,
      dataContext: this.dataContext,
      indicatorStateManager: this.indicatorStateManager,
      allowedExecutableNodeIds: this.options.allowedExecutableNodeIds,
      executionScope: this.options.executionScope,
      commitVariables: this.commitVariables,
      getVariables: () => this.variables?.values,
    };

    return this.plan.isBacktest
      ? new BacktestExecutionRuntime(
          this.plan.graph,
          this.store,
          this.plan.resolver,
          runtimeOptions,
        )
      : new StandardExecutionRuntime(
          this.plan.graph,
          this.store,
          this.plan.resolver,
          runtimeOptions,
        );
  }

  async execute(
    initialInput?: unknown,
    startNodeId?: string,
  ): Promise<WorkflowExecutionResult> {
    return this.runExecution(() => {
      if (startNodeId !== undefined) {
        this.ensureNodeExists(startNodeId);
        this.runtime.enqueue({ nodeId: startNodeId, input: initialInput });
        return;
      }

      for (const entryNodeId of this.plan.entryNodeIds) {
        this.runtime.enqueue({ nodeId: entryNodeId, input: initialInput });
      }
    });
  }

  async executeFromEntries(
    input: unknown,
    entryNodeIds: string[],
    onCheckpoint?: (checkpoint: IndicatorCheckpoint) => void,
  ): Promise<WorkflowExecutionResult> {
    return this.runExecution(() => {
      for (const entryNodeId of entryNodeIds) {
        this.ensureNodeExists(entryNodeId);
        this.runtime.enqueueEntry(entryNodeId, input);
      }
    }, onCheckpoint);
  }

  async executeFromResult(nodeId: string, result: NodeResult): Promise<WorkflowExecutionResult> {
    return this.runExecution(() => this.runtime.publishResult(nodeId, result));
  }

  async executeFromActivations(activations: readonly WorkflowEntryActivation[]): Promise<WorkflowExecutionResult> {
    return this.runExecution(() => {
      for (const activation of activations) {
        this.ensureNodeExists(activation.nodeId);
        const input = mergeActivationInputs(activation.inputs);
        this.runtime.enqueueEntry(activation.nodeId, input);
      }
    });
  }

  /** Seeds read-only external expression context without claiming node execution. */
  seedContext(results: NodeResults): void {
    for (const [nodeId, result] of Object.entries(results)) this.store.setNodeResult(nodeId, readNodeResult(result));
  }

  setNodeResultObserver(observer?: NodeResultObserver): void {
    this.runtime.nodeResultObserver = observer;
  }

  resetForNextBar(full = false): void {
    this.runtime.resetForNextBar(full);
  }

  /**
   * Pin results that survive clearResults()/resetForNextBar().
   * Used for BacktestInit outputs that do not change across bars.
   */
  pinResults(results: NodeResults): void {
    this.store.pinResults(results);
    this.runtime.setPinnedNodeIds(Object.keys(results));
  }

  /**
   * Pre-set node results in the store before execution.
   * Useful for sub-workflow outputs or other precomputed values.
   */
  preloadResults(results: NodeResults): void {
    const order = this.runtime.getExecutionOrder();
    for (const [nodeId, result] of Object.entries(results)) {
      this.store.setNodeResult(nodeId, readNodeResult(result));
      order.push(nodeId);
    }
  }

  getLatestNodeResults(): NodeResults {
    return { ...(this.store.getAllResults() ?? {}) };
  }

  getNodeState(nodeId: string, key: string): unknown {
    return this.store.getNodeState(nodeId, key);
  }

  setNodeState(nodeId: string, key: string, value: unknown): void {
    this.store.setNodeState(nodeId, key, value);
  }

  /**
   * Rebuilds the runtime with a new indicator state manager.
   * Prefer calling this before execution starts.
   */
  setIndicatorStateManager(manager: IndicatorStateManager): void {
    this.indicatorStateManager = manager;
    this.runtime = this.buildRuntime();
  }

  getIndicatorStateManager(): IndicatorStateManager {
    return this.indicatorStateManager;
  }

  getDataContext(): DataContext {
    return this.dataContext;
  }

  getNodeTiming(): ReturnType<BaseExecutionRuntime["getNodeTiming"]> {
    return this.runtime.getNodeTiming();
  }

  clearNodeTiming(): void {
    this.runtime.clearNodeTiming();
  }

  getCompiledParams(): ReturnType<
    WorkflowPlan["resolver"]["getCompiledParams"]
  > {
    return this.plan.resolver.getCompiledParams();
  }

  getNodeExecutorMap(): ReturnType<BaseExecutionRuntime["getNodeExecutorMap"]> {
    return this.runtime.getNodeExecutorMap();
  }

  setExecutionContextExtras(extras: ExecutionContextExtras): void {
    this.runtime.setExecutionContextExtras(extras);
  }

  setRunId(runId: string): void {
    this.runtime.setExecutionContextExtras({ runId });
  }

  checkCancellation(): boolean {
    return this.options.abortSignal?.aborted ?? false;
  }

  destroy(): void {
    if (this.variablesCounted) {
      this.variablesCounted = false;
      activeVariableSnapshots.dec();
    }
    this.disposed = true;
    this.variables = undefined;
    this.runtime.releaseVariables();
    if (this.options.isolated) this.dataContext.destroy();
    else DataContextManager.getInstance().destroyContext(this.options.executionId);
    this.indicatorStateManager.clearL1Cache();
  }

  private async runExecution(
    enqueueWork: () => void,
    onCheckpoint?: (checkpoint: IndicatorCheckpoint) => void,
  ): Promise<WorkflowExecutionResult> {
    this._lastBuildResultMs = 0;
    const manager = this.indicatorStateManager;
    const tracksCheckpoint = onCheckpoint && this.plan.executionMode === "live" && !manager.localOnly;
    const changes = tracksCheckpoint ? manager.checkpointChanges : 0;
    const uncertainties = tracksCheckpoint ? manager.checkpointUncertainties : 0;
    const startedDirty = tracksCheckpoint && (manager.dirtyCount !== 0 || manager.hasPendingInvalidations);

    try {
      await this.initialize();
      enqueueWork();
      const nodeWorkStartedAt = timingNow();
      let nodeWorkOutcome = "error";
      try {
        await this.drainQueue();
        nodeWorkOutcome = this.runtime.hasFailures() || this.options.abortSignal?.aborted ? "error" : "success";
      } finally {
        if (this.plan.executionMode === "live") observeStage("node_work", nodeWorkStartedAt, nodeWorkOutcome);
      }
      // The final async node may settle after cancellation with no queued work left.
      if (this.options.abortSignal?.aborted) {
        throw new Error("Workflow cancelled by user");
      }

      const startedAtMs = performance.now();
      let executionResult: WorkflowExecutionResult;
      let buildOutcome = "error";
      try {
        executionResult = this.buildExecutionResult();
        buildOutcome = "success";
      } finally {
        this._lastBuildResultMs = performance.now() - startedAtMs;
        if (this.plan.executionMode === "live") observeStage("result_build", startedAtMs, buildOutcome);
      }

      return executionResult;
    } catch (error) {
      const startedAtMs = timingNow();
      try { return this.buildFailureResult(error); }
      finally { if (this.plan.executionMode === "live") observeStage("result_build", startedAtMs, "error"); }
    } finally {
      const flush = await this.flushIfNeeded();
      if (onCheckpoint) {
        let checkpoint: IndicatorCheckpoint = "not_applicable";
        if (tracksCheckpoint) {
          if (flush === "error" || flush === "pending" || manager.dirtyCount ||
              manager.hasPendingInvalidations || manager.checkpointUncertainties !== uncertainties) {
            checkpoint = "unconfirmed";
          } else if (startedDirty || manager.checkpointChanges !== changes) {
            checkpoint = "confirmed";
          } else {
            checkpoint = "no_write_needed";
          }
        }
        onCheckpoint(checkpoint);
      }
    }
  }

  private ensureNodeExists(nodeId: string): void {
    if (!this.plan.graph.nodeById.has(nodeId)) {
      throw new Error(`Unknown start node: ${nodeId}`);
    }
  }

  private async drainQueue(): Promise<void> {
    while (this.runtime.hasPending()) {
      if (this.options.abortSignal?.aborted) {
        throw new Error("Workflow cancelled by user");
      }

      const queueItem = this.runtime.dequeue();
      if (!queueItem) break;

      const maybePromise = this.runtime.executeOnce(queueItem);
      if (maybePromise) {
        await maybePromise;
      }
    }
  }

  private buildExecutionResult(): WorkflowExecutionResult {
    const nodeResults = this.store.getAllResults() ?? {};
    const executionOrder = this.runtime.getExecutionOrder();
    const timing = this.runtime.getNodeTiming();

    if (this.runtime.hasFailures()) {
      return {
        success: false,
        resultFinalized: true,
        nodeOutcomes: this.buildNodeOutcomes(nodeResults, "not-executed"),
        error: {
          code: "NODE_FAILED",
          message:
            this.runtime.getFailureMessage() ??
            "Workflow completed with failures",
          phase: "execute",
        },
        nodeResults,
        executionOrder,
        timing,
        boundaryOutputs: this.buildBoundaryOutputs(nodeResults),
      };
    }

    return {
      success: true,
      resultFinalized: true,
      nodeOutcomes: this.buildNodeOutcomes(nodeResults, "skipped"),
      nodeResults,
      executionOrder,
      timing,
      boundaryOutputs: this.buildBoundaryOutputs(nodeResults),
    };
  }

  private buildBoundaryOutputs(nodeResults: NodeResults): WorkflowExecutionResult["boundaryOutputs"] {
    if (!this.options.boundaryOutputEdges?.length) return undefined;
    return Object.fromEntries(this.options.boundaryOutputEdges.map((edge) => [edge.id, {
      sourceNodeId: edge.source,
      ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
      targetNodeId: edge.target,
      value: nodeResults[edge.source],
    }]));
  }

  private buildFailureResult(error: unknown): WorkflowExecutionResult {
    const nodeResults = this.store.getAllResults() ?? {};
    const executionOrder = this.runtime.getExecutionOrder();
    const timing = this.runtime.getNodeTiming();

    return {
      success: false,
      resultFinalized: true,
      nodeOutcomes: this.buildNodeOutcomes(
        nodeResults,
        this.options.abortSignal?.aborted ? "cancelled" : "not-executed",
      ),
      error: toExecutionError(error, "execute"),
      nodeResults,
      executionOrder,
      timing,
      boundaryOutputs: this.buildBoundaryOutputs(nodeResults),
    };
  }

  private buildNodeOutcomes(
    nodeResults: NodeResults,
    missingOutcome: Exclude<NodeExecutionOutcome, "executed">,
  ): Record<string, NodeExecutionOutcome> {
    const scopedNodeIds = this.plan.nodes.map(({ id }) => id);
    return createNodeOutcomes(scopedNodeIds, nodeResults, missingOutcome);
  }

  private async flushIfNeeded(): Promise<IndicatorStateManager["lastFlushOutcome"] | "skipped"> {
    const startedAt = timingNow();
    const shouldFlush =
      this.flushPolicy === "always" ||
      (this.flushPolicy === "on-success" && !this.runtime.hasFailures());

    if (!shouldFlush) {
      if (this.plan.executionMode === "live") observeStage("indicator_flush", startedAt, "skipped");
      return "skipped";
    }

    let outcome: IndicatorStateManager["lastFlushOutcome"] = "error";
    try {
      outcome = await this.indicatorStateManager.flushToRedis();
      if (outcome === "error") console.warn("[WorkflowRun] Indicator flush left unconfirmed writes");
    } catch {
      outcome = "error";
      console.warn("[WorkflowRun] Indicator persistence unconfirmed");
    } finally {
      if (this.plan.executionMode === "live") observeStage("indicator_flush", startedAt, outcome);
    }
    return outcome;
  }
}

