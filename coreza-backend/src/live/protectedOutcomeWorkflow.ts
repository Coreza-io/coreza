import { isDeepStrictEqual } from "node:util";
import { localIndicatorType, readLocalIndicatorParams, localIndicatorArraySlots, type LocalIndicatorParams } from "../engine/localIndicatorConfig";
import type { WorkflowRun } from "../engine/workflowRun";
import { DataContext } from "../engine/DataContext";
import { IndicatorStateManager, buildIndicatorKey } from "../engine/indicatorStateManager";
import { RollingWindow } from "../engine/RollingWindow";
import { buildConsolidatorStateKey } from "../engine/consolidation/consolidatorShared";
import { TimeBarConsolidator } from "../engine/consolidation/TimeBarConsolidator";
import { compileEditTemplate } from "../nodes/logic/editTemplate";
import { TYPED_EXPRESSION_FEATURES } from "../nodes/logic/safeExpression";
import { isTypedEditFieldRow } from "../nodes/logic/typedEditFieldRow";
import { VARIABLE_LIMITS } from "../variables/contract";
import { GraphRuntime } from "../engine/graphRuntime";
import { WorkflowPlan } from "../engine/workflowPlan";
import { resultSuccess, serializeNodeResult, type NodeResult } from "../contracts/nodeResult";
import { BrokerExecutor } from "../nodes/executors/BrokerExecutor";
import { isTerminalOrderSlot, type IsolatedOrderResult, type OrderSlot } from "./orderIdentity";
import { ControlFlowExecutor } from "../nodes/executors/ControlFlowExecutor";
import { IndicatorsExecutor } from "../nodes/executors/IndicatorsExecutor";
import { ConsolidatorExecutor } from "../nodes/executors/ConsolidatorExecutor";
import type { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { classifyTrigger } from "../workflow/triggerClassifier";
import { hasExactFields, isBoundedIdentityString } from "./eventIdentity";
import type { Checkpoint, EventClaim, SourceBinding } from "./eventLedger";
import { isJsonObject, readProtectedEnvelope, readProtectedJson, resolveJsonLimits, type JsonObject, type JsonValue } from "./protectedJson";
import { encodeRecord } from "./redis/recordBytes";
import { serializeWorkflowRunResult } from "../utils/workflowRunResultContract";
import { OUTCOME_CHECKPOINT_LIMIT, OUTCOME_FULL_LIMIT, OUTCOME_INVOCATION_LIMIT, outcomeGraphDigest, readOutcomeCheckpoint } from "./redis/outcomeLedger";
import { buildExecutionScopedKey } from "../utils/executionKey";
import { parseTimeframe } from "../utils/timeframe";
import { resolveNodeIdentity } from "../utils/referenceResolution";
import { FIELD_VALUE_MODES_KEY, isFixedField, parameterEntries } from "../utils/fieldValueModes";
import { normalizeCandle } from "../marketData/normalizeCandles";
import { isProtectedCandle, PROTECTED_EMA_PERIOD_LIMIT, PROTECTED_WINDOW_LIMIT, PROTECTED_WORKFLOW_NODE_LIMIT, readProtectedStateSections,
  type ExpandedIndicator, type ProtectedWindowBar, type ProtectedStateSection } from "./protectedOutcomeState";

export type OutcomeGraph = Readonly<{ nodes: WorkflowNode[]; edges: WorkflowEdge[]; nodeClusters: unknown[] }>;

const SOURCE_CANDLE = /^\{\{\s*\$json\.data\.BarSeries\[0\]\.bars\[0\]\s*\}\}$/;
const WINDOW_CANDLE = /^\{\{\s*\$json\.data\.latest\s*\}\}$/;
// If emits its own boolean result. A derived candle must explicitly reference the
// validated upstream Consolidator, not the If's $json.
const CONSOLIDATED_CANDLE = /^\{\{\s*\$\(\s*(['"])([A-Za-z0-9_ -]{1,64})\1\s*\)\.json\.data\.bar\s*\}\}$/;
const EMITTED = /^\{\{\s*\$json\.data\.emitted\s*\}\}$/;
// Execution-safety gate only. Unbounded synchronous regex, clock-dependent
// and expansive operations require their own safe execution contract.
const SAFE_COMPUTE = new Set(["len", "substring", "trim", "upper", "lower", "concat", "startsWith", "endsWith",
  "contains", "isEmpty", "round", "floor", "ceil", "abs", "root", "add", "subtract", "multiply", "divide", "modulo",
  "toString", "arrayLength", "pop", "shift", "slice", "reverse", "sort", "unique", "first", "last", "getIndex",
  "arrayContains", "arrayIsEmpty", "avg", "sum", "min", "max", "count", "median", "std", "keys", "values",
  "entries", "getProperty", "hasProperty", "objectIsEmpty"]);
type StateNode = { nodeId: string; symbol: string; timeframe: string; fromConsolidator?: string } & (
  | { kind: "ema"; period: number; periodKey: "period" | "window"; fromWindow: boolean }
  | { kind: "indicator"; indicator: ExpandedIndicator; params: LocalIndicatorParams; fromWindow: boolean }
  | { kind: "window"; size: number }
  | { kind: "windowGet" }
  | { kind: "consolidator"; key: string; targetTimeframe: string; consolidator: TimeBarConsolidator });
type StateOwner = Exclude<StateNode, { kind: "windowGet" }>;

function sameSeries(a: { symbol: string; timeframe: string }, b: { symbol: string; timeframe: string }) {
  return a.symbol === b.symbol && a.timeframe === b.timeframe;
}

function stateNode(node: WorkflowNode): StateNode | null {
  const configured = node.values;
  if (!configured) return null;
  const { [FIELD_VALUE_MODES_KEY]: modes, ...values } = configured;
  if (FIELD_VALUE_MODES_KEY in configured && (!modes || typeof modes !== "object" || Array.isArray(modes) ||
      Object.entries(modes).some(([key, mode]) => !Object.prototype.hasOwnProperty.call(values, key) ||
        mode !== (key === "candle_data" ? "expression" : "fixed")))) return null;
  const common = ["symbol", "timeframe", "candle_data"] as const;
  const nodeId = node.id;
  const fromConsolidator = typeof values.candle_data === "string" ? CONSOLIDATED_CANDLE.exec(values.candle_data)?.[2] : undefined;
  const derived = fromConsolidator ? { fromConsolidator } : {};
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
        (SOURCE_CANDLE.test(values.candle_data) || WINDOW_CANDLE.test(values.candle_data) || fromConsolidator)) {
      const binding = series(values.symbol, values.timeframe);
      const period = boundedInteger(values[periodKey], PROTECTED_EMA_PERIOD_LIMIT);
      if (!binding || period === null) return null;
      return { ...binding, ...derived, nodeId, kind: "ema", period, periodKey, fromWindow: WINDOW_CANDLE.test(values.candle_data) };
    }
    const indicator = localIndicatorType(node.name ?? "");
    if (indicator && indicator !== "ema" && typeof values.candle_data === "string" &&
        (SOURCE_CANDLE.test(values.candle_data) || WINDOW_CANDLE.test(values.candle_data) || fromConsolidator)) {
      const { symbol, timeframe, candle_data, ...calculation } = values;
      const binding = series(symbol, timeframe);
      const params = readLocalIndicatorParams(indicator, calculation);
      if (!binding || !params) return null;
      return { ...binding, ...derived, nodeId, kind: "indicator", indicator, params, fromWindow: WINDOW_CANDLE.test(candle_data) };
    }
    if (node.name === "RollingWindow" && hasExactFields(values, ["symbol", "timeframe", "operation"]) && values.operation === "get") {
      const binding = series(values.symbol, values.timeframe);
      return binding ? { ...binding, nodeId, kind: "windowGet" } : null;
    }
    if (node.name === "RollingWindow" && hasExactFields(values, [...common, "operation", "size"]) &&
        values.operation === "set" && typeof values.candle_data === "string" && (SOURCE_CANDLE.test(values.candle_data) || fromConsolidator)) {
      const binding = series(values.symbol, values.timeframe);
      const size = boundedInteger(values.size, PROTECTED_WINDOW_LIMIT);
      if (!binding || size === null) return null;
      return { ...binding, ...derived, nodeId, kind: "window", size };
    }
    if (node.name === "Consolidator" &&
        (hasExactFields(values, ["symbol", "source_timeframe", "target_timeframe", "timezone", "candle_data"]) ||
        hasExactFields(values, ["symbol", "source_timeframe", "target_timeframe", "timezone", "anchor_time", "candle_data"])) &&
        typeof values.target_timeframe === "string" && typeof values.timezone === "string" && values.timezone.length <= 64 &&
        values.timezone === values.timezone.trim() && values.timezone && typeof values.candle_data === "string" &&
        (SOURCE_CANDLE.test(values.candle_data) || fromConsolidator)) {
      const binding = series(values.symbol, values.source_timeframe);
      if (!binding || !series(values.symbol, values.target_timeframe)) return null;
      const anchorTime = "anchor_time" in values ? values.anchor_time : "";
      if (typeof anchorTime !== "string" || anchorTime.trim().length > 5) return null;
      const options = { sourceTimeframe: binding.timeframe, targetTimeframe: values.target_timeframe,
        timezone: values.timezone, anchorTime: anchorTime.trim() };
      const consolidator = new TimeBarConsolidator(options);
      return { ...binding, ...derived, nodeId, kind: "consolidator", targetTimeframe: values.target_timeframe, consolidator,
        key: buildConsolidatorStateKey({ ...options, symbol: binding.symbol }) };
    }
  } catch {
    return null;
  }
  return null;
}

function referencesSharedState(value: unknown): boolean {
  if (typeof value === "string") {
    if (!value.includes("{{") || !/\$state\b/.test(value)) return false;
    try {
      return compileEditTemplate(value, TYPED_EXPRESSION_FEATURES).segments.some(segment =>
        segment.kind === "code" && segment.expression.hasSharedState);
    } catch {
      return true;
    }
  }
  if (Array.isArray(value)) return value.some(referencesSharedState);
  if (!value || typeof value !== "object") return false;
  const fields = value as Record<string, unknown>;
  return parameterEntries(fields).some(([key, item]) => !isFixedField(fields, key) && referencesSharedState(item));
}

function eligibleControl(node: WorkflowNode): boolean {
  const values = node.values;
  if (!values || typeof values !== "object" || Array.isArray(values)) return false;
  if (node.name !== "Edit Fields" && referencesSharedState(values)) return false;
  if (node.name === "Compute") return typeof values.operator === "string" && SAFE_COMPUTE.has(values.operator);
  if (node.name === "Loop") return (values.parallel === undefined || values.parallel === false) &&
    values.__continueOnError !== true;
  if (node.name === "If" || node.name === "Switch") {
    const rows = node.name === "If" ? values.conditions : values.cases;
    return Array.isArray(rows) && rows.length > 0 && rows.every(row => row && typeof row === "object" &&
      (node.name === "Switch" && row.operator === undefined ||
        typeof row.operator === "string" && !row.operator.includes("{{") &&
        row.operator !== "matches_regex" && row.operator !== "not_matches_regex"));
  }
  if (node.name !== "Edit Fields" || (values.persistent !== undefined && typeof values.persistent !== "boolean") ||
      !Array.isArray(values.fields) || !values.fields.length ||
      !values.fields.every(row => isTypedEditFieldRow(row) &&
        (row.valueMode === "fixed" || !referencesSharedState(String(row.value ?? ""))))) return false;
  return !values.persistent || values.fields.every(row => row.dataType !== "array" && row.dataType !== "object");
}

/** Feedback is graph structure, not checkpoint state. Remove only actual
 * Loop feedback edges for cycle validation; execution uses the shared graph. */
function feedbackEdges(plan: WorkflowPlan, stateNodes: readonly StateNode[]): ReadonlySet<string> | null {
  const result = new Set<string>();
  for (const node of plan.nodes) {
    if (node.name !== "Loop") continue;
    const scheduling = plan.graph.getLoopScheduling(node.id);
    if (!scheduling.feedbackEdgeIds.size || !scheduling.startup.requiredCount) return null;
    for (const id of scheduling.feedbackEdgeIds) result.add(id);
    const pending = plan.graph.loopBodyEdges(node.id).map(edge => edge.target);
    const seen = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (id === node.id || seen.has(id)) continue;
      seen.add(id);
      // Existing durable owner contract accepts a single update per event.
      // Nested Loops still need shared feedback-stack verification.
      if (stateNodes.some(owner => owner.nodeId === id) || plan.graph.isLoopNode(id)) return null;
      for (const edge of plan.graph.getOutgoingEdges(id)) pending.push(edge.target);
    }
  }
  return result;
}

/** Admit only the inspected executor branches, with a fixed candle series for stateful nodes. */
export function prepareOutcomeWorkflow(graph: OutcomeGraph, financialSlot?: OrderSlot) {
  if (graph.nodes.length < 2 || graph.nodes.length > PROTECTED_WORKFLOW_NODE_LIMIT || graph.edges.length > 16 ||
      graph.nodeClusters.length || [...graph.nodes, ...graph.edges].some(item => !item || typeof item !== "object" || Array.isArray(item)) ||
      !readProtectedJson(encodeRecord(graph), { maxBytes: 32 * 1024 })) return null;
  const hasLoop = graph.nodes.some(node => node.name === "Loop");
  if (financialSlot && (!isTerminalOrderSlot(financialSlot) || graph.nodes.length !== 2)) return null;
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
    if (node.id === financialSlot?.nodeId) {
      const values = node.values;
      if (!values || !hasExactFields(values, ["operation", "instrument", "venue", "side", "quantity", "limit_price"]) ||
          values.operation !== "place_order" ||
          [values.instrument, values.venue, values.side, values.quantity, values.limit_price].some(value => typeof value !== "string"))
        return null;
      continue;
    }
    const state = stateNode(node);
    if (state) {
      // Indicator keys contain the canonical node ID. Windows share a series key and
      // consolidators share a configuration key; do not create two writers of either key.
      if (stateNodes.some(other => (other.kind === "window" && state.kind === "window" && sameSeries(other, state)) ||
          (other.kind === "consolidator" && state.kind === "consolidator" && other.key === state.key))) return null;
      stateNodes.push(state);
      continue;
    }
    if (!eligibleControl(node)) return null;
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    const source = graph.nodes.find(node => node.id === edge.source);
    const validSourceHandle = source !== trigger && source?.name === "If"
      ? edge.sourceHandle === "true" || edge.sourceHandle === "false"
      : source?.name === "Switch" ? typeof edge.sourceHandle === "string" && isBoundedIdentityString(edge.sourceHandle)
      : source?.name === "Loop" ? edge.sourceHandle === "loop" || edge.sourceHandle === "done"
      : edge.sourceHandle == null || edge.sourceHandle === "" || edge.sourceHandle === "output";
    if (!isBoundedIdentityString(edge.id) || edgeIds.has(edge.id) || !ids.has(edge.source) || !ids.has(edge.target) ||
        edge.target === trigger.id || !validSourceHandle ||
        (edge.targetHandle != null && edge.targetHandle !== "" && edge.targetHandle !== "input" &&
          !(graph.nodes.some(node => node.id === edge.target && node.name === "Loop") && edge.targetHandle === "in"))) return null;
    edgeIds.add(edge.id);
  }
  // Keep the existing root/record reserve. Bound aggregate typed state before admitting
  // any graph; numeric arrays can grow to their configured capacity. 26 bytes covers a
  // finite JSON number and comma; 2 KiB per owner includes metadata and its bounded ID.
  const stateOwners = stateNodes.filter((node): node is StateOwner => node.kind !== "windowGet");
  const stateBudget = 2048 + stateOwners.reduce((bytes, state) => bytes + 2048 + Buffer.byteLength(JSON.stringify(state.nodeId)) +
    (state.kind === "window" ? state.size * 384 :
      state.kind === "indicator" ? localIndicatorArraySlots(state.indicator, state.params) * 26 : 0), 0);
  if (stateBudget > OUTCOME_CHECKPOINT_LIMIT) return null;
  const plan = WorkflowPlan.compile(graph.nodes, graph.edges, "live");
  if (financialSlot && (!(plan.nodeExecutorMap.get(financialSlot.nodeId) instanceof BrokerExecutor) ||
      plan.graph.getOutgoingEdges(financialSlot.nodeId).length !== 0 ||
      plan.graph.getIncomingEdges(financialSlot.nodeId).length !== 1)) return null;
  const feedback = feedbackEdges(plan, stateNodes);
  if (!feedback) return null;
  const topo = hasLoop ? new GraphRuntime(graph.nodes, graph.edges.filter(edge => !feedback.has(edge.id))).topoSort() : plan.graph.topoSort();
  if (topo.length !== graph.nodes.length) return null;
  for (const node of graph.nodes) {
    if (node === trigger) continue;
    const incoming = plan.graph.getIncomingEdges(node.id).filter(edge => !feedback.has(edge.id));
    if (!incoming.length || (incoming.length > 1 && incoming.some(edge => edge.source === trigger.id))) return null;
    // A join can become ready at most once. Each disjunction can receive only one If branch.
    const origins = plan.graph.branchOrigins.get(node.id);
    for (const group of plan.graph.dependenciesByTarget.get(node.id)?.branchGroups ?? []) {
      if (new Set(group.map(edgeId => origins?.get(edgeId)?.handle)).size !== group.length) return null;
    }
  }
  const optionalStateIds = new Set<string>();
  let sourceSeries: StateNode | undefined;
  for (const id of topo) {
    const state = stateNodes.find(node => node.nodeId === id);
    if (!state) continue;
    const [edge, extra] = plan.graph.getIncomingEdges(state.nodeId);
    if (!edge || extra ||
        !(plan.nodeExecutorMap.get(state.nodeId) instanceof (state.kind === "consolidator" ? ConsolidatorExecutor : IndicatorsExecutor))) return null;
    const parent = stateNodes.find(node => node.nodeId === edge.source);
    if (state.kind === "windowGet") {
      // One canonical writer for each shared window; use a real dependency so
      // readers see its current event update, not an arbitrary scheduling order.
      if (!parent || (parent.kind !== "window" && parent.kind !== "windowGet") || !sameSeries(parent, state)) return null;
      if (optionalStateIds.has(parent.nodeId)) optionalStateIds.add(state.nodeId);
    } else if ((state.kind === "ema" || state.kind === "indicator") && state.fromWindow) {
      if (!parent || (parent.kind !== "window" && parent.kind !== "windowGet") || !sameSeries(parent, state)) return null;
      if (optionalStateIds.has(parent.nodeId)) optionalStateIds.add(state.nodeId);
    } else if (state.fromConsolidator) {
      const gate = graph.nodes.find(node => node.id === edge.source);
      const gateInput = plan.graph.getIncomingEdges(edge.source);
      const conditions = gate?.values?.conditions;
      const condition = Array.isArray(conditions) && conditions.length === 1 ? conditions[0] : null;
      let upstream: ReturnType<typeof resolveNodeIdentity>;
      try { upstream = resolveNodeIdentity(state.fromConsolidator, graph.nodes); } catch { return null; }
      const consolidator = stateNodes.find(node => node.nodeId === upstream?.id);
      if (gate?.name !== "If" || edge.sourceHandle !== "true" || gateInput.length !== 1 ||
          consolidator?.kind !== "consolidator" || gateInput[0].source !== consolidator.nodeId ||
          consolidator.symbol !== state.symbol || consolidator.targetTimeframe !== state.timeframe ||
          !gate.values || isFixedField(gate.values, "conditions") ||
          typeof condition?.left !== "string" || isFixedField(condition, "left") || !EMITTED.test(condition.left) ||
          condition.operator !== "===" || condition.right !== true ||
          (condition.dataType !== undefined && condition.dataType !== "boolean" && condition.dataType !== "any")) return null;
      optionalStateIds.add(state.nodeId);
    } else {
      if (edge.source !== trigger.id || (sourceSeries && !sameSeries(sourceSeries, state))) return null;
      sourceSeries ??= state;
    }
  }
  if (stateNodes.length && !sourceSeries) return null;
  if (plan.entryNodeIds.length !== 1 || plan.entryNodeIds[0] !== trigger.id ||
      graph.nodes.some(node => node !== trigger && node.id !== financialSlot?.nodeId && !stateNodes.some(state => state.nodeId === node.id) &&
        !(plan.nodeExecutorMap.get(node.id) instanceof ControlFlowExecutor))) return null;
  const downstream = graph.edges.filter(edge => edge.source === trigger.id).map(edge => edge.target);
  stateOwners.sort((a, b) => a.nodeId < b.nodeId ? -1 : 1);
  return { graph, plan, triggerId: trigger.id, downstream, sourceSeries, stateNodes, stateOwners, optionalStateIds, hasLoop,
    digest: outcomeGraphDigest(graph), financialSlot };
}

export type ProtectedOutcomeWorkflow = NonNullable<ReturnType<typeof prepareOutcomeWorkflow>>;

function windowBarTime(bar: ProtectedWindowBar): number {
  return "time" in bar ? bar.time : Date.parse(bar.timestamp);
}

export function outcomeWorkflowPredecessor(workflow: ProtectedOutcomeWorkflow, checkpoint: Checkpoint, source: SourceBinding) {
  const decoded = readOutcomeCheckpoint(checkpoint, source, workflow.digest);
  if (!decoded) return null;
  if (checkpoint.appliedThrough === null) return [];
  const contents = decoded.stateful;
  if (!workflow.stateNodes.length) return contents ? null : [];
  if (!contents || contents.sections.length !== workflow.stateOwners.length) return null;
  for (const [index, node] of workflow.stateOwners.entries()) {
    const section = contents.sections[index];
    if (section.nodeId !== node.nodeId) return null;
    if (section.kind === "empty") {
      if (!workflow.optionalStateIds.has(node.nodeId) || section.ownerKind !== node.kind) return null;
      continue;
    }
    if (section.kind !== node.kind ||
        (section.kind === "ema" && node.kind === "ema" && section.state.params[node.periodKey] !== node.period) ||
        (section.kind === "indicator" && node.kind === "indicator" &&
          (section.state.indicator !== node.indicator || !isDeepStrictEqual(section.state.params, node.params))) ||
        (section.kind === "window" && node.kind === "window" && (section.size !== node.size ||
          section.bars.some((bar, index) =>
            (node.fromConsolidator ? !("timestamp" in bar) : !("time" in bar)) ||
            (index > 0 && windowBarTime(bar) <= windowBarTime(section.bars[index - 1]))))) ||
        (section.kind === "consolidator" && node.kind === "consolidator" && !node.consolidator.matchesWorkingBucket(section.state))) return null;
  }
  return contents.sections;
}

function jsonNodes(value: JsonValue): number {
  return value !== null && typeof value === "object"
    ? 1 + Object.values(value).reduce((sum: number, child: JsonValue) => sum + jsonNodes(child), 0)
    : 1;
}

function outcomeResultBudget(workflow: ProtectedOutcomeWorkflow, data: JsonObject) {
  const limits = resolveJsonLimits({ maxBytes: OUTCOME_FULL_LIMIT });
  // Embed the trigger at its actual FULL depth and keep room for the outcome
  // envelope, graph metadata, diagnostics, execution order and timing maps.
  const historyInput = { ...workflow.graph, result: { nodeResults: { [workflow.triggerId]: resultSuccess(data) } } };
  const base = readProtectedJson(encodeRecord(historyInput), limits);
  if (!base) return null;
  const maxIdBytes = Math.max(...workflow.graph.nodes.map(node => Buffer.byteLength(JSON.stringify(node.id))));
  const bytes = limits.maxBytes - base.bytes.length - 4096 -
    OUTCOME_INVOCATION_LIMIT * (maxIdBytes + 32) - workflow.graph.nodes.length * (2 * maxIdBytes + 256);
  const nodes = limits.maxNodes - jsonNodes(base.value) - 128 - OUTCOME_INVOCATION_LIMIT - workflow.graph.nodes.length * 8;
  return bytes > 0 && nodes > 0 ? { bytes, nodes, depth: limits.maxDepth - 3 } : null;
}

function checkOutcomeResults(budget: NonNullable<ReturnType<typeof outcomeResultBudget>>) {
  const sizes = new Map<string, { bytes: number; nodes: number }>();
  let bytes = 0;
  let nodes = 0;
  let failureBytes = 0;
  let overflow = false;
  const fail = () => {
    overflow = true;
    throw new Error("Workflow event result limit exceeded");
  };
  return {
    overflowed: () => overflow,
    check(nodeId: string, result: NodeResult, workflowFailureMessage?: string) {
      if (overflow) return fail();
      const publicResult = serializeNodeResult(result);
      if (result.status !== publicResult.status) return fail();
      if (workflowFailureMessage !== undefined) {
        // FULL repeats the workflow failure in result.error.message and errorMessage.
        failureBytes = 2 * Buffer.byteLength(JSON.stringify(workflowFailureMessage));
      }
      const prior = sizes.get(nodeId);
      const availableBytes = budget.bytes - bytes - failureBytes + (prior?.bytes ?? 0);
      const availableNodes = budget.nodes - nodes + (prior?.nodes ?? 0);
      const encoded = encodeRecord(publicResult);
      const entryBytes = encoded.length + Buffer.byteLength(JSON.stringify(nodeId)) + 2;
      if (entryBytes > availableBytes || availableNodes < 1) return fail();
      const valid = readProtectedJson(encoded, { maxBytes: availableBytes, maxNodes: availableNodes, maxDepth: budget.depth });
      if (!valid) return fail();
      const entryNodes = jsonNodes(valid.value);
      sizes.set(nodeId, { bytes: entryBytes, nodes: entryNodes });
      bytes += entryBytes - (prior?.bytes ?? 0);
      nodes += entryNodes - (prior?.nodes ?? 0);
    },
  };
}

export function supportsOutcomeWorkflowInput(workflow: ProtectedOutcomeWorkflow, raw: Buffer, priorRaw?: Buffer): boolean {
  const input = readProtectedEnvelope(raw);
  if (input.kind !== "valid") return false;
  const data = input.envelope.payload.data;
  const budget = outcomeResultBudget(workflow, data);
  if (!budget) return false;
  let knownBytes = 0;
  let knownNodes = 0;
  for (const node of workflow.graph.nodes) {
    if (node.id === workflow.triggerId) continue;
    knownBytes += 2048 + Buffer.byteLength(JSON.stringify(node.id));
    knownNodes += 128;
    const state = workflow.stateNodes.find(owner => owner.nodeId === node.id);
    if (state?.kind === "window" || state?.kind === "windowGet") {
      const writer = state.kind === "window" ? state : workflow.stateOwners.find(owner => owner.kind === "window" && sameSeries(owner, state));
      if (writer?.kind !== "window") return false;
      // A result includes the window and an additional copy of latest.
      knownBytes += (writer.size + 1) * 384;
      knownNodes += (writer.size + 1) * 10;
    }
    if (node.name === "Edit Fields") for (const row of node.values?.fields ?? []) {
      if (row.dataType === "string") knownBytes += row.valueMode === "fixed" ?
        Buffer.byteLength(JSON.stringify(row.value) ?? "") : Math.max(raw.length, VARIABLE_LIMITS.valueBytes);
      if (typeof row.value === "string" && row.valueMode === "expression" && row.value.includes("$vars.")) knownBytes += VARIABLE_LIMITS.valueBytes;
    }
  }
  if (knownBytes > budget.bytes || knownNodes > budget.nodes) return false;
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
    const candle = series.bars[0];
    normalizeCandle(candle);
    if (priorRaw) {
      // Finite and continuous reclamation both retain the preceding admitted row.
      const prior = readProtectedEnvelope(priorRaw);
      if (prior.kind !== "valid") return false;
      const priorSeries = prior.envelope.payload.data.BarSeries;
      if (!Array.isArray(priorSeries) || priorSeries.length !== 1 || !isJsonObject(priorSeries[0])) return false;
      const priorBars = priorSeries[0].bars;
      if (!Array.isArray(priorBars) || priorBars.length !== 1 || !isProtectedCandle(priorBars[0])) return false;
      const previous = priorBars[0];
      if (candle.time <= previous.time) return isDeepStrictEqual(candle, previous);
    }
    return true;
  } catch {
    return false;
  }
}

export async function runOutcomeWorkflow(workflow: ProtectedOutcomeWorkflow, claim: EventClaim, signal: AbortSignal,
  restore?: ReturnType<WorkflowRun["stageLiveVariables"]>, deadline = Infinity,
  submit?: (nodeId: string, params: unknown) => Promise<IsolatedOrderResult>) {
  if (!!workflow.financialSlot !== !!submit || signal.aborted || performance.now() >= deadline || claim.input.kind !== "inline") return null;
  const input = readProtectedEnvelope(Buffer.from(claim.input.base64, "base64"));
  if (input.kind !== "valid") return null;
  const data = input.envelope.payload.data;
  const budget = outcomeResultBudget(workflow, data);
  if (!budget) return null;
  const results = checkOutcomeResults(budget);
  const sections = outcomeWorkflowPredecessor(workflow, claim.predecessor, claim.delivery.source);
  if (!sections) return null;
  const { tenantId, workflowId, reportingActivationId } = claim.delivery.source.provenance.activation;
  const dataContext = new DataContext({ executionId: claim.identity.runId, workflowId, userId: tenantId, maxMemoryMB: 1 });
  const indicatorStateManager = new IndicatorStateManager(undefined, false, true);
  const nodeExecutorMap = new Map(workflow.plan.nodeExecutorMap);
  if (workflow.financialSlot && submit) nodeExecutorMap.set(workflow.financialSlot.nodeId, new BrokerExecutor(submit));
  const stateKey = (node: StateOwner) => {
    if (node.kind === "consolidator") return node.key;
    if (node.kind === "ema" || node.kind === "indicator") return buildIndicatorKey(tenantId, workflowId, reportingActivationId, node.symbol, node.timeframe, node.nodeId);
    return buildExecutionScopedKey({ userId: tenantId, workflowId, executionId: reportingActivationId,
      scope: "rolling_window", parts: [node.symbol, node.timeframe] });
  };
  for (const node of workflow.stateNodes) {
    if (node.kind !== "consolidator") nodeExecutorMap.set(node.nodeId, new IndicatorsExecutor());
  }
  const run = workflow.plan.createRun({ executionId: claim.identity.runId, workflowId, userId: tenantId,
    executionMode: "live", reportingExecutionId: reportingActivationId, protectedOutcome: true, abortSignal: signal, flushPolicy: "never",
    ...(workflow.hasLoop && { mode: "fail-fast" as const }),
    isolated: { dataContext, indicatorStateManager, nodeExecutorMap, maxInvocations: OUTCOME_INVOCATION_LIMIT, checkNodeResult: results.check },
    allowedExecutableNodeIds: workflow.graph.nodes.filter(node => node.id !== workflow.triggerId).map(node => node.id) });
  try {
    const priorSections = new Map(sections.map(section => [section.nodeId, encodeRecord(section)]));
    for (const [index, section] of sections.entries()) {
      if (section.kind === "empty") continue;
      const key = stateKey(workflow.stateOwners[index]);
      if (section.kind === "ema" || section.kind === "indicator") indicatorStateManager.restoreLocalState(key, section.state);
      else if (section.kind === "consolidator") dataContext.setData(key, section.state);
      else {
        const window = new RollingWindow<ProtectedWindowBar>(section.size);
        for (const bar of section.bars) window.add(bar);
        dataContext.setData(key, window);
      }
    }
    restore?.(run);
    if ((run.variableRevision ?? "0") !== claim.predecessor.variableRevision || signal.aborted) return null;
    run.setRunId(claim.identity.runId);
    const triggerResult = resultSuccess(data);
    run.preloadResults({ [workflow.triggerId]: triggerResult });
    const result = await run.executeFromEntries({ data }, workflow.downstream);
    if (results.overflowed() || signal.aborted || performance.now() >= deadline || (workflow.stateNodes.length && !result.success)) return null;
    if (workflow.hasLoop && (!result.success || workflow.graph.nodes.some(node => node.name === "Loop" &&
        result.executionOrder?.includes(node.id) && result.nodeResults?.[node.id]?.control?.loopCompleted !== true))) return null;
    // Only actual durable owners are subject to single-update validation.
    if (workflow.stateNodes.some(node => (result.executionOrder ?? []).filter(id => id === node.nodeId).length > 1)) return null;
    const historyResult = serializeWorkflowRunResult(result);
    if (result.success && Object.entries(result.nodeResults ?? {}).some(([id, value]) =>
        value?.status === "success" && historyResult.nodeResults?.[id]?.status !== "success")) return null;
    const variableRevision = run.variableRevision ?? "0";
    const states = indicatorStateManager.captureLocalStates();
    const candidate: ProtectedStateSection[] = [];
    let capturedIndicators = 0;
    for (const [index, node] of workflow.stateOwners.entries()) {
      const status = historyResult.nodeResults?.[node.nodeId]?.status;
      const skipped = status === undefined && workflow.optionalStateIds.has(node.nodeId) &&
        historyResult.nodeOutcomes?.[node.nodeId] === "skipped";
      if (!skipped && status !== "success") return null;
      const key = stateKey(node);
      let section: ProtectedStateSection | undefined;
      if (node.kind === "ema" || node.kind === "indicator") {
        const state = states.get(key);
        if (state) {
          section = { nodeId: node.nodeId, kind: node.kind, state };
          capturedIndicators++;
        }
      } else if (node.kind === "window") {
        const window: unknown = dataContext.getDataByKey(key);
        if (window !== undefined) {
          if (!(window instanceof RollingWindow) || window.size !== node.size) return null;
          const bars = window.values();
          const before = sections[index];
          if (before?.kind === "window" && (bars.length === 0 ||
              (windowBarTime(bars[bars.length - 1]) <= windowBarTime(before.bars[before.bars.length - 1]) &&
                !isDeepStrictEqual(bars, before.bars)))) return null;
          section = { nodeId: node.nodeId, kind: node.kind, size: window.size, bars };
        }
      } else {
        const state: Extract<ProtectedStateSection, { kind: "consolidator" }>["state"] | undefined = dataContext.getDataByKey(key);
        if (state) {
          if (!node.consolidator.matchesWorkingBucket(state)) return null;
          section = { nodeId: node.nodeId, kind: node.kind, state };
        }
      }
      if (!section) {
        if (!skipped) return null;
        section = { nodeId: node.nodeId, kind: "empty", ownerKind: node.kind };
      }
      if (skipped) {
        const prior = priorSections.get(node.nodeId);
        if (prior ? !prior.equals(encodeRecord(section)) : section.kind !== "empty") return null;
      }
      candidate.push(section);
    }
    for (const node of workflow.stateNodes) if (node.kind === "windowGet") {
      const status = historyResult.nodeResults?.[node.nodeId]?.status;
      if (status !== "success" && !(status === undefined && workflow.optionalStateIds.has(node.nodeId) &&
          historyResult.nodeOutcomes?.[node.nodeId] === "skipped")) return null;
    }
    if (states.size !== capturedIndicators) return null;
    // Snapshot the candidate before disposing the working stores. Canonical JSON drops optional undefined fields.
    const captured = candidate.length ? readProtectedStateSections(
      readProtectedJson(encodeRecord(candidate), { maxBytes: OUTCOME_CHECKPOINT_LIMIT })?.value) : undefined;
    if (captured === null) return null;
    return { result: historyResult, graph: workflow.graph,
      variableRevision, restore: run.stageLiveVariables(), sections: captured };
  } finally {
    run.destroy();
  }
}
