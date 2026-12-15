import type { WorkflowRun } from "../engine/workflowRun";
import { isTypedEditFieldRow } from "../nodes/logic/typedEditFieldRow";
import { validateVariable } from "../variables/contract";
import { WorkflowPlan } from "../engine/workflowPlan";
import { resultSuccess } from "../contracts/nodeResult";
import { ControlFlowExecutor } from "../nodes/executors/ControlFlowExecutor";
import type { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { classifyTrigger } from "../workflow/triggerClassifier";
import { hasExactFields, isBoundedIdentityString } from "./eventIdentity";
import type { EventClaim } from "./eventLedger";
import { readProtectedEnvelope, readProtectedJson } from "./protectedJson";
import { encodeRecord } from "./redis/recordBytes";
import { serializeWorkflowRunResult } from "../utils/workflowRunResultContract";
import { outcomeGraphDigest } from "./redis/outcomeLedger";

export type OutcomeGraph = Readonly<{ nodes: WorkflowNode[]; edges: WorkflowEdge[]; nodeClusters: unknown[] }>;

function scalar(value: unknown): boolean {
  return value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && value.length <= 256 && (!/[{$]/.test(value) ||
      (/^\{\{\s*\$json(?:\.[A-Za-z][A-Za-z0-9_]{0,31}){1,4}\s*\}\}$/.test(value) &&
        !/\.(?:constructor|prototype)(?:\.|\s|\})/.test(value))));
}

function boundedFields(values: unknown) {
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
    } else if (typeof row.value !== "string" || row.value.length > 256 ||
        !/^\{\{\s*\$(?:vars\.[A-Za-z_][A-Za-z0-9_]{0,63}|json(?:\.[A-Za-z][A-Za-z0-9_]{0,31}){1,4})\s*\}\}$/.test(row.value) ||
        /\.(?:constructor|prototype)(?:\.|\s|\})/.test(row.value)) return false;
  }
  return true;
}

/** One streaming trigger and a bounded, effect-free tree of shared control-flow executors. */
export function prepareOutcomeWorkflow(graph: OutcomeGraph) {
  if (graph.nodes.length < 2 || graph.nodes.length > 9 || graph.edges.length !== graph.nodes.length - 1 ||
      graph.nodeClusters.length || [...graph.nodes, ...graph.edges].some(item => !item || typeof item !== "object" || Array.isArray(item)) ||
      !readProtectedJson(encodeRecord(graph), { maxBytes: 32 * 1024 })) return null;
  const trigger = graph.nodes.find(node => classifyTrigger(node) === "streaming");
  if (!trigger) return null;
  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (!isBoundedIdentityString(node.id) || ids.has(node.id) || ["__proto__", "constructor", "prototype"].includes(node.id) ||
        node.pinnedOutput != null || node.data?.pinnedOutput != null || node.data?.output != null) return null;
    ids.add(node.id);
    if (node === trigger) continue;
    const values: unknown = node.values;
    if (node.name === "Edit Fields" && !classifyTrigger(node) && boundedFields(values)) continue;
    if (node.name !== "If" || classifyTrigger(node) || (!hasExactFields(values, ["conditions"]) &&
        (!hasExactFields(values, ["conditions", "logicalOp"]) || (values.logicalOp !== "AND" && values.logicalOp !== "OR"))) ||
        !Array.isArray(values.conditions) || values.conditions.length < 1 || values.conditions.length > 8) return null;
    for (const condition of values.conditions) {
      if ((!hasExactFields(condition, ["left", "right", "operator"]) &&
          (!hasExactFields(condition, ["left", "right", "operator", "dataType"]) ||
          !["any", "number", "string", "boolean"].some(type => type === condition.dataType))) ||
          (condition.operator !== "===" && condition.operator !== "!==") ||
          !scalar(condition.left) || !scalar(condition.right)) return null;
    }
  }
  const destinations = new Set<string>();
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (!isBoundedIdentityString(edge.id) || edgeIds.has(edge.id) || !ids.has(edge.source) || !ids.has(edge.target) ||
        edge.target === trigger.id || destinations.has(edge.target) ||
        (edge.source !== trigger.id && (graph.nodes.find(node => node.id === edge.source)?.name === "If"
          ? edge.sourceHandle !== "true" && edge.sourceHandle !== "false" : !!edge.sourceHandle))) return null;
    destinations.add(edge.target);
    edgeIds.add(edge.id);
  }
  const queue = [trigger.id];
  for (let i = 0; i < queue.length; i++) {
    queue.push(...graph.edges.filter(edge => edge.source === queue[i]).map(edge => edge.target));
  }
  if (queue.length !== graph.nodes.length) return null;
  const plan = WorkflowPlan.compile(graph.nodes, graph.edges, "live");
  if (plan.entryNodeIds.length !== 1 || plan.entryNodeIds[0] !== trigger.id ||
      graph.nodes.some(node => node !== trigger && !(plan.nodeExecutorMap.get(node.id) instanceof ControlFlowExecutor))) return null;
  const downstream = graph.edges.filter(edge => edge.source === trigger.id).map(edge => edge.target);
  return { graph, plan, triggerId: trigger.id, downstream, digest: outcomeGraphDigest(graph) };
}

export type ProtectedOutcomeWorkflow = NonNullable<ReturnType<typeof prepareOutcomeWorkflow>>;

export async function runOutcomeWorkflow(workflow: ProtectedOutcomeWorkflow, claim: EventClaim, signal: AbortSignal,
  restore?: ReturnType<WorkflowRun["stageLiveVariables"]>) {
  if (signal.aborted || claim.input.kind !== "inline") return null;
  const input = readProtectedEnvelope(Buffer.from(claim.input.base64, "base64"));
  if (input.kind !== "valid") return null;
  const { tenantId, workflowId, reportingActivationId } = claim.delivery.source.provenance.activation;
  const run = workflow.plan.createRun({ executionId: claim.identity.runId, workflowId, userId: tenantId,
    executionMode: "live", reportingExecutionId: reportingActivationId, abortSignal: signal, flushPolicy: "never",
    allowedExecutableNodeIds: workflow.graph.nodes.filter(node => node.id !== workflow.triggerId).map(node => node.id) });
  try {
    restore?.(run);
    if ((run.variableRevision ?? "0") !== claim.predecessor.variableRevision || signal.aborted) return null;
    const data = input.envelope.payload.data;
    run.setRunId(claim.identity.runId);
    run.preloadResults({ [workflow.triggerId]: resultSuccess(data) });
    const result = await run.executeFromEntries({ data }, workflow.downstream);
    if (signal.aborted || run.getIndicatorStateManager().dirtyCount !== 0) return null;
    return { result: serializeWorkflowRunResult(result), graph: workflow.graph,
      variableRevision: run.variableRevision ?? "0", restore: run.stageLiveVariables() };
  } finally {
    run.destroy();
  }
}
