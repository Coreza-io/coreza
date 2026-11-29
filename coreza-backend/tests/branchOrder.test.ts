import { compilePlan, runBar } from "../src/backtest/compiled";
import { GraphRuntime } from "../src/engine/graphRuntime";
import { NodeQueueManager } from "../src/engine/nodeQueueManager";
import type { INodeExecutor, WorkflowEdge, WorkflowNode } from "../src/nodes/types";
import { compileNodeParams } from "../src/utils/templateCompiler";

const node = (id: string, y: number, node_type = "main"): WorkflowNode => ({
  id, name: "Compute", category: "Test", node_type, position: { x: 0, y },
});
const edge = (source: string, target: string, branchOrder?: number): WorkflowEdge => ({
  id: `${source}:${target}`, source, target, sourceHandle: "output",
  ...(branchOrder !== undefined ? { data: { branchOrder } } : {}),
});

function graph(forkType = "trigger", savedOrder = false, hasLayout = true) {
  const nodes = [
    { ...node("fork", 0, forkType), name: forkType === "trigger" ? "AlpacaStreamListener" : "Compute" },
    node("top-first", -80), node("top-second", -80),
    node("bottom-first", 80), node("bottom-second", 80),
    node("join", 0),
  ];
  const edges = [
    edge("fork", "bottom-first", savedOrder ? 1 : undefined),
    edge("fork", "top-first", savedOrder ? 2 : undefined),
    edge("top-first", "top-second"), edge("top-second", "join"),
    edge("bottom-first", "bottom-second"), edge("bottom-second", "join"),
  ];
  if (forkType === "main") {
    nodes.unshift({ ...node("stream", 0, "trigger"), name: "AlpacaStreamListener" });
    edges.unshift(edge("stream", "fork"));
  }
  return new GraphRuntime(hasLayout ? nodes : nodes.map(({ position, ...node }) => node), edges);
}

it.each(["trigger", "main"])("finishes the upper branch of a %s fork despite reversed edge order", (forkType) => {
  const runtime = graph(forkType);
  expect(runtime.topoSort()).toEqual([
    ...(forkType === "main" ? ["stream"] : []),
    "fork", "top-first", "top-second", "bottom-first", "bottom-second", "join",
  ]);

  // Once the fork delivers a result, both successors are ready.
  const ready = new NodeQueueManager();
  const priorities = runtime.orderedBranches?.priorities;
  for (const { target } of runtime.getOutgoingEdges("fork")) ready.enqueue({ nodeId: target, input: {} });
  expect(ready.dequeue(priorities)?.nodeId).toBe("top-first");
  ready.enqueue({ nodeId: "top-second", input: {} });
  expect(ready.dequeue(priorities)?.nodeId).toBe("top-second");
  expect(ready.dequeue(priorities)?.nodeId).toBe("bottom-first");
});

it("uses saved priorities instead of layout when both branches have priorities", () => {
  expect(graph("main", true).topoSort()).toEqual([
    "stream", "fork", "bottom-first", "bottom-second", "top-first", "top-second", "join",
  ]);
});

it("uses FIFO for legacy graphs without canvas positions or saved priority", () => {
  expect(graph("main", false, false).topoSort()).toEqual([
    "stream", "fork", "bottom-first", "top-first", "bottom-second", "top-second", "join",
  ]);
});

it.each([
  { label: "a regular fork", external: false, saved: false },
  { label: "an external BacktestInit fork", external: true, saved: false },
  { label: "an external BacktestInit fork with saved priorities", external: true, saved: true },
])("runs compiled branches in order for $label and delivers the last arrival to the join", async ({ external, saved }) => {
  const original = graph(external ? "trigger" : "main", saved);
  const allEdges = [...original.outgoingEdgesBySource.values()].flat().map(edge =>
    edge.id === "fork:bottom-first" ? { ...edge, sourceHandle: undefined } : edge);
  const entryFork = external ? {
    node: { ...node("fork", 0, "backtest"), name: "BacktestInit" },
    edges: allEdges.filter(edge => edge.source === "fork"),
  } : undefined;
  const nodes = [...original.nodeById.values()].filter(item => item.id !== entryFork?.node.id);
  const edges = allEdges.filter(edge => edge.source !== entryFork?.node.id);
  const restored = new GraphRuntime(nodes, edges, entryFork);
  const entryIds = entryFork?.edges.map(edge => edge.target) ?? ["stream"];
  if (entryFork) {
    expect(restored.nodeById.has(entryFork.node.id)).toBe(false);
    for (const id of entryIds) expect(restored.getIncomingEdges(id)).toHaveLength(0);
  }
  const executionOrder: string[] = [];
  let joinInput: unknown;
  const executor: INodeExecutor = {
    category: "Test",
    syncCapable: true,
    execute: (node, input) => {
      executionOrder.push(node.id);
      if (node.id === "join") joinInput = input.data;
      return { status: "success", data: node.id };
    },
  };
  const executors = new Map(nodes.map(node => [node.id, executor]));
  const params = new Map(nodes.map(node => [node.id, compileNodeParams(node, nodes)]));
  const plan = compilePlan(restored, executors, entryIds, params, {}, {
    runId: "branch-order", workflowId: "workflow", userId: "user", nodes, edges,
    dataContext: undefined, indicatorStateManager: undefined,
    storeGetState: () => undefined, storeSetState: () => undefined,
  });
  if (!plan) throw new Error("Expected the branch graph to compile");

  await runBar(plan, {}, true);

  const branches = saved
    ? ["bottom-first", "bottom-second", "top-first", "top-second"]
    : ["top-first", "top-second", "bottom-first", "bottom-second"];
  expect(executionOrder).toEqual([...(external ? [] : ["stream", "fork"]), ...branches, "join"]);
  expect(joinInput).toBe(branches.at(-1));
});

it.each([
  { name: "If", nodeType: "main", topHandle: "true", bottomHandle: "true", otherHandle: "false" },
  { name: "Switch", nodeType: "main", topHandle: "match", bottomHandle: "match", otherHandle: "fallback" },
  { name: "Loop", nodeType: "main", topHandle: "loop", bottomHandle: undefined, otherHandle: "done" },
  { name: "BacktestInit", nodeType: "backtest", topHandle: "output", bottomHandle: "output", otherHandle: undefined },
])("orders linear branches from the same output of $name", ({ name, nodeType, topHandle, bottomHandle, otherHandle }) => {
  const original = graph();
  const nodes = [...original.nodeById.values()].map(item =>
    item.id === "fork" ? { ...item, name, node_type: nodeType } : item);
  const edges = [...original.outgoingEdgesBySource.values()].flat().map(item => {
    if (item.source !== "fork") return item;
    return { ...item, sourceHandle: item.target === "top-first" ? topHandle : bottomHandle };
  });
  if (otherHandle !== undefined) {
    nodes.push(node("other", -160));
    edges.push({ ...edge("fork", "other"), sourceHandle: otherHandle });
  }
  const runtime = new GraphRuntime(nodes, edges);
  const order = runtime.topoSort();
  expect(order.filter(id => id !== "other")).toEqual([
    "fork", "top-first", "top-second", "bottom-first", "bottom-second", "join",
  ]);
  expect(runtime.orderedBranches?.priorities.has("other")).toBe(false);
});

it("keeps different conditional output handles independent", () => {
  const original = graph();
  const nodes = [...original.nodeById.values()].map(item =>
    item.id === "fork" ? { ...item, name: "If", node_type: "main" } : item);
  const edges = [...original.outgoingEdgesBySource.values()].flat().map(item => {
    if (item.source !== "fork") return item;
    return { ...item, sourceHandle: item.target === "top-first" ? "true" : "false" };
  });

  expect(new GraphRuntime(nodes, edges).orderedBranches).toBeUndefined();
});
