import { readNodeResult } from "../../contracts/nodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { WorkflowNode, WorkflowEdge, INodeExecutor } from "../../nodes/types";
import { CompiledNodeParams } from "../../utils/templateCompiler";
import { compileParamsToSlots } from "../../utils/templateCompiler";
import { GraphRuntime } from "../../engine/graphRuntime";
import {
  OpCode,
  BranchEnum,
  Instruction,
  CompiledPlan,
  PinnedSlotEntry,
  CompiledExecContext,
  SlotParamResolver,
  type ActivationTarget,
} from "./types";
import { buildExecAdapter, resolveCategory } from "./adapters";

function branchHandleToEnum(handle: string): BranchEnum {
  switch (handle) {
    case "true":
      return BranchEnum.TRUE;
    case "false":
      return BranchEnum.FALSE;
    case "":
      return BranchEnum.EMPTY;
    case "default":
    case "fallback":
    default:
      return BranchEnum.DEFAULT;
  }
}

const INELIGIBLE_NODE_NAMES = new Set([
  "Loop",
  "AIAgent",
  "LLM",
  "InitializeIndicators",
]);

export function compilePlan(
  graph: GraphRuntime,
  nodeExecutorMap: ReadonlyMap<string, INodeExecutor>,
  entryNodeIds: string[],
  compiledParams: Map<string, CompiledNodeParams>,
  pinnedResults: Record<string, any>,
  ctxBase: {
    runId: string;
    workflowId: string;
    userId: string;
    nodes: WorkflowNode[];
    edges: WorkflowEdge[];
    dataContext: any;
    indicatorStateManager: any;
    abortSignal?: AbortSignal;
    storeGetState: (nodeId: string, key: string) => any;
    storeSetState: (nodeId: string, key: string, value: any) => void;
  },
): CompiledPlan | null {
  const nodes = [...graph.nodeById.values()];
  const hasSwitch = nodes.some(node => node.name === "Switch");
  const useQueue = nodes.some(node => node.values?.checkDependency) || (hasSwitch &&
    (entryNodeIds.length > 1 || nodes.some(node => graph.getIncomingEdges(node.id).length > 1)));
  // The dynamic runtime bypasses executor invocation for pins inside the strategy.
  if ((hasSwitch || useQueue) && nodes.some(node => Object.hasOwn(pinnedResults, node.id))) return null;
  // The dynamic runtime owns per-node error continuation and its routing.
  if (nodes.some(node => node.values?.__continueOnError === true)) return null;

  for (const node of nodes) {
    if (INELIGIBLE_NODE_NAMES.has(node.name ?? "")) {
      console.log(
        `[CompiledPlan] Ineligible: node "${node.id}" is type "${node.name}"`,
      );
      return null;
    }

    const executor = nodeExecutorMap.get(node.id);
    if (!executor) {
      const category = resolveCategory(node);
      console.log(
        `[CompiledPlan] Ineligible: no executor for category "${category}" (node ${node.id})`,
      );
      return null;
    }

    const cp = compiledParams.get(node.id);
    if (cp?.fallbackKeys && cp.fallbackKeys.length > 0) {
      console.log(
        `[CompiledPlan] Ineligible: node "${node.id}" has fallback template keys: ${cp.fallbackKeys.map((key) => {
          const value = (node as any).values?.[key];
          const text = typeof value === "string" ? value : JSON.stringify(value);
          return `${key}: ${text?.slice(0, 120)}`;
        }).join(", ")}`,
      );
      return null;
    }
  }

  const topoOrder = graph.topoSort();
  if (topoOrder.length !== nodes.length) {
    console.log(
      `[CompiledPlan] Ineligible: cycle detected (sorted ${topoOrder.length}/${nodes.length} nodes)`,
    );
    return null;
  }

  let nextSlot = 0;
  const inputSlot = nextSlot++;

  const pinnedSlotEntries: PinnedSlotEntry[] = [];
  const slotMap = new Map<string, number>();

  for (const [nodeId, value] of Object.entries(pinnedResults)) {
    const slot = nextSlot++;
    slotMap.set(nodeId, slot);
    pinnedSlotEntries.push({ slotIndex: slot, value: readNodeResult(value) });
  }

  const nodeIdToInstrIndex = new Map<string, number>();
  for (let i = 0; i < topoOrder.length; i++) {
    const nodeId = topoOrder[i];
    if (!slotMap.has(nodeId)) slotMap.set(nodeId, nextSlot++);
    nodeIdToInstrIndex.set(nodeId, i);
  }

  const totalSlots = nextSlot;
  const slotResolvers = new Map<string, SlotParamResolver>();

  for (const nodeId of topoOrder) {
    const cp = compiledParams.get(nodeId);
    const resolver = compileParamsToSlots(
      cp ?? null,
      slotMap,
      cp?.templateDeps,
    );
    if (!resolver) {
      console.log(
        `[CompiledPlan] Ineligible: failed to compile params to slots for node "${nodeId}"`,
      );
      return null;
    }
    slotResolvers.set(nodeId, resolver);
  }

  const instructions: Instruction[] = [];
  const requiredActivationCounts = new Uint32Array(topoOrder.length);
  const dependencyGroupByEdge = new Map<WorkflowEdge, number>();
  let dependencyGroupCount = 0;

  for (const nodeId of topoOrder) {
    const index = nodeIdToInstrIndex.get(nodeId)!;
    if (useQueue) {
      requiredActivationCounts[index] = graph.requiredEdgeCounts.get(nodeId) ?? 0;
      continue;
    }
    const groups = new Map<string | WorkflowEdge, number>();
    const branchOrigins = graph.branchOrigins.get(nodeId);
    for (const edge of graph.getIncomingEdges(nodeId)) {
      if (graph.isSubNode(edge.source)) continue;
      const origin = branchOrigins?.get(edge.id);
      const groupKey = origin ? origin.ifNodeId : edge;
      let groupIndex = groups.get(groupKey);
      if (groupIndex === undefined) {
        groupIndex = dependencyGroupCount++;
        groups.set(groupKey, groupIndex);
      }
      dependencyGroupByEdge.set(edge, groupIndex);
    }
    requiredActivationCounts[index] = Math.max(1, groups.size);
  }

  for (const nodeId of topoOrder) {
    const node = graph.nodeById.get(nodeId)!;
    const executor = nodeExecutorMap.get(nodeId)!;
    const execFn = buildExecAdapter(executor);
    const resolveParams = slotResolvers.get(nodeId)!;
    const outSlot = slotMap.get(nodeId)!;
    const isConditional = node.name === "If" || node.name === "Switch";
    const incoming = graph.getIncomingEdges(nodeId);
    const nodeInputSlot =
      incoming.length > 0
        ? (slotMap.get(incoming[0].source) ?? inputSlot)
        : inputSlot;

    if (isConditional) {
      const branchTargets: ActivationTarget[][] = [[], [], [], []];
      const exactBranches: Instruction["exactBranches"] = node.name === "Switch" || useQueue
        ? { byHandle: new Map(), inEdgeOrder: [] }
        : undefined;
      for (const edge of graph.getOutgoingEdges(nodeId)) {
        if (graph.isSubNode(edge.source) || ((hasSwitch || useQueue) && graph.isSubNode(edge.target))) continue;
        const handle = edge.sourceHandle ?? "";
        const targetInstrIdx = nodeIdToInstrIndex.get(edge.target);
        const dependencyGroupIndex = useQueue ? -1 : dependencyGroupByEdge.get(edge);
        if (targetInstrIdx === undefined || dependencyGroupIndex === undefined) continue;
        const target = {
          instructionIndex: targetInstrIdx,
          dependencyGroupIndex,
          inputSlot: outSlot,
        };

        if (exactBranches) {
          const targets = exactBranches.byHandle.get(handle);
          if (targets) targets.push(target);
          else exactBranches.byHandle.set(handle, [target]);
          exactBranches.inEdgeOrder.push({ handle, target });
          continue;
        }

        branchTargets[branchHandleToEnum(handle)].push(target);
      }

      instructions.push({
        op: OpCode.BRANCH,
        outSlot,
        inputSlot: nodeInputSlot,
        node,
        exec: execFn,
        isAsyncNode: executor.syncCapable !== true,
        resolveParams,
        downstreamSlots: [],
        branchTargets,
        exactBranches,
      });
      continue;
    }

    const downstream: ActivationTarget[] = [];
    for (const edge of graph.getOutgoingEdges(nodeId)) {
      if (graph.isSubNode(edge.source) || ((hasSwitch || useQueue) && graph.isSubNode(edge.target))) continue;
      const targetInstrIdx = nodeIdToInstrIndex.get(edge.target);
      const dependencyGroupIndex = useQueue ? -1 : dependencyGroupByEdge.get(edge);
      if (targetInstrIdx !== undefined && dependencyGroupIndex !== undefined) {
        downstream.push({
          instructionIndex: targetInstrIdx,
          dependencyGroupIndex,
          inputSlot: outSlot,
        });
      }
    }

    instructions.push({
      op: OpCode.EXEC,
      outSlot,
      inputSlot: nodeInputSlot,
      node,
      exec: execFn,
      isAsyncNode: executor.syncCapable !== true,
      resolveParams,
      downstreamSlots: downstream,
    });
  }

  const entryIndices: number[] = [];
  for (const entryId of entryNodeIds) {
    const idx = nodeIdToInstrIndex.get(entryId);
    if (idx !== undefined) entryIndices.push(idx);
  }

  const slots = new Array(totalSlots).fill(null);
  for (let p = 0; p < pinnedSlotEntries.length; p++) {
    const entry = pinnedSlotEntries[p];
    slots[entry.slotIndex] = entry.value;
  }

  const ctx: CompiledExecContext = {
    isWarmingUp: false,
    nodeId: "",
    runId: ctxBase.runId,
    workflowId: ctxBase.workflowId,
    userId: ctxBase.userId,
    user_id: ctxBase.userId,
    nodes: ctxBase.nodes,
    edges: ctxBase.edges,
    dataContext: ctxBase.dataContext,
    indicatorStateManager: ctxBase.indicatorStateManager,
    abortSignal: ctxBase.abortSignal,
    executionMode: "backtest",
    resolveNodeParameters: () => ctx.resolvedParams ?? {},
    getAllNodeResults: () => {
      if (plan.nodeResultsDirty) {
        for (const [nodeId, slotIdx] of slotMap.entries()) {
          const result = slots[slotIdx];
          // A queued node can run before an upstream node has produced a result.
          if (useQueue && result === null) delete plan.allNodeResultsCache[nodeId];
          else plan.allNodeResultsCache[nodeId] = result;
        }
        plan.nodeResultsDirty = false;
      }
      return plan.allNodeResultsCache;
    },
    getState: (key: string) => ctxBase.storeGetState(ctx.nodeId, key),
    setState: (key: string, value: any) =>
      ctxBase.storeSetState(ctx.nodeId, key, value),
    checkCancellation: () => ctxBase.abortSignal?.aborted ?? false,
  };

  const timingSampleRate = Number(
    process.env.COMPILED_PLAN_TIMING_SAMPLE_RATE ?? "0",
  );

  const plan: CompiledPlan = {
    instructions,
    ...(useQueue && { queuedExecution: { priorities: graph.orderedBranches?.priorities } }),
    barCount: 0,
    timingSampleRate:
      Number.isFinite(timingSampleRate) && timingSampleRate > 0
        ? Math.floor(timingSampleRate)
        : 0,
    instructionTimingMs: new Float64Array(instructions.length),
    instructionTimingCount: new Uint32Array(instructions.length),
    slots,
    active: new Uint8Array(instructions.length),
    activationCounts: new Uint32Array(instructions.length),
    satisfiedDependencyGroups: new Uint8Array(dependencyGroupCount),
    requiredActivationCounts,
    activeInputSlots: new Int32Array(instructions.length),
    entryIndices,
    pinnedSlotEntries,
    inputSlot,
    ctx,
    nodeIdToInstrIndex,
    nodeResultsDirty: true,
    allNodeResultsCache: Object.create(null),
    vmTimingMs: new Float64Array(3),
    vmTimingCount: new Uint32Array(3),
  };

  console.log(
    `[CompiledPlan] ✅ Compiled ${instructions.length} instructions, ${totalSlots} slots, ${entryIndices.length} entries`,
  );

  return plan;
}
