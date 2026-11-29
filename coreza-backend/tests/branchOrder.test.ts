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

function graph(forkType = "trigger", savedOrder = false) {
  const nodes = [
    { ...node("fork", 0, forkType), name: "AlpacaStreamListener" },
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
  return new GraphRuntime(nodes, edges);
}

it("finishes the upper trigger branch first despite reversed edge order", () => {
  const runtime = graph();
  expect(runtime.topoSort()).toEqual([
    "fork", "top-first", "top-second", "bottom-first", "bottom-second", "join",
  ]);

  // A live trigger preloads its output and queues both successors directly.
  const ready = new NodeQueueManager();
  const priorities = runtime.orderedBranches?.priorities;
  for (const { target } of runtime.getOutgoingEdges("fork")) ready.enqueue({ nodeId: target, input: {} });
  expect(ready.dequeue(priorities)?.nodeId).toBe("top-first");
  ready.enqueue({ nodeId: "top-second", input: {} });
  expect(ready.dequeue(priorities)?.nodeId).toBe("top-second");
  expect(ready.dequeue(priorities)?.nodeId).toBe("bottom-first");
});

it("keeps saved priorities and preserves FIFO on unconfigured regular forks", () => {
  expect(graph("trigger", true).topoSort()).toEqual([
    "fork", "bottom-first", "bottom-second", "top-first", "top-second", "join",
  ]);
  expect(graph("main").topoSort()).toEqual([
    "fork", "bottom-first", "top-first", "bottom-second", "top-second", "join",
  ]);
});
