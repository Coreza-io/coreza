import { NodeResult, WorkflowEdge, WorkflowNode } from "../../nodes/types";
import { ExecutionMode } from "./executionError";

export interface MultiBarExecutionContext {
  timestamp: string;
  interval: string;
  symbols: string[];
  currentSymbol: string;
  bars: Record<string, any>;
  getBar: (symbol: string) => any | undefined;
  scheduleConsolidatorClose?: (
    nodeId: string, stateKey: string, endTime: number,
    emit: () => NodeResult | undefined, getResults: () => Record<string, NodeResult>,
    context: MultiBarExecutionContext,
  ) => void;
}

export interface NodeExecutionContext {
  liveTiming?: import("../../utils/liveTiming").LiveExecutionTiming;
  liveFinancialFence?: import("../../live/financialFence").LiveFinancialFence;
  variableEventId?: string;
  commitVariables?: (changes: readonly import("../../variables/contract").VariableChange[]) => void | Promise<void>;
  variables?: Readonly<Record<string, unknown>>;
  user_id?: string;
  userId: string;
  executionId: string;
  reportingExecutionId?: string;
  protectedOutcome?: true;
  runId?: string;
  workflowId: string;
  nodeId: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  resolvedParams: Record<string, any>;
  resolveNodeParameters: (
    node: WorkflowNode,
    input: any,
  ) => Record<string, any>;
  getAllNodeResults: () => Record<string, any>;
  dataContext?: any;
  indicatorStateManager?: any;
  abortSignal?: AbortSignal;
  checkCancellation: () => boolean;
  executionMode: ExecutionMode;
  executionScope?: Readonly<{
    kind: "workflow" | "cluster";
    clusterId?: string;
    planHash?: string;
    sourceRevision?: number;
    rootRunId?: string;
    allowedExecutableNodeIds?: readonly string[];
  }>;
  isWarmingUp: boolean;
  multiBarContext?: MultiBarExecutionContext;
  getState: (key: string) => any;
  setState: (key: string, value: any) => void;
}
