import type { WorkflowRun } from "../engine/workflowRun";
import { DataContext } from "../engine/DataContext";
import { IndicatorStateManager, buildIndicatorKey } from "../engine/indicatorStateManager";
import { RollingWindow } from "../engine/RollingWindow";
import { buildConsolidatorStateKey } from "../engine/consolidation/consolidatorShared";
import { TimeBarConsolidator } from "../engine/consolidation/TimeBarConsolidator";
import { isTypedEditFieldRow } from "../nodes/logic/typedEditFieldRow";
import { validateVariable } from "../variables/contract";
import { WorkflowPlan } from "../engine/workflowPlan";
import { resultSuccess } from "../contracts/nodeResult";
import { ControlFlowExecutor } from "../nodes/executors/ControlFlowExecutor";
import { IndicatorsExecutor } from "../nodes/executors/IndicatorsExecutor";
import { ConsolidatorExecutor } from "../nodes/executors/ConsolidatorExecutor";
import type { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { classifyTrigger } from "../workflow/triggerClassifier";
import { hasExactFields, isBoundedIdentityString } from "./eventIdentity";
import type { Checkpoint, EventClaim, SourceBinding } from "./eventLedger";
import { readProtectedEnvelope, readProtectedJson } from "./protectedJson";
import { encodeRecord } from "./redis/recordBytes";
import { serializeWorkflowRunResult } from "../utils/workflowRunResultContract";
import { isOutcomeBootstrapCheckpoint, OUTCOME_CHECKPOINT_LIMIT, OUTCOME_FULL_LIMIT, outcomeGraphDigest, readStatefulOutcomeCheckpoint } from "./redis/outcomeLedger";
import { buildExecutionScopedKey } from "../utils/executionKey";
import { parseTimeframe } from "../utils/timeframe";
import { resolveNodeIdentity } from "../utils/referenceResolution";
import { FIELD_VALUE_MODES_KEY } from "../utils/fieldValueModes";
import { normalizeCandle } from "../marketData/normalizeCandles";
import { isProtectedCandle, PROTECTED_EMA_PERIOD_LIMIT, PROTECTED_WINDOW_LIMIT, PROTECTED_WORKFLOW_NODE_LIMIT, protectedStateVersion, readProtectedStateSections,
  type ExpandedIndicator, type ProtectedCandle, type ProtectedStateSection } from "./protectedOutcomeState";

export type OutcomeGraph = Readonly<{ nodes: WorkflowNode[]; edges: WorkflowEdge[]; nodeClusters: unknown[] }>;

const SOURCE_CANDLE = /^\{\{\s*\$json\.data\.BarSeries\[0\]\.bars\[0\]\s*\}\}$/;
const WINDOW_CANDLE = /^\{\{\s*\$json\.data\.latest\s*\}\}$/;
const IF_OPERATORS = new Set(["===", "!==", ">", ">=", "<", "<=", "exists", "not_exists", "is_true", "is_false",
  "contains", "does_not_contain", "starts_with", "not_starts_with", "ends_with", "not_ends_with",
  "is_empty", "is_not_empty", "isNull", "is_not_null"]);
type StateNode = { nodeId: string; symbol: string; timeframe: string } & (
  | { kind: "ema"; period: number; periodKey: "period" | "window"; fromWindow: boolean }
  | { kind: "indicator"; indicator: ExpandedIndicator; period: number; periodKey: "period" | "window"; fromWindow: boolean; smoothing?: "wilders" | "simple" }
  | { kind: "window"; size: number }
  | { kind: "consolidator"; key: string; consolidator: TimeBarConsolidator });

function stateNode(node: WorkflowNode): StateNode | null {
  const configured = node.values;
  if (!configured) return null;
  const { [FIELD_VALUE_MODES_KEY]: modes, ...values } = configured;
  if (FIELD_VALUE_MODES_KEY in configured && (!modes || typeof modes !== "object" || Array.isArray(modes) ||
      Object.entries(modes).some(([key, mode]) => !Object.prototype.hasOwnProperty.call(values, key) ||
        mode !== (key === "candle_data" ? "expression" : "fixed")))) return null;
  const common = ["symbol", "timeframe", "candle_data"] as const;
  const nodeId = node.id;
  const boundedInteger = (value: unknown, limit: number) => {
    const count = typeof value === "string" && /^[1-9][0-9]{0,2}$/.test(value) ? Number(value) : value;
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 1 && count <= limit ? count : null;
  };
  const series = (symbol: unknown, interval: unknown) => {
    if (typeof symbol !== "string" || !/^[A-Z0-9][A-Z0-9._:/-]{0,39}$/.test(symbol) ||
        typeof interval !== "string" || interval.length > 12) return null;
    const timeframe = parseTimeframe(interval);
    return interval === timeframe.normalized && timeframe.milliseconds <= 7 * 86400_000 ? { symbol, timeframe: interval } : null;
  };
  try {
    const periodKey = "window" in values ? "window" : "period";
    if (node.name === "EMA" && hasExactFields(values, [...common, periodKey]) && typeof values.candle_data === "string" &&
        (SOURCE_CANDLE.test(values.candle_data) || WINDOW_CANDLE.test(values.candle_data))) {
      const binding = series(values.symbol, values.timeframe);
      const period = boundedInteger(values[periodKey], PROTECTED_EMA_PERIOD_LIMIT);
      if (!binding || period === null) return null;
      return { ...binding, nodeId, kind: "ema", period, periodKey, fromWindow: WINDOW_CANDLE.test(values.candle_data) };
    }
    const indicator = node.name === "SMA" ? "sma" : node.name === "RSI" ? "rsi" : node.name === "ATR" ? "atr" : null;
    if (indicator && (hasExactFields(values, [...common, periodKey]) ||
        (indicator === "atr" && hasExactFields(values, [...common, "period", "smoothing"]) &&
          (values.smoothing === "wilders" || values.smoothing === "simple"))) &&
        (indicator !== "atr" || periodKey === "period") && typeof values.candle_data === "string" &&
        (SOURCE_CANDLE.test(values.candle_data) || WINDOW_CANDLE.test(values.candle_data))) {
      const binding = series(values.symbol, values.timeframe);
      const period = boundedInteger(values[periodKey], PROTECTED_EMA_PERIOD_LIMIT);
      if (!binding || period === null) return null;
      const smoothing = values.smoothing === "wilders" || values.smoothing === "simple" ? values.smoothing : undefined;
      return { ...binding, nodeId, kind: "indicator", indicator, period, periodKey,
        fromWindow: WINDOW_CANDLE.test(values.candle_data), ...(smoothing && { smoothing }) };
    }
    if (node.name === "RollingWindow" && hasExactFields(values, [...common, "operation", "size"]) &&
        values.operation === "set" && typeof values.candle_data === "string" && SOURCE_CANDLE.test(values.candle_data)) {
      const binding = series(values.symbol, values.timeframe);
      const size = boundedInteger(values.size, PROTECTED_WINDOW_LIMIT);
      if (!binding || size === null) return null;
      return { ...binding, nodeId, kind: "window", size };
    }
    if (node.name === "Consolidator" &&
        (hasExactFields(values, ["symbol", "source_timeframe", "target_timeframe", "timezone", "candle_data"]) ||
        hasExactFields(values, ["symbol", "source_timeframe", "target_timeframe", "timezone", "anchor_time", "candle_data"])) &&
        typeof values.target_timeframe === "string" && typeof values.timezone === "string" && values.timezone.length <= 64 &&
        values.timezone === values.timezone.trim() && values.timezone && typeof values.candle_data === "string" && SOURCE_CANDLE.test(values.candle_data)) {
      const binding = series(values.symbol, values.source_timeframe);
      if (!binding || !series(values.symbol, values.target_timeframe)) return null;
      const anchorTime = "anchor_time" in values ? values.anchor_time : "";
      if (typeof anchorTime !== "string" || anchorTime.length > 5) return null;
      const options = { sourceTimeframe: binding.timeframe, targetTimeframe: values.target_timeframe,
        timezone: values.timezone, anchorTime };
      const consolidator = new TimeBarConsolidator(options);
      return { ...binding, nodeId, kind: "consolidator", consolidator,
        key: buildConsolidatorStateKey({ ...options, symbol: binding.symbol }) };
    }
  } catch {
    return null;
  }
  return null;
}

function scalar(value: unknown): boolean {
  return value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && value.length <= 256 && (!/[{$]/.test(value) ||
      (/^\{\{\s*\$json(?:\.[A-Za-z][A-Za-z0-9_]{0,31}){1,4}\s*\}\}$/.test(value) &&
        !/\.(?:constructor|prototype)(?:\.|\s|\})/.test(value))));
}

function boundedFields(values: unknown, nodes: readonly WorkflowNode[]) {
  if (!hasExactFields(values, ["fields", "persistent"]) || typeof values.persistent !== "boolean" ||
      !Array.isArray(values.fields) || !values.fields.length || values.fields.length > 8) return false;
  const names = new Set<string>();
  for (const row of values.fields) {
    if (!hasExactFields(row, ["fieldName", "dataType", "valueMode", "value"]) || !isTypedEditFieldRow(row) ||
        names.has(row.fieldName) || row.dataType === "array" || row.dataType === "object") return false;
    try { validateVariable(row.fieldName, null); } catch { return false; }
    names.add(row.fieldName);
    if (row.valueMode === "fixed") {
      if (typeof row.value !== row.dataType || !scalar(row.value)) return false;
    } else {
      if (typeof row.value !== "string" || row.value.length > 256 ||
          /\.(?:constructor|prototype)(?:\.|\s|\})/.test(row.value)) return false;
      if (/^\{\{\s*\$(?:vars\.[A-Za-z_][A-Za-z0-9_]{0,63}|json(?:\.[A-Za-z][A-Za-z0-9_]{0,31}){1,4})\s*\}\}$/.test(row.value)) continue;
      const selector = /^\{\{\s*\$\(\s*(['"])([A-Za-z0-9_ -]{1,64})\1\s*\)\.json(?:\.[A-Za-z][A-Za-z0-9_]{0,31}){1,4}\s*\}\}$/.exec(row.value);
      try { if (!selector || !resolveNodeIdentity(selector[2], nodes)) return false; } catch { return false; }
    }
  }
  return true;
}

/** Admit only the inspected executor branches, with a fixed candle series for stateful nodes. */
export function prepareOutcomeWorkflow(graph: OutcomeGraph) {
  if (graph.nodes.length < 2 || graph.nodes.length > PROTECTED_WORKFLOW_NODE_LIMIT || graph.edges.length > 16 ||
      graph.nodeClusters.length || [...graph.nodes, ...graph.edges].some(item => !item || typeof item !== "object" || Array.isArray(item)) ||
      !readProtectedJson(encodeRecord(graph), { maxBytes: 32 * 1024 })) return null;
  const trigger = graph.nodes.find(node => classifyTrigger(node) === "streaming");
  if (!trigger) return null;
  const ids = new Set<string>();
  const stateNodes: StateNode[] = [];
  for (const node of graph.nodes) {
    if (!isBoundedIdentityString(node.id) || ids.has(node.id) || ["__proto__", "constructor", "prototype"].includes(node.id) ||
        node.node_type === "sub" ||
        node.pinnedOutput != null || node.data?.pinnedOutput != null || node.data?.output != null) return null;
    ids.add(node.id);
    if (node === trigger) continue;
    if (classifyTrigger(node)) return null;
    const state = stateNode(node);
    if (state) {
      // Indicator keys contain the canonical node ID. Windows share a series key and
      // consolidators share a configuration key; do not create two writers of either key.
      if (stateNodes.some(other => other.symbol !== state.symbol || other.timeframe !== state.timeframe ||
          (other.kind === "window" && state.kind === "window") ||
          (other.kind === "consolidator" && state.kind === "consolidator" && other.key === state.key))) return null;
      stateNodes.push(state);
      continue;
    }
    const values: unknown = node.values;
    if (node.name === "Edit Fields" && boundedFields(values, graph.nodes)) continue;
    if (node.name !== "If" || (!hasExactFields(values, ["conditions"]) &&
        (!hasExactFields(values, ["conditions", "logicalOp"]) || (values.logicalOp !== "AND" && values.logicalOp !== "OR"))) ||
        !Array.isArray(values.conditions) || values.conditions.length < 1 || values.conditions.length > 8) return null;
    for (const condition of values.conditions) {
      if ((!hasExactFields(condition, ["left", "right", "operator"]) &&
          (!hasExactFields(condition, ["left", "right", "operator", "dataType"]) ||
          !["any", "number", "string", "boolean"].some(type => type === condition.dataType))) ||
          typeof condition.operator !== "string" || !IF_OPERATORS.has(condition.operator) ||
          !scalar(condition.left) || !scalar(condition.right)) return null;
    }
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    const source = graph.nodes.find(node => node.id === edge.source);
    const validSourceHandle = source !== trigger && source?.name === "If"
      ? edge.sourceHandle === "true" || edge.sourceHandle === "false"
      : edge.sourceHandle == null || edge.sourceHandle === "" || edge.sourceHandle === "output";
    if (!isBoundedIdentityString(edge.id) || edgeIds.has(edge.id) || !ids.has(edge.source) || !ids.has(edge.target) ||
        edge.target === trigger.id || !validSourceHandle ||
        (edge.targetHandle != null && edge.targetHandle !== "" && edge.targetHandle !== "input")) return null;
    edgeIds.add(edge.id);
  }
  // Keep the existing root/record reserve. Bound aggregate typed state before admitting
  // any graph; numeric arrays can grow to their configured capacity. 26 bytes covers a
  // finite JSON number and comma; 2 KiB per owner includes metadata and its bounded ID.
  const stateBudget = 2048 + stateNodes.reduce((bytes, state) => bytes + 2048 +
    (state.kind === "window" ? state.size * 256 :
      state.kind === "indicator" && (state.indicator === "sma" || state.smoothing === "simple") ? state.period * 26 : 0), 0);
  if (stateBudget > OUTCOME_CHECKPOINT_LIMIT) return null;
  const plan = WorkflowPlan.compile(graph.nodes, graph.edges, "live");
  if (plan.graph.topoSort().length !== graph.nodes.length) return null;
  for (const node of graph.nodes) {
    if (node === trigger) continue;
    const incoming = plan.graph.getIncomingEdges(node.id);
    if (!incoming.length || (incoming.length > 1 && incoming.some(edge => edge.source === trigger.id))) return null;
    // A join can become ready at most once. Each disjunction can receive only one If branch.
    const origins = plan.graph.branchOrigins.get(node.id);
    for (const group of plan.graph.dependenciesByTarget.get(node.id)?.branchGroups ?? []) {
      if (new Set(group.map(edgeId => origins?.get(edgeId)?.handle)).size !== group.length) return null;
    }
  }
  for (const state of stateNodes) {
    const [edge, extra] = plan.graph.getIncomingEdges(state.nodeId);
    const windowInput = (state.kind === "ema" || state.kind === "indicator") && state.fromWindow;
    const requiredParent = windowInput ? stateNodes.find(node => node.kind === "window")?.nodeId : trigger.id;
    if (!requiredParent || extra || edge?.source !== requiredParent ||
        !(plan.nodeExecutorMap.get(state.nodeId) instanceof (state.kind === "consolidator" ? ConsolidatorExecutor : IndicatorsExecutor))) return null;
  }
  if (plan.entryNodeIds.length !== 1 || plan.entryNodeIds[0] !== trigger.id ||
      graph.nodes.some(node => node !== trigger && !stateNodes.some(state => state.nodeId === node.id) &&
        !(plan.nodeExecutorMap.get(node.id) instanceof ControlFlowExecutor))) return null;
  const downstream = graph.edges.filter(edge => edge.source === trigger.id).map(edge => edge.target);
  const sourceSeries = stateNodes.find(node => downstream.includes(node.nodeId));
  stateNodes.sort((a, b) => a.nodeId < b.nodeId ? -1 : 1);
  return { graph, plan, triggerId: trigger.id, downstream, sourceSeries, stateNodes, digest: outcomeGraphDigest(graph) };
}

export type ProtectedOutcomeWorkflow = NonNullable<ReturnType<typeof prepareOutcomeWorkflow>>;

export function outcomeWorkflowPredecessor(workflow: ProtectedOutcomeWorkflow, checkpoint: Checkpoint, source: SourceBinding) {
  const contents = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest);
  if (checkpoint.appliedThrough === null) return isOutcomeBootstrapCheckpoint(checkpoint) ? [] : null;
  if (!workflow.stateNodes.length) return contents ? null : [];
  if (!contents || contents.sections.length !== workflow.stateNodes.length) return null;
  for (const [index, node] of workflow.stateNodes.entries()) {
    const section = contents.sections[index];
    if (section.nodeId !== node.nodeId || section.kind !== node.kind ||
        (section.kind === "ema" && node.kind === "ema" && section.state.params[node.periodKey] !== node.period) ||
        (section.kind === "indicator" && node.kind === "indicator" &&
          (section.state.indicator !== node.indicator || section.state.params[node.periodKey] !== node.period ||
            section.state.params.smoothing !== node.smoothing)) ||
        (section.kind === "window" && node.kind === "window" && section.size !== node.size) ||
        (section.kind === "consolidator" && node.kind === "consolidator" && !node.consolidator.matchesWorkingBucket(section.state))) return null;
  }
  return contents.sections;
}

export function supportsOutcomeWorkflowInput(workflow: ProtectedOutcomeWorkflow, raw: Buffer): boolean {
  const input = readProtectedEnvelope(raw);
  if (input.kind !== "valid") return false;
  const data = input.envelope.payload.data;
  // The trigger result is embedded deeper in FULL than in the source envelope.
  const historyInput = { ...workflow.graph, result: { nodeResults: { [workflow.triggerId]: resultSuccess(data) } } };
  if (!readProtectedJson(encodeRecord(historyInput), { maxBytes: OUTCOME_FULL_LIMIT })) return false;
  const seriesBinding = workflow.sourceSeries;
  if (!seriesBinding) return workflow.stateNodes.length === 0;
  if ("input" in data || "output" in data) return false;
  const { type, BarSeries } = data;
  if (!Array.isArray(BarSeries) || BarSeries.length !== 1) return false;
  const series: unknown = BarSeries[0];
  const fields = ["symbol", "interval", "bars"] as const;
  const closed = hasExactFields(series, [...fields, "isClosed"]) && series.isClosed === true;
  const plain = (type === "bar" || type === "daily_bar") && hasExactFields(series, fields);
  if ((!plain && (!closed || (type !== "bar" && type !== "daily_bar" && type !== "kline"))) ||
      !series || typeof series !== "object" || !("symbol" in series) || !("interval" in series) || !("bars" in series) ||
      typeof series.interval !== "string" ||
      !Array.isArray(series.bars) || series.bars.length !== 1 || !isProtectedCandle(series.bars[0])) return false;
  // The publisher uses 1Min/1Day for bars and the case-sensitive provider interval for klines.
  const interval = series.interval === "1Min" && type === "bar" ? "1m" :
    series.interval === "1Day" && type === "daily_bar" ? "1d" : series.interval;
  if (series.symbol !== seriesBinding.symbol || interval !== seriesBinding.timeframe ||
      (type === "bar" && interval !== "1m") || (type === "daily_bar" && interval !== "1d")) return false;
  try {
    normalizeCandle(series.bars[0]);
    return true;
  } catch {
    return false;
  }
}

export async function runOutcomeWorkflow(workflow: ProtectedOutcomeWorkflow, claim: EventClaim, signal: AbortSignal,
  restore?: ReturnType<WorkflowRun["stageLiveVariables"]>, deadline = Infinity) {
  if (signal.aborted || performance.now() >= deadline || claim.input.kind !== "inline") return null;
  const input = readProtectedEnvelope(Buffer.from(claim.input.base64, "base64"));
  if (input.kind !== "valid") return null;
  const sections = outcomeWorkflowPredecessor(workflow, claim.predecessor, claim.delivery.source);
  if (!sections) return null;
  const { tenantId, workflowId, reportingActivationId } = claim.delivery.source.provenance.activation;
  const dataContext = new DataContext({ executionId: claim.identity.runId, workflowId, userId: tenantId, maxMemoryMB: 1 });
  const indicatorStateManager = new IndicatorStateManager(undefined, false, true);
  const nodeExecutorMap = new Map(workflow.plan.nodeExecutorMap);
  const stateKey = (node: StateNode) => {
    if (node.kind === "consolidator") return node.key;
    if (node.kind === "ema" || node.kind === "indicator") return buildIndicatorKey(tenantId, workflowId, reportingActivationId, node.symbol, node.timeframe, node.nodeId);
    return buildExecutionScopedKey({ userId: tenantId, workflowId, executionId: reportingActivationId,
      scope: "rolling_window", parts: [node.symbol, node.timeframe] });
  };
  for (const node of workflow.stateNodes) {
    if (node.kind !== "consolidator") nodeExecutorMap.set(node.nodeId, new IndicatorsExecutor());
  }
  const run = workflow.plan.createRun({ executionId: claim.identity.runId, workflowId, userId: tenantId,
    executionMode: "live", reportingExecutionId: reportingActivationId, abortSignal: signal, flushPolicy: "never",
    isolated: { dataContext, indicatorStateManager, nodeExecutorMap, maxInvocations: workflow.graph.nodes.length - 1 },
    allowedExecutableNodeIds: workflow.graph.nodes.filter(node => node.id !== workflow.triggerId).map(node => node.id) });
  try {
    for (const [index, section] of sections.entries()) {
      const key = stateKey(workflow.stateNodes[index]);
      if (section.kind === "ema" || section.kind === "indicator") indicatorStateManager.restoreLocalState(key, section.state);
      else if (section.kind === "consolidator") dataContext.setData(key, section.state);
      else {
        const window = new RollingWindow<ProtectedCandle>(section.size);
        for (const bar of section.bars) window.add(bar);
        dataContext.setData(key, window);
      }
    }
    restore?.(run);
    if ((run.variableRevision ?? "0") !== claim.predecessor.variableRevision || signal.aborted) return null;
    const data = input.envelope.payload.data;
    run.setRunId(claim.identity.runId);
    const triggerResult = resultSuccess(data);
    run.preloadResults({ [workflow.triggerId]: triggerResult });
    const result = await run.executeFromEntries({ data }, workflow.downstream);
    if (signal.aborted || performance.now() >= deadline || (workflow.stateNodes.length && !result.success)) return null;
    const historyResult = serializeWorkflowRunResult(result);
    const variableRevision = run.variableRevision ?? "0";
    const states = indicatorStateManager.captureLocalStates();
    const candidate: ProtectedStateSection[] = [];
    let capturedIndicators = 0;
    for (const node of workflow.stateNodes) {
      if (historyResult.nodeResults?.[node.nodeId]?.status !== "success") return null;
      const key = stateKey(node);
      if (node.kind === "ema" || node.kind === "indicator") {
        const state = states.get(key);
        if (!state) return null;
        candidate.push({ nodeId: node.nodeId, kind: node.kind, state });
        capturedIndicators++;
      } else if (node.kind === "window") {
        const window: unknown = dataContext.getDataByKey(key);
        if (!(window instanceof RollingWindow) || window.size !== node.size) return null;
        candidate.push({ nodeId: node.nodeId, kind: node.kind, size: window.size, bars: window.values() });
      } else {
        const state: Extract<ProtectedStateSection, { kind: "consolidator" }>["state"] | undefined = dataContext.getDataByKey(key);
        if (!state || !node.consolidator.matchesWorkingBucket(state)) return null;
        candidate.push({ nodeId: node.nodeId, kind: node.kind, state });
      }
    }
    if (states.size !== capturedIndicators) return null;
    // Snapshot the candidate before disposing the working stores. Canonical JSON drops optional undefined fields.
    const captured = candidate.length ? readProtectedStateSections(readProtectedJson(encodeRecord(candidate))?.value, protectedStateVersion(candidate)) : undefined;
    if (captured === null) return null;
    return { result: historyResult, graph: workflow.graph,
      variableRevision, restore: run.stageLiveVariables(), sections: captured };
  } finally {
    run.destroy();
  }
}
