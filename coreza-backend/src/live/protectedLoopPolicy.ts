import { isDeepStrictEqual } from "node:util";
import { isNodeResult } from "../contracts/nodeResult";
import { isPersistentVariableEdit } from "../variables/contract";

export const PROTECTED_LOOP_ITEM_LIMIT = 8;
export const PROTECTED_LOOP_INVOCATION_LIMIT = 64;
export type ProtectedLoopReceipt = Readonly<{ invocations: number; variableWrites: number }>;
export type ProtectedLoopPolicy = Readonly<{
  loopId: string; feedbackEdgeId: string; bodyIds: readonly string[];
  executionOrder: readonly string[]; receipt: ProtectedLoopReceipt;
}>;

function plain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/** One fixed-input sequential Loop, a linear body and optional linear done path.
 * No stateful body, nested loops, external effects, joins, or ambiguous feedback.
 * The existing shared executor owns the cursor and computes every iteration. */
export function prepareProtectedLoop(nodes: unknown, edges: unknown): ProtectedLoopPolicy | null {
  if (!Array.isArray(nodes) || !Array.isArray(edges) || nodes.length < 3 || nodes.length > 9 ||
      edges.length !== nodes.length || !nodes.every(node => plain(node) && typeof node.id === "string") ||
      !edges.every(edge => plain(edge) && typeof edge.id === "string" && typeof edge.source === "string" && typeof edge.target === "string")) return null;
  const loops = nodes.filter(node => node.name === "Loop");
  const triggers = nodes.filter(node => node.node_type === "trigger" && node.executionMode === "streaming");
  if (loops.length !== 1 || triggers.length !== 1) return null;
  const loop = loops[0], trigger = triggers[0], values: unknown = loop.values;
  if (!plain(values) || Object.keys(values).some(key => !["inputArray", "batchSize", "parallel", "aggregate", "continueOnError", "maxConcurrency", "throttleMs"].includes(key)) ||
      (values.parallel !== undefined && values.parallel !== false) ||
      (values.aggregate !== undefined && values.aggregate !== false) ||
      (values.continueOnError !== undefined && values.continueOnError !== false) ||
      ![values.maxConcurrency, values.throttleMs].every(value => value === undefined ||
        (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10000) ||
        (typeof value === "string" && /^\d{1,4}$/.test(value)))) return null;
  const batchSize = typeof values.batchSize === "string" && /^[1-8]$/.test(values.batchSize) ? Number(values.batchSize) : values.batchSize ?? 1;
  if (typeof batchSize !== "number" || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > PROTECTED_LOOP_ITEM_LIMIT) return null;
  let items: unknown = values.inputArray;
  if (typeof items === "string") {
    if (items.length > 4096 || items.includes("{{")) return null;
    try { items = JSON.parse(items); } catch { return null; }
  }
  if (!Array.isArray(items) || items.length < 1 || items.length > PROTECTED_LOOP_ITEM_LIMIT ||
      !items.every(value => value === null || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && value.length <= 256 && !value.includes("{{")))) return null;
  const outgoing = (id: string) => edges.filter(edge => edge.source === id);
  const incoming = (id: string) => edges.filter(edge => edge.target === id);
  if (incoming(trigger.id).length || outgoing(trigger.id).length !== 1 || outgoing(trigger.id)[0].target !== loop.id ||
      incoming(loop.id).length !== 2) return null;
  const bodyEdges = outgoing(loop.id).filter(edge => edge.sourceHandle === "loop");
  const doneEdges = outgoing(loop.id).filter(edge => edge.sourceHandle === "done");
  if (bodyEdges.length !== 1 || doneEdges.length > 1 || outgoing(loop.id).length !== bodyEdges.length + doneEdges.length) return null;
  const visited = new Set<string>([trigger.id, loop.id]);
  const walk = (first: string, feedback: boolean) => {
    const ids: string[] = [];
    let id = first;
    while (id !== loop.id) {
      if (visited.has(id)) return null;
      const node = nodes.find(node => node.id === id);
      if (!node || (node.name !== "Edit Fields" && node.name !== "Compute") || incoming(id).length !== 1) return null;
      visited.add(id); ids.push(id);
      const next = outgoing(id);
      if (!next.length) return feedback ? null : { ids, feedbackEdgeId: "" };
      if (next.length !== 1) return null;
      if (next[0].target === loop.id) return feedback ? { ids, feedbackEdgeId: next[0].id } : null;
      id = next[0].target;
    }
    return null;
  };
  const body = walk(bodyEdges[0].target, true);
  if (!body || !body.ids.length) return null;
  const tail = doneEdges.length ? walk(doneEdges[0].target, false) : { ids: [], feedbackEdgeId: "" };
  if (!tail || visited.size !== nodes.length) return null;
  const iterations = Math.ceil(items.length / batchSize);
  const executionOrder: string[] = [];
  for (let i = 0; i < iterations; i++) executionOrder.push(loop.id, ...body.ids);
  executionOrder.push(loop.id, ...tail.ids);
  if (executionOrder.length > PROTECTED_LOOP_INVOCATION_LIMIT) return null;
  const variableWrites = executionOrder.filter(id => isPersistentVariableEdit(nodes.find(node => node.id === id))).length;
  return { loopId: loop.id, feedbackEdgeId: body.feedbackEdgeId, bodyIds: body.ids, executionOrder,
    receipt: { invocations: executionOrder.length, variableWrites } };
}

export function matchesProtectedLoopResult(policy: ProtectedLoopPolicy, result: unknown): boolean {
  if (!plain(result) || result.success !== true || !isDeepStrictEqual(result.executionOrder, policy.executionOrder) ||
      !plain(result.nodeResults)) return false;
  const results = result.nodeResults;
  return policy.executionOrder.every(id => {
    const node = Object.getOwnPropertyDescriptor(results, id)?.value;
    return isNodeResult(node) && node.status === "success";
  });
}
