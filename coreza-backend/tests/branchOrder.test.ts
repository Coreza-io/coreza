import { GraphRuntime } from "../src/engine/graphRuntime";
import { NodeQueueManager } from "../src/engine/nodeQueueManager";
import type { WorkflowEdge, WorkflowNode } from "../src/nodes/types";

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
